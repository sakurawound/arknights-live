/**
 * 常驻无头战斗模拟子进程（通过 Electron 内置 Node 24 以 ELECTRON_RUN_AS_NODE=1 运行）。
 *
 * 通信协议：stdin / stdout 行分隔 JSON（NDJSON）
 *   输入：
 *     { cmd: 'run', id: number, snapshot: SimSnapshot, seeds?: number, releasePool?: boolean }
 *     { cmd: 'warmup', gameVersion?: string }
 *     { cmd: 'prepareBoss', gameVersion?: string }
 *     { cmd: 'cancel', id: number }
 *     { cmd: 'stats', id: number }
 *     { cmd: 'shutdown' }
 *   输出：
 *     { type: 'ready', spRoot: string, poolSize: number }
 *     { type: 'pool', action: 'create' | 'release', version: string, size: number }
 *     { type: 'partial', id: number, result: SimResult }
 *     { type: 'result', id: number, result: SimResult }
 *     { type: 'boss', id: number, boss: BossPrediction, partial: boolean }
 *     { type: 'stats', id: number, activeVersion: string | null, retiringPools: number, pool: object | null }
 *     { type: 'error', id?: number, error: string }
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createBossProbe, mergeBossProbeRows } from './boss-probe.mjs';
import { activateVersion, mergeBossSeedResults, runBossPrediction } from './sim-boss.mjs';
import { runDiagnose } from './sim-diagnose.mjs';
import {
  resolveSpRoot,
  versionToSpId,
  loadSimModules,
  createSpecBuilder,
} from './sim-spec-builder.mjs';

function parseArgs(argv) {
  let spRoot = '';
  let workers = 0;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--sp-root' && argv[i + 1]) spRoot = argv[++i];
    else if (argv[i] === '--workers' && argv[i + 1]) workers = Number(argv[++i]) || 0;
  }
  return { spRoot: resolveSpRoot(spRoot), workers };
}

function send(obj) {
  try {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  } catch {
    // stdout closed
  }
}

const { spRoot, workers: reqWorkers } = parseArgs(process.argv.slice(2));
if (!fs.existsSync(path.join(spRoot, 'server', 'data.js'))) {
  send({ type: 'error', error: `未找到 Stronghold-Protocol 目录：${spRoot}` });
  process.exit(1);
}

const mods = await loadSimModules(spRoot);
const {
  getVersionData,
  resetData,
  resetVersionData,
  SimulationPool,
  DataSource,
  createBattleFromSpec,
  BOND_LAYER_CAP,
  COLS,
  frontOf,
  absoluteRangeKeys,
  unitBonds,
  isMember,
  tierOf,
  rowMates,
} = mods;
const builder = createSpecBuilder(mods);
const { buildSpecFromSnapshot } = builder;
const QUIET_LOGGER = { info() {}, warn() {}, error() {}, debug() {} };

const poolSize = reqWorkers > 0
  ? Math.max(1, Math.min(24, reqWorkers))
  : Math.min(12, Math.max(4, (os.availableParallelism?.() || 4) - 4));

// 供 sim-fast-worker.mjs 读取 Stronghold-Protocol 根目录（worker_threads 会剥离 fileURL query）
process.env.AK_SIM_SP_ROOT = spRoot;
const FAST_WORKER_URL = new URL('./sim-fast-worker.mjs', import.meta.url);
const USE_FAST_WORKER = process.env.AK_DISABLE_FAST_WORKER !== '1' && fs.existsSync(fileURLToPath(FAST_WORKER_URL));

/** 单活跃赛季版本上下文：切换版本时关闭旧线程池，避免多套工作线程池叠加驻留。 */
let activeVersionCtx = null;
/** 仍有在途请求引用、待请求结束后关闭的旧版本上下文。 */
const retiringCtxs = new Set();
/** 运行中的请求：{ handles: Array<{ cancel }>, cancelled: boolean, pool?: SimulationPool } */
const activeJobs = new Map();
const closingPools = new Set();

function closeContextPool(ctx, emitEvent = false) {
  const pool = ctx.pool;
  if (!pool) return;
  ctx.pool = null;
  ctx.warmed = false;
  ctx.bossWarmed = false;
  const closing = pool.close().catch(() => {}).finally(() => closingPools.delete(closing));
  closingPools.add(closing);
  if (emitEvent) send({ type: 'pool', action: 'release', version: ctx.spVersion, size: pool.size });
}

function releaseIdlePool(ctx) {
  const pool = ctx.pool;
  if (!pool) return;
  // 已取消的请求已从 activeJobs 移除，仍在收尾的线程随旧池一起退出。
  for (const job of activeJobs.values()) if (job.pool === pool) return;
  closeContextPool(ctx, true);
}

function ensurePool(ctx, size) {
  if (!ctx.pool) {
    ctx.pool = new SimulationPool({
      data: ctx.raw,
      size,
      maxQueue: Math.max(256, size * 32),
      timeoutMs: 45000,
      ...(USE_FAST_WORKER ? { workerUrl: FAST_WORKER_URL } : {}),
    });
    send({ type: 'pool', action: 'create', version: ctx.spVersion, size });
  }
  return ctx.pool;
}

function regularPool(ctx, seeds) {
  // 显式 10 遍沿用上游 5 核分批；默认 100 遍与其余批量用满本机 12 核上限。
  const size = reqWorkers <= 0 && seeds === 10 ? Math.min(poolSize, 5) : poolSize;
  // 小批复核直接复用已有线程，避免频繁重建。
  if (ctx.pool && ctx.pool.size !== size && seeds > 5) releaseIdlePool(ctx);
  return ensurePool(ctx, size);
}

function bossPool(ctx, releaseLarge) {
  const bossSize = Math.min(poolSize, 4);
  // 实时首领关释放 12 核大池并缩容为 4 核轻池供 4 遍 Boss 并行，省内存且 R14/R15 换位零冷启。
  if (releaseLarge && ctx.pool && ctx.pool.size > bossSize) releaseIdlePool(ctx);
  return ensurePool(ctx, ctx.pool ? ctx.pool.size : bossSize);
}

function releaseVersionContext(ctx) {
  ctx.activeCount = Math.max(0, ctx.activeCount - 1);
  if (ctx.retired && ctx.activeCount === 0) {
    retiringCtxs.delete(ctx);
    closeContextPool(ctx, true);
  }
}

function acquireVersionContext(spVersion) {
  if (activeVersionCtx && activeVersionCtx.spVersion === spVersion) {
    activeVersionCtx.activeCount++;
    return activeVersionCtx;
  }
  if (activeVersionCtx) {
    const prev = activeVersionCtx;
    activeVersionCtx = null;
    prev.retired = true;
    if (prev.activeCount === 0) {
      closeContextPool(prev, true);
    } else {
      retiringCtxs.add(prev);
    }
  }
  // 先清空默认版本单例与非默认版本缓存：activateVersion() 切到非默认版本时会通过 setData() 覆写默认单例，
  // 若不先重置，后续切回默认版本时 getVersionData() 会误读旧版本对象，同时也能释放不再使用的版本数据引用。
  unstableCapCache.clear();
  resetData?.();
  resetVersionData?.();
  const raw = getVersionData(spVersion);
  const ds = new DataSource(raw, null);
  const ctx = { spVersion, raw, ds, pool: null, gds: new Map(), activeCount: 1, retired: false, warmed: false, bossWarmed: false };
  activeVersionCtx = ctx;
  return ctx;
}

async function handleWarmup(msg) {
  let ctx = null;
  try {
    const spVersion = versionToSpId(msg.gameVersion || 'V3_1_1');
    ctx = acquireVersionContext(spVersion);
    if (ctx.warmed) return;
    ctx.warmed = true;
    if (!USE_FAST_WORKER) return;
    const pool = ensurePool(ctx, poolSize);
    const handles = [];
    for (let i = 0; i < pool.size; i++) {
      handles.push(pool.submit('warmup', {}, { priority: -10 }));
    }
    await Promise.allSettled(handles.map((h) => h.promise));
  } catch {
    /* 预热失败不影响后续正常推演 */
  } finally {
    if (ctx) releaseVersionContext(ctx);
  }
}

async function handlePrepareBoss(msg) {
  if (!USE_FAST_WORKER || activeJobs.size > 0) return;
  let ctx = null;
  try {
    const spVersion = versionToSpId(msg.gameVersion || 'V3_1_1');
    ctx = acquireVersionContext(spVersion);
    if (activeJobs.size > 0) return;
    const bossSize = Math.min(poolSize, 4);
    if (ctx.pool && ctx.pool.size > bossSize) releaseIdlePool(ctx);
    const pool = ensurePool(ctx, ctx.pool ? ctx.pool.size : bossSize);
    if (ctx.bossWarmed) return;
    ctx.bossWarmed = true;
    const handles = [];
    for (let i = 0; i < Math.min(pool.size, bossSize); i++) {
      handles.push(pool.submit('warmupBoss', { spVersion }, { priority: -15 }));
    }
    await Promise.allSettled(handles.map((h) => h.promise));
  } catch {
    /* Boss 预热失败不影响后续正常推演 */
  } finally {
    if (ctx) releaseVersionContext(ctx);
  }
}

