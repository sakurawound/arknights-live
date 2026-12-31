/**
 * 常规战漏怪根因诊断（供 sim-worker-host 同步兜底与 sim-fast-worker 异步并行复用）。
 *
 * 优化：倒置「低伤基线」与「主诊断战斗」顺序，先跑挂事件监听的主诊断战斗；
 * 仅当未命中超时分支且确实存在有效干员阵亡（validDeaths.length > 0）时，才补跑 runLowDamageBaseline，
 * 对空不足、无人阻挡、满阻挡挤过、吃控失阻与超时等无阵亡场景直省一整场战斗（数学 100% 等价）。
 */
import { activateVersion } from './sim-boss.mjs';

const QUIET_LOGGER = { info() {}, warn() {}, error() {}, debug() {} };
const CONTROL_LABELS = Object.freeze({ stun: '晕眩', freeze: '冻结', sleep: '沉睡' });

/**
 * 低伤基线模拟：把敌方伤害压低并阻断敌方致死，消除早死带来的幸存者偏差，
 * 识别真正的「重要输出（coreDps）」，同时统计全员存活时的基线漏怪情况。
 */
function runLowDamageBaseline(seedSpec, ctx, mods, playerId) {
  const base = mods.createBattleFromSpec(seedSpec, ctx.ds, { recordEvents: false, logger: QUIET_LOGGER });
  const own = (u) => u?.kind === 'op' && u.ownerId === playerId;
  const leakedByKey = new Map();
  let totalLeaks = 0;
  base.on('hpDamage', (hctx) => {
    if (own(hctx.target) && hctx.source?.side !== 'ally') {
      hctx.amount = Math.min(hctx.amount, 1);
    }
  });
  base.on('fatal', (fctx) => {
    if (own(fctx.unit) && fctx.source?.side !== 'ally') {
      fctx.prevented = true;
      fctx.unit.hp = Math.max(1, Math.round(fctx.unit.s.maxHp * 0.5));
    }
  });
  base.on('enemyLeak', ({ enemy: e }) => {
    if (!e.counted) return;
    totalLeaks++;
    const k = e.defId || e.name;
    leakedByKey.set(k, (leakedByKey.get(k) || 0) + 1);
  });
  base.runToEnd();

  const dmgByUid = new Map();
  for (const u of base.allyUnits || []) {
    if (u.ownerId !== playerId) continue;
    const owner = u.kind === 'op' ? u : (u.ownerUnit?.kind === 'op' ? u.ownerUnit : null);
    if (!owner || owner.uid == null) continue;
    const d = u.stats?.dmg || 0;
    if (d > 0) dmgByUid.set(owner.uid, (dmgByUid.get(owner.uid) || 0) + d);
  }
  const totalDmg = [...dmgByUid.values()].reduce((a, b) => a + b, 0);
  const ranked = [...dmgByUid.entries()].sort((a, b) => b[1] - a[1]);
  const coreDpsUids = new Set();
  for (let i = 0; i < ranked.length; i++) {
    const [uid, dmg] = ranked[i];
    const share = totalDmg > 0 ? dmg / totalDmg : 0;
    if (share >= 0.18 || (i < 2 && share >= 0.12)) coreDpsUids.add(uid);
  }
  return { coreDpsUids, totalLeaks, leakedByKey };
}

function minTileDist(r, c, tiles) {
  let best = Infinity;
  for (const [tr, tc] of tiles) {
    const d = Math.abs(r - tr) + Math.abs(c - tc);
    if (d < best) best = d;
  }
  return best;
}

/**
 * 基于本波真实地面怪流场路径与开局主力近战初始站位，判定当前按「单路」还是「双路」归因：
 * - 单路波次 → 单路；
 * - 单路图（共享近战格 ≥ 4）→ 默认单路（除非主力全分守独立两路且交汇口无人）；
 * - 双路图（共享近战格 ≤ 1）→ 默认双路（除非主力全压在唯一蓝门前交汇格）；
 * - 可选单双路图（共享近战格 2–3）→ 看主力近战初始摆位（分守独立两路 → 双路；缩交汇口 → 单路）。
 */