function triggerLabelOf(effectKey) {
  const k = String(effectKey || '');
  if (k.includes('useskill')) return '开技';
  if (k.includes('onstart') || k.includes('battlestart')) return '部署';
  if (k.includes('selfkill')) return '击杀';
  if (k.includes('enemykilled')) return '助杀';
  if (k.includes('selfdead') || k.includes('switchhand')) return '退场';
  if (k.includes('abflag')) return '异常';
  if (k.includes('epbreak')) return '爆发';
  if (k.includes('sleepstun')) return '控场';
  return '战中';
}

const splitIds = (s) => String(s ?? '').split(',').map((x) => x.trim()).filter(Boolean);

function normalizeAvatarId(charId) {
  const id = String(charId || '');
  // 卫戍协议里的阿米娅固定是医疗形态
  if (id === 'char_002_amiya') return 'char_1037_amiya3';
  return id;
}

const GARRISON_GRIDS = Object.freeze({
  '0-1': [[0, 0]],
  '1-1': [[0, 0], [0, 1]],
  '1-5': [[0, 1]],
  'x-5': [[1, 0], [0, -1], [0, 0], [0, 1], [-1, 0]],
  'x-4': [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 0], [0, 1], [1, -1], [1, 0], [1, 1]],
  'b-4': [[0, -1]],
  'x-1': [[2, 0], [1, -1], [1, 0], [1, 1], [0, -2], [0, -1], [0, 0], [0, 1], [0, 2], [-1, -1], [-1, 0], [-1, 1], [-2, 0]],
});

function stackMaxScopeMode(it) {
  const bb = it.bb || {};
  if (Number(bb.use_global_range || 0) === 1) return 'global';
  if (Number(bb.use_attack_range || 0) === 1 || Number(bb.bond_use_char_range || 0) === 1) return 'attack';
  if (it.bbStr && it.bbStr.range_id) return 'grid';
  const desc = (it.g && it.g.desc) || '';
  if (desc.includes('攻击范围') || Number(bb.at_root || 0) === 1) return 'attack';
  return 'none';
}

function stackMaxGridExcludesSelf(it) {
  const desc = (it.g && it.g.desc) || '';
  const rid = (it.bbStr && it.bbStr.range_id) || '';
  if (rid === '0-1') return false;
  if (/自身及周围|自身及身前/.test(desc)) return false;
  if (/周围|身前/.test(desc)) return true;
  return false;
}

function stackMaxRangeKeys(it) {
  const mode = stackMaxScopeMode(it);
  if (mode === 'global') return null;
  const u = it.unit;
  if (!u || !Number.isInteger(u.tileR) || !Number.isInteger(u.tileC)) return new Set();
  if (mode === 'attack') {
    if (u.rangeKeySet && u.rangeKeySet.size) return u.rangeKeySet;
    return new Set(absoluteRangeKeys(u.rangeGrid, u.tileR, u.tileC, u.dir));
  }
  if (mode === 'grid') {
    const grid = GARRISON_GRIDS[it.bbStr.range_id];
    if (!grid) return new Set();
    const set = new Set(absoluteRangeKeys(grid, u.tileR, u.tileC, u.dir));
    if (stackMaxGridExcludesSelf(it)) set.delete(u.tileR * COLS + u.tileC);
    return set;
  }
  return new Set();
}

function allocateIntegers(total, weights) {
  const n = weights.length;
  if (!n || !(total > 0)) return new Array(n).fill(0);
  const sumW = weights.reduce((s, w) => s + (w > 0 ? w : 0), 0);
  if (!(sumW > 0)) return new Array(n).fill(0);
  const raw = weights.map((w, i) => {
    const exact = (total * Math.max(0, w)) / sumW;
    const floor = Math.floor(exact);
    return { i, floor, rem: exact - floor, w };
  });
  const rem = total - raw.reduce((s, x) => s + x.floor, 0);
  raw.sort((a, b) => (b.rem - a.rem) || (b.w - a.w) || (a.i - b.i));
  for (let k = 0; k < rem && k < raw.length; k++) raw[k].floor += 1;
  const out = new Array(n).fill(0);
  for (const x of raw) out[x.i] = x.floor;
  return out;
}

function formatPct(factor) {
  const pct = Math.round(factor * 1000) / 10;
  return `+${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`;
}

function stepAmountOf(battle, inst) {
  const bb = inst.bb || {};
  let base;
  switch (inst.bbStr?.bond_add_type) {
    case 'by_charcount_samerow':
      base = rowMates(battle, inst.unit).length * Number(bb.bond_add_count_multi ?? bb.bond_add_count ?? 1);
      break;
    case 'by_charlevel':
      base = tierOf(inst.unit) * Number(bb.bond_add_count ?? 1);
      break;
    default:
      base = Number(bb.bond_add_count ?? 0);
      break;
  }
  return base * (inst.grantStack || 1);
}

function pickSwitchBenchOp(battle, ps, unit, switchBondIds, chessMap, ds) {
  const bench = ps?.input?.bench;
  if (!Array.isArray(bench) || !bench.length) return null;
  const r = unit.homeR;
  const c = unit.homeC;
  if (!Number.isInteger(r) || !Number.isInteger(c)) return null;
  const onBoardUids = new Set(battle.allyUnits.filter((u) => u && u.uid != null).map((u) => u.uid));
  const picks = bench
    .filter((e) => e && e.kind === 'chess'
      && (!switchBondIds.length || switchBondIds.every((b) => (Array.isArray(e.bonds) ? e.bonds : []).includes(b)))
      && !onBoardUids.has(e.uid))
    .sort((a, b) => (b.idx | 0) - (a.idx | 0));
  for (const e of picks) {
    const resolvedDef = ds && (e.standIn || e.diy)
      ? ds.getChess(e.chessId, e.standIn ? { standIn: true } : { diy: e.diy })
      : null;
    const pos = resolvedDef?.position ?? chessMap[e.chessId]?.position;
    const ranged = pos === 'RANGED';
    if (battle.grid.inRect(r, c) && battle.grid.canStand(r, c, { ranged })) return e;
  }
  return null;
}

/**
 * 基于真实战斗开局态（createBattleFromSpec + battle.start()，零 tick 耗时 ~2–3ms）读取所有
 * 「不稳定战斗叠层特质（IN_BATTLE garrison_add_bond）」干员的实际理论上限（cap）与触发标签：
 *   - 自动包含 Mon3tr（周围八格 +30%/+60%）、薇薇安娜（全局同盟约 +7/+14，含双薇薇安娜与大嘴莫布临时精锐）、
 *     凛御银灰（自身及身前一格谢拉格/灵巧 +75%/+150%，含调和）、坚雷【正直教官】（+当前回合数）、
 *     阿米娅（身前一格每次叠层额外 +1/+2 不受上限影响）、变形同构体附加盟约、
 *     授予型特质（华法琳按受授干员实际加成算上限、荒芜拉普兰德★汇总全体叙拉古）、
 *     佩佩身后一格（b-4）与耀骑士临光替补独有的盟约，以及 999 满层余量截断。
 */
const UNSTABLE_CAP_CACHE_LIMIT = 32;
const unstableCapCache = new Map();

function unstableCapCacheKey(spec, playerId, ctx) {
  const pSpec = (spec?.players || []).find((p) => p && (p.playerId === playerId || p.id === playerId)) || spec?.players?.[0];
  if (!pSpec) return '';
  const sortedBonds = Object.entries(pSpec.bonds || {})
    .filter(([, v]) => v && (v.active || v.count > 0 || v.layers > 0))
    .sort((a, b) => a[0].localeCompare(b[0]));
  const sortedUnits = [...(pSpec.units || [])].sort((a, b) => (a.uid ?? 0) - (b.uid ?? 0));
  const sortedBench = [...(pSpec.bench || [])].sort((a, b) => (a.uid ?? 0) - (b.uid ?? 0));
  return JSON.stringify([
    ctx.spVersion,
    playerId,
    spec.round,
    spec.stageId,
    pSpec.bandId,
    pSpec.commandEffectId,
    pSpec.commandMarks,
    sortedBonds,
    sortedUnits,
    sortedBench,
  ]);
}

function computeUnstableOperatorCaps(spec, playerId, ctx, unitMetaByUid) {
  const cacheKey = unstableCapCacheKey(spec, playerId, ctx);
  if (cacheKey && unstableCapCache.has(cacheKey)) {
    const hit = unstableCapCache.get(cacheKey);
    unstableCapCache.delete(cacheKey);
    unstableCapCache.set(cacheKey, hit);
    return hit;
  }
  const out = computeUnstableOperatorCapsUncached(spec, playerId, ctx, unitMetaByUid);
  if (cacheKey) {
    unstableCapCache.set(cacheKey, out);
    if (unstableCapCache.size > UNSTABLE_CAP_CACHE_LIMIT) {
      const oldest = unstableCapCache.keys().next();
      if (!oldest.done) unstableCapCache.delete(oldest.value);
    }
  }
  return out;
}

function computeUnstableOperatorCapsUncached(spec, playerId, ctx, unitMetaByUid) {
  const out = new Map();
  const pSpec = (spec?.players || []).find((p) => p && (p.playerId === playerId || p.id === playerId)) || spec?.players?.[0];
  if (!pSpec) return out;

  const maxLayerCap = Number.isFinite(BOND_LAYER_CAP) && BOND_LAYER_CAP > 0 ? BOND_LAYER_CAP : 999;

  // 严格只认定真正激活（active === true 或 tier > 0）的可叠层盟约，同时记录战前初始层数以计算 999 余量
  const activeBonds = new Set();
  const startLayers = new Map();
  for (const [bId, bVal] of Object.entries(pSpec.bonds || {})) {
    const active = typeof bVal === 'object' ? Boolean(bVal.active || (bVal.tier ?? 0) > 0) : Boolean(bVal);
    if (active && !ctx.raw.bonds?.[bId]?.noStack) {
      activeBonds.add(bId);
      const layers = typeof bVal === 'object' ? Math.max(0, Number(bVal.layers) || 0) : 0;
      startLayers.set(bId, layers);
    }
  }

  // 构建零刷怪开局探针：完整执行部署、ADD_BOND 授予与 battleStart（applyStackMax），获取 100% 对齐模拟器的实例上限
  activateVersion(ctx, mods);
  const battle = createBattleFromSpec({ ...spec, spawns: [] }, ctx.ds, { recordEvents: false, logger: QUIET_LOGGER });
  battle.start();

  const ps = battle.getPlayer(playerId);
  if (!ps) return out;
  const chessMap = ctx.raw.chess || {};
  const garrisons = ctx.raw.garrisons || {};
  // 同格的命令候补尚未部署，不能覆盖首发的前方格或重复计入开局叠层。
  const ownOps = battle.allyUnits.filter((u) => u && u.kind === 'op' && !u.deferDeploy && u.ownerId === playerId);
  const opByHome = new Map();
  for (const u of ownOps) {
    if (Number.isInteger(u.homeR) && Number.isInteger(u.homeC)) {
      opByHome.set(`${u.homeR},${u.homeC}`, u);
    }
  }

  const unitDisplayMeta = (u) => {
    const meta = unitMetaByUid.get(u.uid);
    const cid = meta?.chessId || u.defId || '';
    const cDef = chessMap[cid];
    return {
      uid: u.uid,
      name: meta?.name || cDef?.name || u.name || cid,
      charId: normalizeAvatarId(meta?.charId || cDef?.charId || u.def?.charId || ''),
      elite: meta?.elite ?? (Boolean(cDef?.isGolden) || String(cid).endsWith('_b')),
    };
  };

  // 1) 采集所有战中叠层上限加成来源（用于拆解 capBoosts 与识别未生效预警）：
  //    a) bondstackmax（Mon3tr / 薇薇安娜 / 凛御银灰）
  const stackMaxBoosters = [];
  const factorSourcesByUnit = new Map();
  const addSourcesByUnit = new Map();
  const pushMapArr = (map, key, item) => {
    let arr = map.get(key);
    if (!arr) { arr = []; map.set(key, arr); }
    arr.push(item);
  };
  for (const inst of battle._garInstances || []) {
    if (!inst || !inst.unit || inst.unit.ownerId !== playerId || inst.payload) continue;
    let eff = null;
    if (inst.key === 'act3autochess_gar_event_battlestart' && inst.bbStr?.garrison_type === 'garrison_trigger_buff') {
      const childG = garrisons[inst.bbStr.garrison_trigger_buff_garrison_key];
      if (childG?.effectKey === 'act3autochess_gar_effect_bondstackmax') {
        eff = { unit: inst.unit, g: childG, gid: childG.garrisonId, key: childG.effectKey, bb: childG.bb || {}, bbStr: childG.bbStr || {} };
      }
    } else if (inst.key === 'act3autochess_gar_effect_bondstackmax') {
      eff = inst;
    }
    if (!eff) continue;
    const add = Object.prototype.hasOwnProperty.call(eff.bb, 'max_add') ? Number(eff.bb.max_add) || 0 : 0;
    const factor = Object.prototype.hasOwnProperty.call(eff.bb, 'max_factor') ? Number(eff.bb.max_factor) || 0 : 0;
    if (!add && !factor) continue;
    const srcUnit = eff.unit;
    const um = unitDisplayMeta(srcUnit);
    const mode = stackMaxScopeMode(eff);
    const global = mode === 'global';
    const keys = global ? null : stackMaxRangeKeys(eff);
    const need = splitIds(eff.bbStr.filter_bond_ids);
    const bySelf = Number(eff.bb.filter_bond_by_self || 0) === 1;
    const mine = new Set(unitBonds(srcUnit));
    const detail = factor && add ? `${formatPct(factor)}/+${add}` : factor ? formatPct(factor) : `+${add}`;
    let missReason = '范围内无战中叠层干员';
    if (bySelf) {
      missReason = '场上无同盟约战中叠层干员';
    } else if (need.length) {
      const bNames = need.map((id) => ctx.raw.bonds?.[id]?.name || id).join('/');
      const scopeLabel = stackMaxGridExcludesSelf(eff) ? '身前一格' : '自身及身前';
      missReason = `${scopeLabel}无${bNames}叠层干员`;
    } else if (eff.bbStr.range_id === 'x-4') {
      missReason = '周围八格无战中叠层干员';
    }
    const entry = {
      sourceKey: `bondstackmax:${srcUnit.uid}`,
      kind: 'bondstackmax',
      stageOrder: factor ? 1 : 2,
      unit: srcUnit,
      uid: srcUnit.uid,
      name: um.name,
      charId: um.charId,
      elite: um.elite,
      factor,
      add,
      detail,
      missReason,
      matched: false,
    };
    stackMaxBoosters.push(entry);
    for (const t of ownOps) {
      if (!Number.isInteger(t.tileR) || !Number.isInteger(t.tileC)) continue;
      if (bySelf && t === srcUnit) continue;
      if (bySelf && !unitBonds(t).some((b) => mine.has(b))) continue;
      if (need.length && !need.some((b) => isMember(battle, t, b))) continue;
      if (!global && (!keys || !keys.has(t.tileR * COLS + t.tileC))) continue;
      if (factor) pushMapArr(factorSourcesByUnit, t, entry);
      if (add) pushMapArr(addSourcesByUnit, t, entry);
    }
  }

  //    b) extra_cnt（阿米娅 garrison_114 → garrison_235 / 旧版魔王 addition_cnt）
  const extraBoosters = [];
  const extraSourcesByUnit = new Map();
  const seenExtraGranterUids = new Set();
  const registerExtraBooster = (srcUnit, targetUnit, extraCnt) => {
    if (!srcUnit || !(extraCnt > 0)) return;
    const um = unitDisplayMeta(srcUnit);
    const entry = {
      sourceKey: `extra:${srcUnit.uid}`,
      kind: 'extra',
      stageOrder: 3,
      unit: srcUnit,
      uid: srcUnit.uid,
      name: um.name,
      charId: um.charId,
      elite: um.elite,
      extraCnt,
      detail: `每次+${extraCnt}`,
      missReason: targetUnit ? '身前干员无战中叠层特质' : '身前一格无干员',
      matched: false,
    };
    extraBoosters.push(entry);
    if (targetUnit) pushMapArr(extraSourcesByUnit, targetUnit, entry);
  };
  for (const inst of battle._garInstances || []) {
    if (!inst || !inst.unit || inst.unit.ownerId !== playerId || inst.payload) continue;
    if (inst.key === 'ADD_BOND' || inst.g?.battleRuneKey === 'give_garrion_to_front') {
      const giveId = inst.bbStr?.give_garrison_id ?? inst.bbStr?.give_garrion_id;
      const g2 = giveId ? garrisons[giveId] : null;
      if (g2?.effectKey === 'act3autochess_gar_effect_ex_bond_cnt') {
        const extraCnt = Number(g2.bb?.extra_cnt) || 0;
        const [fr, fc] = frontOf(inst.unit.homeR, inst.unit.homeC, inst.unit.dir);
        const frontOp = opByHome.get(`${fr},${fc}`) || null;
        seenExtraGranterUids.add(inst.unit.uid);
        registerExtraBooster(inst.unit, frontOp, extraCnt);
      }
    } else if (inst.key === 'act1autochess_gar_event_addition_cnt') {
      if (inst.bbStr?.range_id && inst.bbStr.range_id !== '1-1') continue;
      const [fr, fc] = frontOf(inst.unit.homeR, inst.unit.homeC, inst.unit.dir);
      const frontOp = opByHome.get(`${fr},${fc}`) || null;
      seenExtraGranterUids.add(inst.unit.uid);
      registerExtraBooster(inst.unit, frontOp, Number(inst.bb?.extra_cnt) || 0);
    }
  }
  // 兜底：若存在直接挂载（非通过 ADD_BOND 授予）的 ex_bond_cnt 实例
  for (const inst of battle._garInstances || []) {
    if (!inst || !inst.unit || inst.unit.ownerId !== playerId || inst.payload) continue;
    if (inst.key !== 'act3autochess_gar_effect_ex_bond_cnt') continue;
    const granter = inst.grantedBy?.unit || null;
    if (granter && seenExtraGranterUids.has(granter.uid)) continue;
    registerExtraBooster(granter || inst.unit, inst.unit, Number(inst.bb?.extra_cnt) || 0);
  }

  //    c) 坚雷「正直教官」主动指令（commandLayerCapBonus）命中追踪
  const cmdMatchedUnits = new Set();
  const roundNum = Math.max(0, Number(spec?.round) || 0);
  const makeCommandBoostMeta = (bonus) => ({
    sourceKey: 'command:band_limit',
    kind: 'command',
    stageOrder: 2,
    name: '坚雷·正直教官',
    charId: 'char_260_durnar',
    elite: false,
    detail: roundNum > 0 && bonus === roundNum ? `R${roundNum}指令` : `+${bonus}`,
  });

  // 2) 按归属干员（attrUnit = grantedBy ? grantedBy.unit : inst.unit）汇总每个战斗叠层特质实例的有效上限与加成拆解
  const accByUid = new Map();
  const duplicateWarnEntries = [];
  const addBoostDelta = (boostMap, meta, delta) => {
    if (!(delta > 0)) return;
    const prev = boostMap.get(meta.sourceKey);
    if (prev) prev.delta += delta;
    else boostMap.set(meta.sourceKey, {
      sourceKey: meta.sourceKey,
      kind: meta.kind,
      stageOrder: meta.stageOrder,
      name: meta.name,
      charId: meta.charId,
      elite: meta.elite,
      detail: meta.detail,
      delta,
    });
  };
  const getAcc = (u) => {
    let rec = accByUid.get(u.uid);
    if (!rec) {
      const um = unitDisplayMeta(u);
      rec = {
        uid: u.uid,
        name: um.name,
        elite: um.elite,
        capByBond: new Map(),
        baseCapByBond: new Map(),
        boostsByBond: new Map(),
        wholeCapSum: 0,
        wholeBaseCapSum: 0,
        wholeBoosts: new Map(),
        hasFiniteCap: false,
        hasUncapped: false,
        trigger: '',
        targetBondIds: new Set(),
      };
      accByUid.set(u.uid, rec);
    }
    return rec;
  };
  const recordBondContrib = (rec, b, effCap, rawCap, boostEntries) => {
    rec.capByBond.set(b, (rec.capByBond.get(b) || 0) + effCap);
    rec.baseCapByBond.set(b, (rec.baseCapByBond.get(b) || 0) + rawCap);
    if (boostEntries.length) {
      let bm = rec.boostsByBond.get(b);
      if (!bm) { bm = new Map(); rec.boostsByBond.set(b, bm); }
      for (const item of boostEntries) addBoostDelta(bm, item.meta, item.delta);
    }
  };
  const decomposeInstanceCap = (inst, baseCap, step, isSwitchHand) => {
    const rawBaseVal = Number(inst.g?.bb?.max_add_count_per_battle);
    const rawBase = Number.isFinite(rawBaseVal) && rawBaseVal > 0 ? Math.floor(rawBaseVal) : null;
    const carrier = inst.unit;
    const fSrcs = factorSourcesByUnit.get(carrier) || [];
    const aSrcs = addSourcesByUnit.get(carrier) || [];
    const eSrcs = isSwitchHand ? [] : (extraSourcesByUnit.get(carrier) || []);
    const cmdBonus = Math.max(0, Math.floor(Number(carrier.commandLayerCapBonus) || 0));

    if (baseCap == null || rawBase == null) {
      return { rawBase: null, effCapPerBond: null, boosts: [], fSrcs, aSrcs, eSrcs, cmdBonus };
    }

    const boosts = [];
    const factorSum = fSrcs.reduce((s, x) => s + x.factor, 0);
    const scaledBase = factorSum ? Math.ceil(rawBase * (1 + factorSum) - 1e-9) : rawBase;
    const factorGain = Math.max(0, scaledBase - rawBase);
    if (factorGain > 0 && fSrcs.length) {
      const shares = allocateIntegers(factorGain, fSrcs.map((x) => x.factor));
      for (let i = 0; i < fSrcs.length; i++) {
        if (shares[i] > 0) boosts.push({ meta: fSrcs[i], delta: shares[i] });
      }
    }

    let addSum = cmdBonus;
    if (cmdBonus > 0) boosts.push({ meta: makeCommandBoostMeta(cmdBonus), delta: cmdBonus });
    for (const s of aSrcs) {
      const a = Math.max(0, Math.round(s.add));
      addSum += a;
      if (a > 0) boosts.push({ meta: s, delta: a });
    }

    const expectedCap = Math.max(0, scaledBase) + addSum;
    const extraSum = eSrcs.reduce((s, x) => s + x.extraCnt, 0);
    const triggers = !isSwitchHand && step > 0 ? Math.ceil(baseCap / step) : 0;
    if (triggers > 0 && eSrcs.length) {
      for (const s of eSrcs) {
        const d = triggers * s.extraCnt;
        if (d > 0) boosts.push({ meta: s, delta: d });
      }
    }

    const effCapPerBond = extraSum > 0 && triggers > 0 ? baseCap + triggers * extraSum : baseCap;
    // 防御对齐：若未来引擎存在未登记的上限修正，保持 alignedBase + sum(boosts) === effCapPerBond
    const alignedBase = expectedCap === baseCap ? rawBase : Math.max(0, effCapPerBond - boosts.reduce((s, x) => s + x.delta, 0));
    return { rawBase: alignedBase, effCapPerBond, boosts, fSrcs, aSrcs, eSrcs, cmdBonus };
  };
  const markBoostersMatched = (d, hasFinite) => {
    for (const s of d.eSrcs) s.matched = true;
    if (hasFinite) {
      for (const s of d.fSrcs) s.matched = true;
      for (const s of d.aSrcs) s.matched = true;
      if (d.cmdBonus > 0) cmdMatchedUnits.add(d.carrier);
    }
  };

  for (const inst of battle._garInstances || []) {
    if (!inst || !inst.unit || inst.unit.ownerId !== playerId || inst.payload) continue;
    if (inst.bbStr?.garrison_type !== 'garrison_add_bond') continue;
    // 临时层数（如 烈夏 bond_add_as_tmp=1）走 tempLayers，不进入永久 unitLayerGains，不作不稳定预警
    if (Number(inst.bb?.bond_add_as_tmp) === 1) continue;

    const attrUnit = inst.grantedBy ? inst.grantedBy.unit : inst.unit;
    if (!attrUnit || attrUnit.uid == null) continue;

    const baseCap = Number.isFinite(inst.cap) && inst.cap > 0 ? Math.floor(inst.cap) : null;
    const step = Math.floor(stepAmountOf(battle, inst));
    const bondType = String(inst.bbStr?.bond_type || '');
    const isSwitchHand = inst.key === 'act3autochess_gar_effect_switchhand_triggergar';
    const decomp = decomposeInstanceCap(inst, baseCap, step, isSwitchHand);
    decomp.carrier = inst.unit;
    const { rawBase, effCapPerBond, boosts } = decomp;

    // 有候选替补不代表必定换人。临光自身仍按完整回合上限计算（含上限加成），
    // 共用盟约不再重复加一次；只有替补独有的激活盟约单独计一次换人收益。
    if (isSwitchHand && step > 0) {
      const switchBondIds = splitIds(inst.bbStr?.switch_bond_id);
      const benchPick = pickSwitchBenchOp(battle, ps, inst.unit, switchBondIds, chessMap, ctx.ds);
      const own = new Set(unitBonds(inst.unit));
      for (const b of benchPick?.bonds ?? []) {
        if (own.has(b) || !activeBonds.has(b)) continue;
        const rec = getAcc(attrUnit);
        if (!rec.trigger) rec.trigger = triggerLabelOf(inst.key);
        rec.hasFiniteCap = true;
        rec.targetBondIds.add(b);
        const once = Math.min(step, baseCap ?? step);
        recordBondContrib(rec, b, once, once, []);
      }
    }

    if (bondType === 'bond_actived_maxstack') {
      if (!activeBonds.size) continue;
      const rec = getAcc(attrUnit);
      if (!rec.trigger) rec.trigger = triggerLabelOf(inst.key);
      markBoostersMatched(decomp, effCapPerBond != null);
      for (const b of activeBonds) rec.targetBondIds.add(b);
      if (effCapPerBond != null) {
        rec.hasFiniteCap = true;
        rec.wholeCapSum += effCapPerBond;
        rec.wholeBaseCapSum += rawBase;
        for (const item of boosts) addBoostDelta(rec.wholeBoosts, item.meta, item.delta);
      } else {
        rec.hasUncapped = true;
      }
      continue;
    }

    let stackable = [];
    if (bondType === 'bond_by_id') {
      stackable = splitIds(inst.bbStr?.bond_id).filter((b) => activeBonds.has(b));
    } else if (bondType === 'bond_self' || bondType === 'bond_self_chess') {
      stackable = unitBonds(inst.unit).filter((b) => activeBonds.has(b));
    } else if (bondType === 'bond_allinrange') {
      // 如佩佩 garrison_237（b-4 身后一格干员的已激活盟约，按 capKey|bond 各自限额）
      const grid = GARRISON_GRIDS[inst.bbStr?.bond_range_id] || GARRISON_GRIDS['b-4'];
      const keys = new Set(absoluteRangeKeys(grid, inst.unit.homeR, inst.unit.homeC, inst.unit.dir));
      const found = new Set();
      for (const t of ownOps) {
        if (t === inst.unit || !Number.isInteger(t.homeR) || !Number.isInteger(t.homeC)) continue;
        if (!keys.has(t.homeR * COLS + t.homeC)) continue;
        for (const b of unitBonds(t)) {
          if (activeBonds.has(b)) found.add(b);
        }
      }
      stackable = [...found];
    }

    if (!stackable.length) continue;
    markBoostersMatched(decomp, effCapPerBond != null);
    if (Array.isArray(inst.duplicateGranters) && inst.duplicateGranters.length) {
      for (const dup of inst.duplicateGranters) {
        if (dup && dup.uid != null) duplicateWarnEntries.push({ primaryUid: attrUnit.uid, dup });
      }
    }
    const rec = getAcc(attrUnit);
    if (!rec.trigger) rec.trigger = triggerLabelOf(inst.key);
    for (const b of stackable) {
      rec.targetBondIds.add(b);
      if (effCapPerBond != null) {
        rec.hasFiniteCap = true;
        recordBondContrib(rec, b, effCapPerBond, rawBase, boosts);
      } else {
        rec.hasUncapped = true;
      }
    }
  }

  const mergeClippedBoosts = (destMap, srcMap, rawTotal, baseTotal, room) => {
    const finalVal = Math.min(rawTotal, room);
    const baseVal = Math.min(baseTotal, room);
    const netBoost = Math.max(0, finalVal - baseVal);
    const rawBoost = Math.max(0, rawTotal - baseTotal);
    const clipped = rawBoost > 0 && netBoost < rawBoost;
    if (netBoost > 0 && srcMap && srcMap.size) {
      const items = [...srcMap.values()];
      if (netBoost === rawBoost) {
        for (const item of items) addBoostDelta(destMap, item, item.delta);
      } else {
        const shares = allocateIntegers(netBoost, items.map((x) => x.delta));
        for (let i = 0; i < items.length; i++) {
          if (shares[i] > 0) addBoostDelta(destMap, items[i], shares[i]);
        }
      }
    }
    return { finalVal, baseVal, clipped };
  };

  for (const rec of accByUid.values()) {
    let totalCap = 0;
    let totalBaseCap = 0;
    let anyClipped = false;
    const mergedBoosts = new Map();
    const clippedCapBonds = [];
    for (const [bId, cVal] of rec.capByBond.entries()) {
      const room = Math.max(0, maxLayerCap - (startLayers.get(bId) || 0));
      const bVal = rec.baseCapByBond.get(bId) ?? cVal;
      const r = mergeClippedBoosts(mergedBoosts, rec.boostsByBond.get(bId), cVal, bVal, room);
      totalCap += r.finalVal;
      totalBaseCap += r.baseVal;
      if (r.clipped) anyClipped = true;
      const rounded = Math.round(r.finalVal);
      if (rounded > 0) {
        clippedCapBonds.push({ id: bId, name: ctx.raw.bonds?.[bId]?.name || bId, cap: rounded });
      }
    }
    if (rec.wholeCapSum > 0) {
      let maxRoom = 0;
      for (const bId of activeBonds) {
        const room = Math.max(0, maxLayerCap - (startLayers.get(bId) || 0));
        if (room > maxRoom) maxRoom = room;
      }
      const r = mergeClippedBoosts(mergedBoosts, rec.wholeBoosts, rec.wholeCapSum, rec.wholeBaseCapSum, maxRoom);
      totalCap += r.finalVal;
      totalBaseCap += r.baseVal;
      if (r.clipped) anyClipped = true;
    }
    const cap = rec.hasUncapped ? null : (rec.hasFiniteCap ? Math.round(totalCap) : null);
    if (cap === 0 && !rec.hasUncapped) continue;

    let baseCap;
    let capBoosts;
    let capDetail;
    if (cap != null && cap > 0 && mergedBoosts.size > 0) {
      const sortedBoosts = [...mergedBoosts.values()]
        .filter((x) => x.delta > 0)
        .sort((a, b) => (a.stageOrder - b.stageOrder) || (b.delta - a.delta) || a.name.localeCompare(b.name));
      const boostSum = sortedBoosts.reduce((s, x) => s + x.delta, 0);
      if (boostSum > 0) {
        baseCap = Math.max(0, cap - boostSum);
        capBoosts = sortedBoosts.map(({ kind, name, charId, elite, delta, detail }) => ({
          kind, name, charId, elite, delta, detail,
        }));
        const parts = capBoosts.map((b) => {
          const label = `${b.name}${b.elite ? '★' : ''}`;
          if (b.kind === 'command') return `${label}+${b.delta}`;
          if (b.detail === `+${b.delta}`) return `${label}+${b.delta}`;
          return `${label}(${b.detail})+${b.delta}`;
        });
        const clipNote = anyClipped ? '受999上限截断；' : '';
        capDetail = `基础${baseCap} → ${cap}（${clipNote}${parts.join('、')}）`;
      }
    }

    const capBonds =
      cap != null && cap > 0 && rec.wholeCapSum === 0 && clippedCapBonds.length >= 2
        ? clippedCapBonds.sort((a, b) => (b.cap - a.cap) || a.name.localeCompare(b.name, 'zh-CN'))
        : undefined;

    out.set(rec.uid, {
      uid: rec.uid,
      name: rec.name,
      elite: rec.elite,
      cap,
      ...(baseCap != null ? { baseCap } : {}),
      ...(capBonds ? { capBonds } : {}),
      ...(capBoosts ? { capBoosts } : {}),
      ...(capDetail ? { capDetail } : {}),
      trigger: rec.trigger || '战中',
      targetBondIds: [...rec.targetBondIds],
    });
  }

  // 2.5) 同星授予冲突（如双白/双金华法琳对准同一干员）：主华法琳保留上限，其余同星华法琳标记「不叠上限」
  for (const { primaryUid, dup } of duplicateWarnEntries) {
    if (!out.has(primaryUid) || out.has(dup.uid)) continue;
    const um = unitDisplayMeta(dup);
    out.set(dup.uid, {
      uid: dup.uid,
      name: um.name,
      elite: um.elite,
      cap: null,
      trigger: '同星不叠上限',
      warnText: '不叠上限',
      targetBondIds: [],
    });
  }

  // 3) 兜底提示：「身前一格授予特质」（如华法琳）但身前无人时，仍展示单盟约基准上限并标「缺前置」
  for (const u of ownOps) {
    if (u.uid == null || out.has(u.uid)) continue;
    const meta = unitMetaByUid.get(u.uid);
    const cid = meta?.chessId || u.defId || '';
    const cDef = chessMap[cid];
    if (!cDef) continue;
    for (const gid of cDef.garrisonIds || []) {
      const g = garrisons[gid];
      if (!g || g.eventType !== 'IN_BATTLE') continue;
      const giveId = g.bbStr?.give_garrison_id ?? g.bbStr?.give_garrion_id;
      if (!giveId || !String(g.desc || '').includes('身前一格')) continue;
      const g2 = garrisons[giveId];
      if (!g2 || g2.eventType !== 'IN_BATTLE' || g2.bbStr?.garrison_type !== 'garrison_add_bond') continue;
      const [fr, fc] = frontOf(u.homeR, u.homeC, u.dir);
      if (opByHome.has(`${fr},${fc}`)) continue;
      const maxPerBond = Number(g2.bb?.max_add_count_per_battle);
      if (Number.isFinite(maxPerBond) && maxPerBond > 0) {
        out.set(u.uid, {
          uid: u.uid,
          name: meta?.name || cDef.name || cid,
          elite: meta?.elite ?? Boolean(cDef.isGolden),
          cap: Math.round(maxPerBond),
          trigger: '缺前置',
          targetBondIds: [],
        });
        break;
      }
    }
  }

  // 4) 未生效叠层加成预警：Mon3tr / 薇薇安娜 / 凛御银灰 / 阿米娅（及魔王） / 坚雷「正直教官」
  for (const b of stackMaxBoosters) {
    if (b.matched || b.uid == null || out.has(b.uid)) continue;
    out.set(b.uid, {
      uid: b.uid,
      name: b.name,
      elite: b.elite,
      cap: null,
      trigger: b.missReason,
      warnText: '未生效',
      targetBondIds: [],
    });
  }
  for (const b of extraBoosters) {
    if (b.matched || b.uid == null || out.has(b.uid)) continue;
    out.set(b.uid, {
      uid: b.uid,
      name: b.name,
      elite: b.elite,
      cap: null,
      trigger: b.missReason,
      warnText: '未生效',
      targetBondIds: [],
    });
  }
  for (const u of ownOps) {
    if (!(Number(u.commandLayerCapBonus) > 0) || cmdMatchedUnits.has(u)) continue;
    const um = unitDisplayMeta(u);
    const synthUid = -(870000 + Math.abs(Number(u.uid) || 0));
    if (out.has(synthUid)) continue;
    out.set(synthUid, {
      uid: synthUid,
      name: '正直教官',
      elite: false,
      cap: null,
      trigger: `目标「${um.name}」无战中叠层上限特质`,
      warnText: '未生效',
      targetBondIds: [],
    });
  }

  return out;
}