function analyzeLaneLayout(grid, groundRoutes, initialOps, expendableIds) {
  const routes = [...groundRoutes.values()];
  if (routes.length < 2) {
    return { isDualLane: false, laneOfTile: () => null, laneOfSpawn: () => null };
  }
  const spawnRows = routes.map((rt) => rt.sr);
  const maxSr = Math.max(...spawnRows);
  const minSr = Math.min(...spawnRows);
  if (maxSr - minSr < 2) {
    return { isDualLane: false, laneOfTile: () => null, laneOfSpawn: () => null };
  }
  const midSr = (maxSr + minSr) / 2;
  const hiRoutes = routes.filter((rt) => rt.sr >= midSr);
  const loRoutes = routes.filter((rt) => rt.sr < midSr);
  const hiMap = new Map();
  const loMap = new Map();
  const goalKeys = new Set();
  for (const rt of hiRoutes) {
    goalKeys.add(`${rt.er},${rt.ec}`);
    for (const [r, c] of rt.pts) hiMap.set(`${r},${c}`, [r, c]);
  }
  for (const rt of loRoutes) {
    goalKeys.add(`${rt.er},${rt.ec}`);
    for (const [r, c] of rt.pts) loMap.set(`${r},${c}`, [r, c]);
  }

  const sharedMelee = [];
  const hiOnlyMelee = [];
  const loOnlyMelee = [];
  const sharedKeys = new Set();
  const hiOnlyKeys = new Set();
  const loOnlyKeys = new Set();
  for (const [k, pt] of hiMap) {
    if (goalKeys.has(k) || !grid.canStand(pt[0], pt[1], { ranged: false })) continue;
    if (loMap.has(k)) { sharedMelee.push(pt); sharedKeys.add(k); }
    else { hiOnlyMelee.push(pt); hiOnlyKeys.add(k); }
  }
  for (const [k, pt] of loMap) {
    if (goalKeys.has(k) || sharedKeys.has(k) || !grid.canStand(pt[0], pt[1], { ranged: false })) continue;
    loOnlyMelee.push(pt);
    loOnlyKeys.add(k);
  }

  const allMeleeOps = [...initialOps.values()].filter((op) => op.blockCnt > 0 && !op.isRanged);
  const nonExpMelee = allMeleeOps.filter((op) => !expendableIds.has(op.id));
  const mainBlockers = nonExpMelee.length ? nonExpMelee : allMeleeOps;

  let nShared = 0, nHi = 0, nLo = 0;
  for (const op of mainBlockers) {
    const k = `${op.homeR},${op.homeC}`;
    if (sharedKeys.has(k)) { nShared++; continue; }
    if (hiOnlyKeys.has(k)) { nHi++; continue; }
    if (loOnlyKeys.has(k)) { nLo++; continue; }
    const dS = minTileDist(op.homeR, op.homeC, sharedMelee);
    const dH = minTileDist(op.homeR, op.homeC, hiOnlyMelee);
    const dL = minTileDist(op.homeR, op.homeC, loOnlyMelee);
    const best = Math.min(dS, dH, dL);
    if (best > 1) continue;
    if (dH < dL && dH <= dS) nHi++;
    else if (dL < dH && dL <= dS) nLo++;
    else if (dS === best) nShared++;
  }

  let isDualLane;
  if (sharedMelee.length <= 1) {
    isDualLane = !(nShared > 0 && nHi === 0 && nLo === 0);
  } else if (sharedMelee.length >= 4) {
    isDualLane = nHi > 0 && nLo > 0 && nShared === 0;
  } else {
    isDualLane = (nHi > 0 && nLo > 0) || (nShared === 0 && (nHi > 0 || nLo > 0));
  }

  const laneOfSpawn = (sr) => (!isDualLane ? null : sr >= midSr ? '上路' : '下路');
  const laneOfTile = (r, c) => {
    if (!isDualLane) return null;
    const k = `${r},${c}`;
    if (sharedKeys.has(k)) return null;
    if (hiOnlyKeys.has(k)) return '上路';
    if (loOnlyKeys.has(k)) return '下路';
    const dS = minTileDist(r, c, sharedMelee);
    const dH = minTileDist(r, c, hiOnlyMelee);
    const dL = minTileDist(r, c, loOnlyMelee);
    if (dS === 0 || (dH === dL && dH <= 2)) return null;
    if (dH < dL) return '上路';
    if (dL < dH) return '下路';
    return r >= midSr ? '上路' : '下路';
  };
  return { isDualLane, laneOfTile, laneOfSpawn };
}