// 超时未刷新条目未保留 mods，按生成队列的时间和标签还原归属。
function missedKill(b, pp, unspawned, spawns) {
  if (pp.leaked?.some(l => l.mods?.bountyId === b.id)) return true;
  return unspawned?.some(u => {
    if (u.mods?.bountyId) return u.mods.bountyId === b.id;
    if (u.tag !== 'bounty' || u.enemyKey !== b.enemyId) return false;
    return spawns.some(s => {
      if (s.mods?.bountyId !== b.id) return false;
      for (let i = 0; i < (s.count || 1); i++) {
        if (Math.abs(u.time - (s.time + i * (s.interval || 0))) < 1e-6) return true;
      }
      return false;
    });
  });
}

export function diagnose(seedSpec, ctx, playerId, missed = new Set()) {
  return runDiagnose(seedSpec, ctx, mods, playerId, missed);
}

function evaluateRunFailure(index, run, playerId, bountySpecs, mode, spawns) {
  const pp = run.result?.perPlayer?.[playerId];
  const counted = (pp?.leaked || []).filter((l) => l && l.counted !== false);
  const missed = new Set();
  if (bountySpecs.length && pp) {
    bountySpecs.forEach((b) => {
      const lost = b.payout === 'perfect' ? counted.length > 0 : missedKill(b, pp, run.result.unspawned, spawns);
      if (lost && (mode === 'duck' || b.kind !== 'duck')) missed.add(b.id);
    });
  }
  return { index, missed, leaks: counted.length, failed: Boolean(missed.size || counted.length) };
}

function sameMissedSet(a, b) {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

function medianOf(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

async function handleRun(msg) {
  const id = msg.id;
  const snapshot = msg.snapshot;
  const seeds = Math.max(1, Math.min(200, Number(msg.seeds) || 100));
  const seedOffset = Math.max(0, Math.trunc(Number(msg.seedOffset) || 0));
  const wantPartial = !msg.noPartial && seeds >= 40;
  const partialTarget = wantPartial ? Math.min(20, Math.max(10, poolSize)) : 0;
  const t0 = performance.now();

  const spVersion = versionToSpId(snapshot.gameVersion);
  const ctx = acquireVersionContext(spVersion);

  const job = { handles: [], cancelled: false };
  activeJobs.set(id, job);

  try {
    if (snapshot.round === 14 || snapshot.round === 15) {
      if (USE_FAST_WORKER) {
        const pool = bossPool(ctx, msg.releasePool === true);
        job.pool = pool;
        let partialSent = false;
        const submitBossSeed = (seed, enableProbe) => {
          const handle = pool.submit(
            'bossSeed',
            { snapshot, seed, spVersion, enableProbe },
            {
              priority: seed === 1 ? 2 : 1,
              onProgress: seed === 1 ? (ev) => {
                if (job.cancelled || !ev) return;
                if (ev.kind === 'bossProgress' && ev.progress) {
                  send({ type: 'bossProgress', id, progress: ev.progress });
                } else if (ev.kind === 'limits' && Array.isArray(ev.limits)) {
                  send({ type: 'limits', id, limits: ev.limits });
                }
              } : undefined,
            },
          );
          job.handles.push(handle);
          return handle.promise.then((val) => {
            if (!partialSent && !job.cancelled) {
              partialSent = true;
              const partialOpts = enableProbe
                ? {
                    elapsedMs: performance.now() - t0,
                    limits: val.probeRows,
                    probeUnavailable: val.probeUnavailable,
                    probeErrors: val.probeErrors,
                  }
                : {
                    elapsedMs: performance.now() - t0,
                  };
              const partialBoss = mergeBossSeedResults([val.seedResult], partialOpts);
              if (partialBoss) send({ type: 'boss', id, partial: true, boss: partialBoss });
            }
            return val;
          });
        };
        const [r1, r2, r3, r4] = await Promise.all([
          submitBossSeed(1, true),
          submitBossSeed(2, true),
          submitBossSeed(3, false),
          submitBossSeed(4, false),
        ]);
        if (job.cancelled) return;
        const mergedLimits = mergeBossProbeRows(r1.probeRows, r2.probeRows);
        const finalBoss = mergeBossSeedResults([r1.seedResult, r2.seedResult, r3.seedResult, r4.seedResult], {
          elapsedMs: performance.now() - t0,
          limits: mergedLimits,
          probeUnavailable: Boolean(r1.probeUnavailable || r2.probeUnavailable),
          probeErrors: (r1.probeErrors || 0) + (r2.probeErrors || 0),
        });
        send({ type: 'boss', id, partial: false, boss: finalBoss });
        return;
      }
      // 回退主线程模式：首领联算只使用调度线程。回放跳转保留常规池，实时对局按需释放。
      if (msg.releasePool === true) releaseIdlePool(ctx);
      const probe = mods.BOSS_PROBE_VERSION === 1
        ? createBossProbe(mods, ctx.raw, `seat-${snapshot.seat}`, limits => {
            if (!job.cancelled) send({ type: 'limits', id, limits });
          })
        : null;
      await runBossPrediction(snapshot, ctx, mods, builder, {
        attachProbe: probe?.attach,
        onProgress: progress => send({ type: 'bossProgress', id, progress }),
        cancelled: () => job.cancelled,
        onResult: (boss, partial) => send({
          type: 'boss', id, partial,
          boss: { ...boss, limits: probe?.rows(boss.durationSec), probeUnavailable: !probe, probeErrors: probe?.failures },
        }),
      });
      return;
    }
    activateVersion(ctx, mods);
    const { spec, playerId, bountySpecs, spawns, scheduledCount, assumptions, unitMetaByUid } = buildSpecFromSnapshot(snapshot, ctx);
    job.pool = regularPool(ctx, seeds);
    const specFor = index => ({ ...spec, seed: (seedOffset + index + 1) * 1009 + snapshot.round * 37 + snapshot.seat });
    const unstableCaps = computeUnstableOperatorCaps(spec, playerId, ctx, unitMetaByUid);
    const mode = bountySpecs.some(b => b.kind !== 'duck') ? 'bounty' : 'duck';

    const aggregateEntries = (entries, runDiagnosis, precomputedDiagnosis) => {
      const nSeeds = entries.length;
      const leaksList = [];
      const lprList = [];
      const killsList = [];
      const timeList = [];
      const enemyLeakTotal = new Map();
      const enemyLeakSeeds = new Map();
      const layerGainTotal = new Map();
      const unitLayerTotal = new Map(); // uid -> Map<bondId, total>
      const unitAgg = new Map();
      let errors = 0;

      const bountyCounts = bountySpecs.length ? {
        mode, allCollected: 0, items: bountySpecs.map(({ payout, ...b }) => ({ ...b, collected: 0 })),
      } : null;
      const failures = [];
      for (const [index, run] of entries) {
        errors += Array.isArray(run.errors) ? run.errors.length : (Number(run.errors) || 0);
        const pp = run.result?.perPlayer?.[playerId];
        const counted = (pp?.leaked || []).filter((l) => l && l.counted !== false);
        const missed = new Set();
        if (!pp) throw new Error(`推演缺少 ${playerId} 的结算结果`);
        if (bountyCounts) {
          bountySpecs.forEach((b, i) => {
            const lost = b.payout === 'perfect' ? counted.length > 0 : missedKill(b, pp, run.result.unspawned, spawns);
            if (!lost) bountyCounts.items[i].collected++;
            else if (mode === 'duck' || b.kind !== 'duck') missed.add(b.id);
          });
          if (!missed.size) bountyCounts.allCollected++;
        }
        if (missed.size || counted.length) failures.push({ index, missed, leaks: counted.length });
        leaksList.push(counted.length);
        lprList.push(Math.min(10, counted.reduce((s, l) => s + (l.lpr ?? 1), 0)));
        killsList.push(pp?.killed ?? 0);
        timeList.push(run.time ?? 0);

        const seenInSeed = new Set();
        for (const l of counted) {
          enemyLeakTotal.set(l.enemyKey, (enemyLeakTotal.get(l.enemyKey) || 0) + 1);
          seenInSeed.add(l.enemyKey);
        }
        for (const k of seenInSeed) enemyLeakSeeds.set(k, (enemyLeakSeeds.get(k) || 0) + 1);

        for (const [bId, delta] of Object.entries(pp?.layerGains || {})) {
          if (delta > 0) layerGainTotal.set(bId, (layerGainTotal.get(bId) || 0) + delta);
        }

        for (const [uidStr, byBond] of Object.entries(pp?.unitLayerGains || {})) {
          const uid = Number(uidStr);
          if (!Number.isFinite(uid) || !byBond || typeof byBond !== 'object') continue;
          let m = unitLayerTotal.get(uid);
          if (!m) { m = new Map(); unitLayerTotal.set(uid, m); }
          for (const [bId, delta] of Object.entries(byBond)) {
            if (delta > 0) m.set(bId, (m.get(bId) || 0) + delta);
          }
        }

        const endAliveByUid = new Map((pp?.unitsEnd || []).map((u) => [u.uid, u.alive]));
        for (const us of pp?.unitStats || []) {
          if (us.kind !== 'op') continue;
          const meta = unitMetaByUid.get(us.uid);
          // 未登场的预绑定候补也出现在 unitsEnd，alive=false 不足以证明阵亡。
          if (meta?.commandReserveFor != null && !endAliveByUid.get(us.uid) &&
              !us.dmg && !us.kills && !us.heal && !us.taken && !us.attacks) continue;
          const key = us.uid;
          let agg = unitAgg.get(key);
          if (!agg) {
            agg = {
              uid: us.uid,
              chessId: meta?.chessId || us.defId || '',
              charId: normalizeAvatarId(meta?.charId),
              name: meta?.name || us.name || us.defId,
              elite: meta?.elite ?? String(us.defId || '').endsWith('_b'),
              dmg: 0,
              kills: 0,
              heal: 0,
              taken: 0,
              endDead: 0,
            };
            unitAgg.set(key, agg);
          }
          agg.dmg += us.dmg || 0;
          agg.kills += us.kills || 0;
          agg.heal += us.heal || 0;
          agg.taken += us.taken || 0;
          if (endAliveByUid.get(us.uid) === false) agg.endDead += 1;
        }
      }

      const sorted = [...leaksList].sort((a, b) => a - b);
      const meanLeaks = leaksList.reduce((a, b) => a + b, 0) / nSeeds;
      const medianLeaks = sorted[Math.floor(sorted.length / 2)];
      const bountySummary = bountyCounts && {
        mode, allCollectProb: bountyCounts.allCollected / nSeeds,
        items: bountyCounts.items.map(({ collected, ...b }) => ({ ...b, collectProb: collected / nSeeds })),
      };
      let diagnosis = null;
      if (precomputedDiagnosis) {
        diagnosis = precomputedDiagnosis.value;
      } else if (runDiagnosis && failures.length) {
        failures.sort((a, b) => Number(!!b.missed.size) - Number(!!a.missed.size)
          || Math.abs(a.leaks - medianLeaks) - Math.abs(b.leaks - medianLeaks));
        const { index, missed } = failures[0];
        diagnosis = diagnose(specFor(index), ctx, playerId, missed);
      }
      const minLeaks = sorted[0];
      const maxLeaks = sorted[sorted.length - 1];
      const clearCount = leaksList.filter((x) => x === 0).length;
      const clearProb = clearCount / nSeeds;
      const leakProb = 1 - clearProb;
      const meanLpr = lprList.reduce((a, b) => a + b, 0) / nSeeds;
      const meanKills = killsList.reduce((a, b) => a + b, 0) / nSeeds;
      const meanTime = timeList.reduce((a, b) => a + b, 0) / nSeeds;

      const topLeaked = [...enemyLeakTotal.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([enemyId, tot]) => ({
          id: enemyId,
          name: ctx.raw.enemies?.[enemyId]?.name || enemyId,
          avgCount: Number((tot / nSeeds).toFixed(2)),
          leakRate: Number(((enemyLeakSeeds.get(enemyId) || 0) / nSeeds).toFixed(2)),
        }));

      const layerGains = [...layerGainTotal.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([bId, tot]) => ({
          id: bId,
          name: ctx.raw.bonds?.[bId]?.name || bId,
          avgLayers: Number((tot / nSeeds).toFixed(1)),
        }))
        .filter((x) => x.avgLayers >= 0.5);

      const allUnitLayerUids = new Set([...unstableCaps.keys(), ...unitLayerTotal.keys()]);
      const rawUnitLayers = [];
      const unitLayerStats = [];
      for (const uid of allUnitLayerUids) {
        const capInfo = unstableCaps.get(uid);
        const meta = unitMetaByUid.get(uid);
        const bondMap = unitLayerTotal.get(uid) || new Map();
        let total = 0;
        const bondsRaw = [];
        for (const [bId, val] of bondMap.entries()) {
          if (val > 0) {
            total += val;
            bondsRaw.push({ id: bId, name: ctx.raw.bonds?.[bId]?.name || bId, total: val });
          }
        }
        const cap = capInfo ? capInfo.cap : null;
        const warnText = capInfo?.warnText || undefined;
        const baseCap = capInfo?.baseCap;
        const capBonds = capInfo?.capBonds;
        const capBoosts = capInfo?.capBoosts;
        const capDetail = capInfo?.capDetail;
        if (!(cap > 0) && !(total > 0) && !warnText) continue;
        const name = capInfo?.name || meta?.name || `#${uid}`;
        const elite = capInfo?.elite ?? Boolean(meta?.elite);
        const trigger = capInfo?.trigger || '战中';
        const boostExtras = {
          ...(baseCap != null ? { baseCap } : {}),
          ...(capBonds?.length ? { capBonds } : {}),
          ...(capBoosts?.length ? { capBoosts } : {}),
          ...(capDetail ? { capDetail } : {}),
        };
        rawUnitLayers.push({ uid, name, elite, cap, trigger, ...(warnText ? { warnText } : {}), ...boostExtras, total, bonds: bondsRaw });
        const avgLayers = Number((total / nSeeds).toFixed(1));
        unitLayerStats.push({
          uid,
          name,
          elite,
          avgLayers,
          cap,
          trigger,
          ...(warnText ? { warnText } : {}),
          ...boostExtras,
          bonds: bondsRaw
            .sort((a, b) => b.total - a.total)
            .map((b) => ({ id: b.id, name: b.name, avgLayers: Number((b.total / nSeeds).toFixed(1)) })),
        });
      }
      unitLayerStats.sort((a, b) => {
        const ra = a.warnText ? -1 : (a.cap ? a.avgLayers / a.cap : 2);
        const rb = b.warnText ? -1 : (b.cap ? b.avgLayers / b.cap : 2);
        if (ra !== rb) return ra - rb;
        const da = (a.cap ?? 0) - a.avgLayers;
        const db = (b.cap ?? 0) - b.avgLayers;
        if (da !== db) return db - da;
        return b.avgLayers - a.avgLayers;
      });

      const totalDmg = [...unitAgg.values()].reduce((s, u) => s + u.dmg, 0);
      const unitStats = [...unitAgg.values()]
        .map((u) => ({
          uid: u.uid,
          chessId: u.chessId,
          charId: u.charId,
          name: u.name,
          elite: u.elite,
          avgDmg: Math.round(u.dmg / nSeeds),
          dmgShare: totalDmg > 0 ? Number((u.dmg / totalDmg).toFixed(3)) : 0,
          avgKills: Number((u.kills / nSeeds).toFixed(1)),
          avgHeal: Math.round(u.heal / nSeeds),
          avgTaken: Math.round(u.taken / nSeeds),
          endDeadRate: Number((u.endDead / nSeeds).toFixed(2)),
        }))
        .sort((a, b) => b.avgDmg - a.avgDmg || b.avgHeal - a.avgHeal);

      return {
        result: {
          round: snapshot.round,
          currentRound: snapshot.currentRound,
          isFutureWave: snapshot.isFutureWave,
          seat: snapshot.seat,
          isSelf: snapshot.isSelf,
          seeds: nSeeds,
          scheduledCount,
          bountySummary,
          diagnosis,
          meanLeaks: Number(meanLeaks.toFixed(2)),
          medianLeaks,
          minLeaks,
          maxLeaks,
          clearProb: Number(clearProb.toFixed(3)),
          leakProb: Number(leakProb.toFixed(3)),
          meanLpr: Number(meanLpr.toFixed(2)),
          meanKills: Number(meanKills.toFixed(1)),
          meanTime: Number(meanTime.toFixed(1)),
          topLeaked,
          layerGains,
          unitLayerStats,
          unitStats,
          assumptions,
          errors,
          elapsedMs: Math.round(performance.now() - t0),
          actualBattle: snapshot.actualBattle || null,
        },
        raw: {
          seeds: nSeeds,
          leaksList,
          bountyCounts,
          diagnosis,
          lprSum: lprList.reduce((a, b) => a + b, 0),
          killsSum: killsList.reduce((a, b) => a + b, 0),
          timeSum: timeList.reduce((a, b) => a + b, 0),
          errors,
          enemyLeaks: [...enemyLeakTotal.entries()].map(([enemyId, total]) => ({
            id: enemyId,
            name: ctx.raw.enemies?.[enemyId]?.name || enemyId,
            total,
            seenSeeds: enemyLeakSeeds.get(enemyId) || 0,
          })),
          layerGains: [...layerGainTotal.entries()].map(([bId, total]) => ({
            id: bId,
            name: ctx.raw.bonds?.[bId]?.name || bId,
            total,
          })),
          unitLayers: rawUnitLayers,
          units: [...unitAgg.values()],
        },
      };
    };

    const runs = new Array(seeds);
    const doneEntries = [];
    const earlyLeaks = [];
    const earlyFailures = [];
    const preDiagThreshold = USE_FAST_WORKER && seeds >= 24 ? Math.max(20, seeds - poolSize * 2) : 0;
    const midPartialTarget = wantPartial && seeds >= 100 ? Math.floor(seeds / 2) : 0;
    let preDiag = null;
    let doneCount = 0;
    let partialSent = false;
    let midPartialSent = false;
    const promises = [];

    const recordFinishedRun = (index, run) => {
      runs[index] = run;
      doneCount++;
      if (preDiagThreshold > 0 && !preDiag && !job.cancelled) {
        const ev = evaluateRunFailure(index, run, playerId, bountySpecs, mode, spawns);
        earlyLeaks.push(ev.leaks);
        if (ev.failed) earlyFailures.push(ev);
        if (doneCount >= preDiagThreshold && earlyFailures.length > 0) {
          const earlyMedian = medianOf(earlyLeaks);
          earlyFailures.sort((a, b) => Number(!!b.missed.size) - Number(!!a.missed.size)
            || Math.abs(a.leaks - earlyMedian) - Math.abs(b.leaks - earlyMedian));
          const cand = earlyFailures[0];
          const dHandle = job.pool.submit(
            'diagnose',
            { spec: specFor(cand.index), playerId, spVersion, missed: [...cand.missed] },
            { priority: 2 },
          );
          dHandle.promise.catch(() => {});
          job.handles.push(dHandle);
          preDiag = { cand, handle: dHandle };
        }
      }
      if (wantPartial && !job.cancelled) {
        doneEntries.push([index, run]);
      }
    };

    const maybeSendPartials = () => {
      if (!wantPartial || job.cancelled) return;
      if (partialTarget > 0 && !partialSent && doneEntries.length >= partialTarget) {
        partialSent = true;
        try {
          const snapPartial = aggregateEntries(doneEntries, false);
          send({ type: 'partial', id, result: snapPartial.result });
        } catch {
          /* 首屏推送异常不影响完整结果 */
        }
      } else if (midPartialTarget > 0 && !midPartialSent && doneEntries.length >= midPartialTarget && doneEntries.length < seeds) {
        midPartialSent = true;
        try {
          const snapMid = aggregateEntries(doneEntries, false);
          send({ type: 'partial', id, result: snapMid.result });
        } catch {
          /* 中段进度推送异常不影响完整结果 */
        }
      }
    };

    const seedOf = (index) => (seedOffset + index + 1) * 1009 + snapshot.round * 37 + snapshot.seat;
    if (USE_FAST_WORKER && seeds >= 40) {
      // Guided 递减分批：首屏 1 遍/批全核齐发提速首屏 → 中段 4 遍/批控 IPC → 尾段 2 遍/批 → 末段 1 遍/批齐步收口消长尾
      const batches = [];
      const firstSplit = partialTarget > 0 ? Math.min(seeds, partialTarget) : 0;
      for (let i = 0; i < firstSplit; i++) {
        batches.push({ items: [{ index: i, seed: seedOf(i) }], priority: 1 });
      }
      let cur = firstSplit;
      const tail1 = Math.min(seeds - cur, poolSize);
      const tail2 = Math.min(seeds - cur - tail1, poolSize * 2);
      const midEnd = seeds - tail1 - tail2;
      while (cur < midEnd) {
        const sz = Math.min(4, midEnd - cur);
        const items = [];
        for (let k = cur; k < cur + sz; k++) items.push({ index: k, seed: seedOf(k) });
        batches.push({ items, priority: 0 });
        cur += sz;
      }
      while (cur < seeds - tail1) {
        const sz = Math.min(2, seeds - tail1 - cur);
        const items = [];
        for (let k = cur; k < cur + sz; k++) items.push({ index: k, seed: seedOf(k) });
        batches.push({ items, priority: 0 });
        cur += sz;
      }
      while (cur < seeds) {
        batches.push({ items: [{ index: cur, seed: seedOf(cur) }], priority: 0 });
        cur += 1;
      }
      for (const batch of batches) {
        const handle = job.pool.submit(
          'battleBatch',
          { baseSpec: spec, items: batch.items, players: [playerId] },
          batch.priority ? { priority: batch.priority } : undefined,
        );
        job.handles.push(handle);
        promises.push(handle.promise.then((pairList) => {
          for (const [index, run] of pairList) recordFinishedRun(index, run);
          maybeSendPartials();
          return pairList;
        }));
      }
    } else {
      for (let index = 0; index < seeds; index++) {
        const seedSpec = specFor(index);
        const handle = job.pool.submit('battle', { spec: seedSpec, players: [playerId] });
        job.handles.push(handle);
        promises.push(handle.promise.then((run) => {
          recordFinishedRun(index, run);
          maybeSendPartials();
          return run;
        }));
      }
    }
    await Promise.all(promises);
    if (job.cancelled) return;
    activateVersion(ctx, mods);

    let precomputedDiagnosis = null;
    if (USE_FAST_WORKER) {
      const finalLeaks = [];
      const finalFailures = [];
      for (let index = 0; index < seeds; index++) {
        const ev = evaluateRunFailure(index, runs[index], playerId, bountySpecs, mode, spawns);
        finalLeaks.push(ev.leaks);
        if (ev.failed) finalFailures.push(ev);
      }
      if (!finalFailures.length) {
        if (preDiag) {
          try { preDiag.handle.cancel(); } catch { /* ignore */ }
        }
        precomputedDiagnosis = { value: null };
      } else {
        const finalMedian = medianOf(finalLeaks);
        finalFailures.sort((a, b) => Number(!!b.missed.size) - Number(!!a.missed.size)
          || Math.abs(a.leaks - finalMedian) - Math.abs(b.leaks - finalMedian));
        const best = finalFailures[0];
        const preMatch = preDiag && finalFailures.find((f) => f.index === preDiag.cand.index);
        const canReuse = Boolean(
          preDiag
          && preMatch
          && Boolean(preDiag.cand.missed.size) === Boolean(best.missed.size)
          && sameMissedSet(preDiag.cand.missed, preMatch.missed)
          && Math.abs(preDiag.cand.leaks - finalMedian) === Math.abs(best.leaks - finalMedian),
        );
        if (canReuse) {
          try {
            const val = await preDiag.handle.promise;
            if (job.cancelled) return;
            precomputedDiagnosis = { value: val };
          } catch {
            if (job.cancelled) return;
            precomputedDiagnosis = { value: null };
          }
        } else {
          if (preDiag) {
            try { preDiag.handle.cancel(); } catch { /* ignore */ }
          }
          const dHandle = job.pool.submit(
            'diagnose',
            { spec: specFor(best.index), playerId, spVersion, missed: [...best.missed] },
            { priority: 2 },
          );
          dHandle.promise.catch(() => {});
          job.handles.push(dHandle);
          try {
            const val = await dHandle.promise;
            if (job.cancelled) return;
            precomputedDiagnosis = { value: val };
          } catch {
            if (job.cancelled) return;
            precomputedDiagnosis = { value: null };
          }
        }
      }
    }

    const finalPayload = aggregateEntries(runs.map((run, index) => [index, run]), true, precomputedDiagnosis);
    send({
      type: 'result',
      id,
      result: finalPayload.result,
      raw: finalPayload.raw,
    });
  } catch (err) {
    for (const h of job.handles) {
      try { h.cancel(); } catch { /* ignore */ }
    }
    if (!job.cancelled) {
      send({ type: 'error', id, error: err?.message || String(err) });
    }
  } finally {
    activeJobs.delete(id);
    releaseVersionContext(ctx);
  }
}

function handleCancel(id) {
  const job = activeJobs.get(id);
  if (!job) return;
  job.cancelled = true;
  for (const h of job.handles) {
    try { h.cancel(); } catch { /* ignore */ }
  }
  activeJobs.delete(id);
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const id of [...activeJobs.keys()]) handleCancel(id);
  if (activeVersionCtx) {
    closeContextPool(activeVersionCtx, false);
    activeVersionCtx = null;
  }
  for (const ctx of retiringCtxs) {
    closeContextPool(ctx, false);
  }
  retiringCtxs.clear();
  await Promise.allSettled([...closingPools]);
  process.exit(0);
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.cmd === 'run') {
      handleRun(msg).catch((err) => send({ type: 'error', id: msg.id, error: err?.message || String(err) }));
    } else if (msg.cmd === 'warmup') {
      handleWarmup(msg);
    } else if (msg.cmd === 'prepareBoss') {
      handlePrepareBoss(msg);
    } else if (msg.cmd === 'cancel') {
      handleCancel(msg.id);
    } else if (msg.cmd === 'stats') {
      send({
        type: 'stats',
        id: msg.id,
        activeVersion: activeVersionCtx?.spVersion ?? null,
        retiringPools: retiringCtxs.size,
        pool: activeVersionCtx?.pool ? activeVersionCtx.pool.stats() : null,
      });
    } else if (msg.cmd === 'shutdown') {
      shutdown();
    }
  });
  rl.on('close', () => { shutdown(); });

  send({ type: 'ready', spRoot, poolSize });
}