/**
 * 仅复跑一枚代表性失败种子（并按需补跑 1 遍低伤基线定位核心输出）。
 * 终版 6+1 根因：超时 / 后排先倒 / 前排被秒杀 / 奶量不足 / 被控制 / 漏怪（合并输出与阻挡不足） + 飞行怪独立判定。
 */
export function runDiagnose(seedSpec, ctx, mods, playerId, missed = new Set()) {
  activateVersion(ctx, mods);

  const battle = mods.createBattleFromSpec(seedSpec, ctx.ds, { recordEvents: false, logger: QUIET_LOGGER });
  const own = (u) => u?.kind === 'op' && u.ownerId === playerId;
  const initialOps = new Map();
  const stats = new Map();
  const blocked = new Map(); // enemyId -> blocker info
  const controls = new Map(); // unit -> { until, status }
  const passedStunned = new Map(); // enemyId -> { time, name, status }
  const squeezedPast = new Map(); // enemyId -> { time, name }
  const groundRoutes = new Map(); // routeKey -> { sr, sc, er, ec, pts }
  const enemySpawnInfo = new Map(); // enemyId -> { sr, sc, fly }
  const raidedIds = new Set();
  const raidEvents = [];
  const deaths = [];
  const leaks = [];

  function snapshotInitialOps() {
    if (initialOps.size) return;
    for (const u of battle.allyUnits || []) {
      if (!own(u) || u.deferDeploy) continue;
      initialOps.set(u.id, {
        id: u.id,
        uid: u.uid,
        name: u.name,
        homeR: Number.isInteger(u.homeR) ? u.homeR : u.tileR,
        homeC: Number.isInteger(u.homeC) ? u.homeC : u.tileC,
        blockCnt: u.base?.blockCnt || 0,
        respawnTime: u.base?.respawnTime || 0,
        isRanged: u.def?.position === 'RANGED',
        isHealerBase: u.def?.profession === 'MEDIC' || u.profile?.dmgType === 'heal',
      });
    }
  }

  function stat(u) {
    let s = stats.get(u.id);
    if (!s) {
      s = {
        firstHitAt: Infinity,
        lastHealthyAt: battle.time,
        taken: 0,
        healed: 0,
        maxHp: u.s?.maxHp || u.hp || 1,
        hits: [],
        heals: [],
        skills: 0,
        burstAt: -Infinity,
        healer: u.def?.profession === 'MEDIC' || u.profile?.dmgType === 'heal',
        healedTargets: new Set(),
        healedBy: new Set(),
        blockedCount: 0,
        lastDamager: null,
      };
      stats.set(u.id, s);
    }
    if (u.s?.maxHp > s.maxHp) s.maxHp = u.s.maxHp;
    return s;
  }

  battle.on('battleStart', snapshotInitialOps);
  battle.on('enemySpawn', ({ enemy: e }) => {
    snapshotInitialOps();
    const sr = Math.round(e.spawnY);
    const sc = Math.round(e.spawnX);
    const fly = Boolean(e.motion === 'FLY' || e.isFlying);
    enemySpawnInfo.set(e.id, { sr, sc, fly });
    if (!fly) {
      const goal = e.route?.legs?.at(-1);
      const er = goal?.r ?? sr;
      const ec = goal?.c ?? sc;
      const rk = `${sr},${sc}->${er},${ec}`;
      if (!groundRoutes.has(rk)) {
        const pts = battle.grid.findPath(sr, sc, er, ec) || [[sr, sc], [er, ec]];
        groundRoutes.set(rk, { sr, sc, er, ec, pts });
      }
    }
  });
  battle.on('skillStart', ({ unit: u }) => {
    if (own(u)) stat(u).skills++;
  });
  battle.on('elementBurst', ({ target }) => {
    if (own(target)) stat(target).burstAt = battle.time;
  });
  battle.on('heal', ({ source, target }) => {
    if (own(source) && own(target) && source !== target) {
      const s = stat(source);
      s.healer = true;
      s.healedTargets.add(target.id);
    }
  });
  battle.on('hpChanged', ({ source, credit, target, delta }) => {
    if (!own(target)) return;
    const s = stat(target);
    const maxHp = Math.max(1, target.s?.maxHp || s.maxHp);
    if (delta < 0) {
      const dmg = -delta;
      const beforeHp = target.hp + dmg;
      if (beforeHp >= maxHp * 0.85) s.lastHealthyAt = battle.time;
      const src = source?.side === 'enemy' ? source : credit?.side === 'enemy' ? credit : null;
      if (src) {
        if (s.firstHitAt === Infinity) s.firstHitAt = battle.time;
        s.lastDamager = {
          name: src.name,
          rangeRadius: src.base?.rangeRadius || src.def?.rangeRadius || 0,
          x: src.x,
          y: src.y,
        };
      } else if (s.firstHitAt === Infinity && source?.side !== 'ally') {
        s.firstHitAt = battle.time;
      }
      s.taken += dmg;
      s.hits.push({ t: battle.time, d: dmg });
      return;
    }
    if (delta > 0) {
      s.healed += delta;
      s.heals.push({ t: battle.time, d: delta });
      if (target.hp >= maxHp * 0.85) s.lastHealthyAt = battle.time;
      if (own(source)) {
        s.healedBy.add(source.id);
        if (source !== target) {
          const hs = stat(source);
          hs.healer = true;
          hs.healedTargets.add(target.id);
        }
      }
    }
  });
  battle.on('blocked', ({ enemy, blocker }) => {
    if (own(blocker)) stat(blocker).blockedCount++;
    blocked.set(enemy.id, { id: blocker.id, name: blocker.name, isOp: own(blocker) });
    passedStunned.delete(enemy.id);
    squeezedPast.delete(enemy.id);
  });
  battle.on('statusApplied', ({ target, status, duration }) => {
    if (own(target) && target.base?.blockCnt > 0 && ['stun', 'freeze', 'sleep'].includes(status)) {
      const prev = controls.get(target);
      const until = Math.max(prev?.until || 0, battle.time + (Number.isFinite(duration) ? duration : 30));
      controls.set(target, { until, status });
    }
  });
  let tickSeq = 0;
  battle.on('tick', () => {
    tickSeq++;
    // 1) 被控失阻检测
    if (controls.size) {
      for (const [u, info] of controls) {
        if (!u.alive || battle.time > info.until) { controls.delete(u); continue; }
        if (!u.s.flags.stun) continue;
        for (const e of battle.enemies) {
          if (e.alive && !e.blockedBy && !e.isFlying && Math.hypot(e.x - u.x, e.y - u.y) <= 0.75) {
            passedStunned.set(e.id, { time: battle.time, name: u.name, status: info.status });
          }
        }
      }
    }
    // 2) 满阻挡挤过检测（每 3 tick 采样一次，约 0.1s 精度，显著降低开销）
    if (tickSeq % 3 !== 0) return;
    let hasUnblockedGround = false;
    for (const e of battle.enemies) {
      if (e.alive && !e.blockedBy && !e.isFlying && !squeezedPast.has(e.id)) { hasUnblockedGround = true; break; }
    }
    if (!hasUnblockedGround) return;
    const fullBlockers = [];
    for (const u of battle.allyUnits) {
      if (!own(u) || !u.alive || !u.deployed || !u.ground || u.s.flags.stun || u.s.flags.noBlock || u.s.flags.liftoff) continue;
      const cap = u.s.blockCnt || 0;
      if (cap <= 0 || !u.blocking?.length) continue;
      let used = 0;
      for (let i = 0; i < u.blocking.length; i++) used += u.blocking[i].blockWeight ?? 1;
      if (used >= cap) fullBlockers.push({ u, used, cap });
    }
    if (fullBlockers.length) {
      for (const e of battle.enemies) {
        if (!e.alive || e.blockedBy || e.isFlying || squeezedPast.has(e.id)) continue;
        const w = e.blockWeight ?? 1;
        for (const { u, used, cap } of fullBlockers) {
          if (used + w > cap && Math.hypot(e.x - u.x, e.y - u.y) <= 0.75) {
            squeezedPast.set(e.id, { time: battle.time, name: u.name });
            break;
          }
        }
      }
    }
  });
  battle.on('death', ({ unit: u, killer, reason, dying }) => {
    if (!own(u)) return;
    if (reason === 'raid') {
      raidedIds.add(u.id);
      raidEvents.push({
        time: battle.time,
        id: u.id,
        name: u.name,
        homeR: Number.isInteger(u.homeR) ? u.homeR : u.tileR,
        homeC: Number.isInteger(u.homeC) ? u.homeC : u.tileC,
      });
      stats.delete(u.id);
      controls.delete(u);
      return;
    }
    const s = stat(u);
    const isRealDeath = (reason === 'killed' || dying)
      && killer?.side !== 'ally'
      && battle.time >= 0.2;
    if (isRealDeath) {
      const whileRaided = raidedIds.has(u.id) && (u.tileR !== u.homeR || u.tileC !== u.homeC);
      const burst3s = s.hits.filter((h) => battle.time - h.t <= 3.0).reduce((a, h) => a + h.d, 0);
      const heal3s = s.heals.filter((h) => battle.time - h.t <= 3.0).reduce((a, h) => a + h.d, 0);
      const survSec = s.firstHitAt < Infinity ? Math.max(0, battle.time - s.firstHitAt) : 0;
      const dropSec = Math.max(0, battle.time - Math.max(s.lastHealthyAt, s.firstHitAt < Infinity ? s.firstHitAt : battle.time));
      const k = killer?.side === 'enemy' ? killer : s.lastDamager;
      const killerRange = k ? (k.base?.rangeRadius || k.def?.rangeRadius || k.rangeRadius || 0) : 0;
      const killerDist = k && k.x != null && k.y != null ? Math.hypot(k.x - u.x, k.y - u.y) : 0;
      const rec = {
        id: u.id,
        uid: u.uid,
        name: u.name,
        time: battle.time,
        homeR: Number.isInteger(u.homeR) ? u.homeR : u.tileR,
        homeC: Number.isInteger(u.homeC) ? u.homeC : u.tileC,
        row: u.tileR,
        col: u.tileC,
        blockCnt: u.base?.blockCnt || 0,
        respawnTime: u.base?.respawnTime || 0,
        isRanged: u.def?.position === 'RANGED',
        healer: Boolean(s.healer || u.def?.profession === 'MEDIC' || u.profile?.dmgType === 'heal'),
        healedTargets: new Set(s.healedTargets),
        coreDps: false, // 仅在确实存在有效阵亡时补跑低伤基线后回填
        blockedCount: s.blockedCount,
        taken: s.taken,
        healed: s.healed,
        maxHp: Math.max(1, s.maxHp),
        burst3s,
        heal3s,
        survSec,
        dropSec,
        skills: s.skills,
        elemBurst: (battle.time - s.burstAt) <= 2.5,
        killer: k?.name || '',
        killerRanged: Boolean(k && (killerRange > 0 || killerDist > 1.3)),
        whileRaided,
        instantRevived: false,
      };
      deaths.push(rec);
      battle.after(0, () => { if (u.alive) rec.instantRevived = true; });
    }
    raidedIds.delete(u.id);
    stats.delete(u.id);
    controls.delete(u);
  });
  battle.on('enemyLeak', ({ enemy: e }) => {
    const sp = enemySpawnInfo.get(e.id);
    const sr = sp ? sp.sr : Math.round(e.spawnY);
    if (e.counted || missed.has(e.mods?.bountyId)) {
      leaks.push({
        time: battle.time,
        id: e.id,
        enemyKey: e.defId || e.name,
        name: e.name,
        sr,
        bounty: e.mods?.bountyId,
        fly: Boolean(e.motion === 'FLY' || e.isFlying),
        stealth: Boolean(e.s.flags.stealth && !e.s.flags.stealthOff),
      });
    }
  });
  battle.runToEnd();
  snapshotInitialOps();

  // 判定快活炮灰集合（低再部署近战如砾 16s，非治疗，且队伍存在其他常规阻挡前排）
  const fastRedeployOps = [...initialOps.values()].filter((op) =>
    op.respawnTime > 0 && op.respawnTime <= 25 && !op.isRanged && !op.isHealerBase);
  const hasOtherRegularBlocker = [...initialOps.values()].some((op) =>
    op.blockCnt > 0 && !op.isRanged && !(op.respawnTime > 0 && op.respawnTime <= 25));
  const expendableIds = new Set(hasOtherRegularBlocker ? fastRedeployOps.map((op) => op.id) : []);

  const { isDualLane, laneOfTile, laneOfSpawn } = analyzeLaneLayout(battle.grid, groundRoutes, initialOps, expendableIds);
  for (const d of deaths) d.lane = laneOfTile(d.homeR, d.homeC);
  for (const ev of raidEvents) ev.lane = laneOfTile(ev.homeR, ev.homeC);

  const seconds = (t) => `${Math.round(t)}s`;
  const priority = leaks.filter((l) => missed.has(l.bounty));
  const focus = priority.length ? priority : leaks;
  const left = battle.enemies.filter((e) => e.alive && !e.isBoss && !e.mem?.noLeak);

  // 1) 超时：直接跳过低伤基线战斗
  if (!focus.length || (!priority.length && battle.reason === 'timeout' && left.length >= leaks.length)) {
    const summary = left.length ? `超时（剩 ${left.length} 只）` : '超时';
    const detail = left.length
      ? `${seconds(battle.time)} 仍剩 ${left.length} 只敌人（如 ${left[0].name}）`
      : `${seconds(battle.time)} 战斗超时结束`;
    return { kind: 'timeout', lane: null, summary, details: [detail] };
  }

  // 按（路名 + 空/地 + 敌人名）分组，取漏怪数最多的组（平手取最早漏怪）
  const groups = new Map();
  for (const l of focus) {
    l.lane = l.fly ? null : laneOfSpawn(l.sr);
    const key = `${l.lane || ''}:${l.fly ? 'fly' : 'ground'}:${l.name}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(l);
  }
  const group = [...groups.values()].sort((a, b) => b.length - a.length || a[0].time - b[0].time)[0];
  const l = group[0];
  const lane = l.fly ? null : l.lane;
  const lanePrefix = lane || '';
  const leakTag = `漏${l.fly ? '飞行怪' : ''}${l.name}${group.length > 1 ? `×${group.length}` : ''}`;
  const leakLine = `${seconds(l.time)} ${priority.length ? '悬赏目标' : ''}${l.fly ? '飞行怪' : ''}${lanePrefix}${l.name}漏过${group.length > 1 ? `（共 ${group.length} 只）` : ''}`;
  const result = (kind, title, details = [], suffix = leakTag) => ({
    kind,
    lane,
    summary: `${lanePrefix}${title}${suffix ? `（${suffix}）` : ''}`,
    details: [...details, leakLine].slice(-3),
  });

  // 有效阵亡池：排除原地秒复活、突袭前飞在外阵亡、快活炮灰送死
  const validDeaths = deaths.filter((d) =>
    !d.instantRevived && !d.whileRaided && !expendableIds.has(d.id) && d.time <= l.time);

  // 仅在确实存在有效干员阵亡时补跑低伤基线，零阵亡场景直接省掉一整场战斗
  let baseline = null;
  if (validDeaths.length > 0) {
    baseline = runLowDamageBaseline(seedSpec, ctx, mods, playerId);
    for (const d of validDeaths) {
      d.coreDps = baseline.coreDpsUids.has(d.uid);
    }
  }

  // 判断角色：关键前排（含奶盾如塞雷娅/黍/瑕光及正在挡怪的近战） vs 后排核心（高台治疗/高台或后置核心输出）
  const blockerInfo = blocked.get(l.id);
  const isFrontTankDeath = (d) =>
    !d.isRanged && (d.blockCnt >= 2 || d.blockedCount > 0 || blockerInfo?.id === d.id);
  const isBacklineCoreDeath = (d) =>
    !isFrontTankDeath(d) && (d.healer || d.coreDps);
  const inCausalWindow = (d) =>
    l.time - d.time <= 35
    || (d.respawnTime > 0 && d.time + d.respawnTime > l.time)
    || d.id === blockerInfo?.id;
  const laneMatchesFront = (d) =>
    l.fly || !isDualLane || !lane || d.lane == null || d.lane === lane || d.id === blockerInfo?.id;
  const laneMatchesBackline = (d) => {
    if (l.fly || !isDualLane || !lane || d.lane == null || d.lane === lane) return true;
    // 明确站在另一路的后排干员，仅在实际治疗过本路单位时才计入本路因果，避免将上路干员错标成下路
    if (d.healer) {
      for (const tid of d.healedTargets) {
        const op = initialOps.get(tid);
        if (op && (laneOfTile(op.homeR, op.homeC) === lane || laneOfTile(op.homeR, op.homeC) == null)) return true;
      }
    }
    return false;
  };

  const causalFrontDeaths = validDeaths.filter((d) => isFrontTankDeath(d) && inCausalWindow(d) && laneMatchesFront(d));
  const causalBackDeaths = validDeaths.filter((d) => isBacklineCoreDeath(d) && inCausalWindow(d) && laneMatchesBackline(d));

  // 低伤不死基线若已经漏掉同等数量的同类目标，且漏怪未曾被倒地前排阻挡，说明阵亡非主因
  const directBlockerDied = Boolean(blockerInfo && causalFrontDeaths.some((d) => d.id === blockerInfo.id));
  const baseSameLeaked = baseline ? (baseline.leakedByKey.get(l.enemyKey) || 0) : 0;
  const baselineAlreadyLeaked = Boolean(
    baseline && !directBlockerDied && baseline.totalLeaks >= leaks.length && baseSameLeaked >= group.length,
  );

  // 2–4) 崩盘类（地面与飞行敌人共用，按因果先后判定）
  if (!baselineAlreadyLeaked && (causalBackDeaths.length || causalFrontDeaths.length)) {
    const firstFront = causalFrontDeaths[0] || null;
    const firstBack = causalBackDeaths[0] || null;

    // 2) 后排先倒（治疗或重要输出先于关键前排倒地）
    if (firstBack && (!firstFront || firstBack.time < firstFront.time)) {
      const role = firstBack.healer ? '治疗' : '核心输出';
      const srcTag = firstBack.killer
        ? `${firstBack.killerRanged ? '远程' : '近战'}「${firstBack.killer}」`
        : (firstBack.killerRanged ? '远程伤害' : '敌方');
      const d1 = `${seconds(firstBack.time)} ${firstBack.name}（${role}）被${srcTag}击倒`;
      const details = [d1];
      const followTank = causalFrontDeaths.find((d) => d.time >= firstBack.time);
      if (followTank) details.push(`${seconds(followTank.time)} 前排 ${followTank.name} 随后倒地`);
      const suffix = firstBack.killer
        ? `${firstBack.name}被${firstBack.killer}击倒`
        : `${firstBack.name} ${seconds(firstBack.time)} 倒`;
      const backLane = l.fly ? null : (firstBack.lane ?? lane);
      const backPrefix = backLane || '';
      return {
        kind: 'backline',
        lane: backLane,
        summary: `${backPrefix}后排先倒（${l.fly ? `${suffix}·${leakTag}` : suffix}）`,
        details: [...details, leakLine].slice(-3),
      };
    }

    // 3–4) 关键前排倒地：前排被秒杀 vs 奶量不足
    const tank = causalFrontDeaths.findLast((d) => d.id === blockerInfo?.id) || firstFront;
    if (tank) {
      const burstRatio = tank.burst3s / tank.maxHp;
      const netBurstRatio = Math.max(0, tank.burst3s - tank.heal3s) / tank.maxHp;
      const dpsRatio = tank.taken / Math.max(1, tank.survSec) / tank.maxHp;
      const isQuickContactMelt = tank.survSec <= 5.0;
      const isOpeningNoSkill = tank.survSec <= 8.5 && tank.skills === 0 && tank.dropSec <= 8.5 && dpsRatio >= 0.18;
      const isMidSuddenSpike = tank.dropSec <= 3.0 && netBurstRatio >= 0.85 && burstRatio >= 1.15;
      const isInstantBurst = isQuickContactMelt || isOpeningNoSkill || isMidSuddenSpike || tank.elemBurst;

      const killerPart = tank.killer ? `（${tank.killer}）` : '';
      const healStat = `承伤 ${Math.round(tank.taken)} / 有效治疗 ${Math.round(tank.healed)}`;
      const suffix = `${tank.name} ${seconds(tank.time)} 倒`;
      if (isInstantBurst) {
        let d1;
        if (tank.elemBurst) {
          d1 = `${seconds(tank.time)} ${tank.name} 元素爆发后倒地${killerPart}`;
        } else if (isQuickContactMelt || isOpeningNoSkill) {
          const tag = tank.skills === 0 ? '·未开技能' : '';
          d1 = `${seconds(tank.time)} ${tank.name} 接敌 ${tank.survSec.toFixed(1)}s 即被击倒${killerPart}${tag}`;
        } else {
          d1 = `${seconds(tank.time)} ${tank.name} ${Math.max(0.5, tank.dropSec).toFixed(1)}s 内被高爆发秒杀${killerPart}`;
        }
        return result('burst', '前排被秒杀', [d1, healStat], l.fly ? `${suffix}·${leakTag}` : suffix);
      }
      const noHealNote = tank.healed <= tank.taken * 0.03 ? '（几乎未吃到治疗）' : '';
      const d1 = `${seconds(tank.time)} ${tank.name} 扛伤 ${Math.round(tank.survSec)}s 后倒地${killerPart}`;
      return result('healing', '奶量不足', [d1, `${healStat}${noHealNote}`], l.fly ? `${suffix}·${leakTag}` : suffix);
    }
  }

  // 飞行怪未崩盘 → 对空不足
  if (l.fly) {
    return {
      kind: 'air',
      lane: null,
      summary: `对空不足（${leakTag}）`,
      details: [leakLine],
    };
  }

  // 5) 被控制（阵容完整、奶妈存活，但阻挡干员吃控失阻）
  const cc = passedStunned.get(l.id);
  if (cc) {
    const stName = CONTROL_LABELS[cc.status] || '控制';
    return result('control', '被控制', [`${seconds(cc.time)} ${cc.name} 被${stName}解除阻挡`], `${cc.name}被${stName}`);
  }

  // 6) 漏怪（合并输出/阻挡不足与缺阻挡为单一根因大类，明细写明具体过程）
  const sq = squeezedPast.get(l.id);
  if (sq) {
    return result('leak', '漏怪', [`${seconds(sq.time)} ${sq.name} 满阻挡，${l.name} 被挤过（输出/阻挡不足）`]);
  }
  if (l.stealth && !blockerInfo) {
    return result('leak', '漏怪', [`${l.name} 处于隐匿且未被阻挡显影（缺阻挡）`]);
  }
  const raidLeft = raidEvents.findLast((ev) => ev.time <= l.time && (!isDualLane || !lane || ev.lane === lane || ev.lane == null));
  if (!blockerInfo && raidLeft) {
    return result('leak', '漏怪', [`${seconds(raidLeft.time)} ${raidLeft.name} 突袭前飞离位，防线空出`]);
  }
  if (!blockerInfo) {
    return result('leak', '漏怪', [`${lanePrefix || '该路'}无人阻挡 ${l.name}`]);
  }
  return result('leak', '漏怪', [`防线未崩，未能及时清理 ${l.name}（输出/阻挡不足）`]);
}
