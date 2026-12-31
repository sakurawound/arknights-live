/**
 * 极速无头战斗模拟 Worker（兼容 Stronghold-Protocol SimulationPool 协议）：
 * - 严格保持与原版 HeadlessJob 相同的战斗步进、硬超时步数上限（HARD_CAP_SECONDS / TICK）与异常兜底，
 *   确保同一 seed 产出 100% 比特级一致的战斗结算；
 * - 新增 `bossSeed` 并行任务：支持 R14/R15 Boss 预测多核并行与独立 30 万限伤探针。
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import { createBossProbe } from './boss-probe.mjs';
import { runBossSingleSeed } from './sim-boss.mjs';
import { runDiagnose } from './sim-diagnose.mjs';
import { createSpecBuilder, loadSimModules, resolveSpRoot } from './sim-spec-builder.mjs';

const spRoot = resolveSpRoot(process.env.AK_SIM_SP_ROOT || workerData?.spRoot || '');
if (!spRoot) throw new Error('sim-fast-worker: missing spRoot');

const modUrl = (rel) => pathToFileURL(path.join(spRoot, rel)).href;

const { setData } = await import(modUrl('server/data.js'));
setData(workerData.data);

const [
  { DataSource },
  { createBattleFromSpec },
  { TICK },
  { HARD_CAP_SECONDS, emptyPerPlayer },
] = await Promise.all([
  import(modUrl('server/sim/simdata.js')),
  import(modUrl('server/sim/spec.js')),
  import(modUrl('server/sim/constants.js')),
  import(modUrl('server/match/fields.js')),
]);

const ds = new DataSource(workerData.data, null);
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const HARD_CAP_TICKS = Math.ceil(HARD_CAP_SECONDS / TICK);

let bossRuntimePromise = null;
function getBossRuntime(spVersion) {
  if (!bossRuntimePromise) {
    bossRuntimePromise = loadSimModules(spRoot).then((mods) => {
      const builder = createSpecBuilder(mods);
      const ctx = { spVersion, raw: workerData.data, ds, gds: new Map() };
      return { mods, builder, ctx };
    });
  }
  return bossRuntimePromise;
}

function runFastBattle(spec, players, cancelled) {
  const b = createBattleFromSpec(spec, ds, { recordEvents: false, logger: quiet });
  let n = 0;
  let crashed = false;
  try {
    while (!b.finished && n < HARD_CAP_TICKS) {
      b.step();
      n++;
      if ((n & 31) === 0 && !b.finished && cancelled()) throw new Error('cancelled');
    }
    if (!b.finished) b.forceEnd('timeout');
  } catch (err) {
    if (err?.message === 'cancelled') throw err;
    crashed = true;
    try { b.forceEnd('timeout'); } catch { /* fallback below */ }
  }

  let res = null;
  try { res = b.result(); } catch { /* fallback below */ }
  if (!res || typeof res !== 'object' || !res.perPlayer) {
    const perPlayer = {};
    for (const pid of players) perPlayer[pid] = emptyPerPlayer();
    res = { time: Number(b.time) || 0, reason: 'forced', perPlayer, killed: 0, total: 0, errors: 1, synthetic: true, unspawned: [] };
  }

  const slimPerPlayer = {};
  for (const pid of players) {
    const pp = res.perPlayer?.[pid];
    if (!pp) continue;
    slimPerPlayer[pid] = {
      killed: pp.killed ?? 0,
      leaked: pp.leaked || [],
      layerGains: pp.layerGains || {},
      unitLayerGains: pp.unitLayerGains || {},
      unitsEnd: (pp.unitsEnd || []).map((u) => ({ uid: u.uid, alive: u.alive })),
      unitStats: (pp.unitStats || [])
        .filter((us) => us && us.kind === 'op')
        .map((us) => ({
          kind: us.kind,
          uid: us.uid,
          defId: us.defId,
          name: us.name,
          dmg: us.dmg,
          kills: us.kills,
          heal: us.heal,
          taken: us.taken,
          attacks: us.attacks,
        })),
    };
  }

  const errors = Array.isArray(b.errors) ? b.errors.length : (Number(b.errors) || (crashed ? 1 : 0));
  return {
    result: {
      perPlayer: slimPerPlayer,
      unspawned: res.unspawned || [],
    },
    time: Number(b.time) || 0,
    errors,
    crashed,
  };
}

parentPort.on('message', async ({ id, type, payload, cancel }) => {
  const flag = new Int32Array(cancel);
  const cancelled = () => Atomics.load(flag, 0) !== 0;
  try {
    if (cancelled()) throw new Error('cancelled');
    let value;
    if (type === 'battle') {
      value = runFastBattle(payload.spec, payload.players || [], cancelled);
    } else if (type === 'battleBatch') {
      const { baseSpec, items, players } = payload;
      const pList = players || [];
      const out = [];
      for (let i = 0; i < items.length; i++) {
        if (cancelled()) throw new Error('cancelled');
        const it = items[i];
        const run = runFastBattle({ ...baseSpec, seed: it.seed }, pList, cancelled);
        out.push([it.index, run]);
      }
      value = out;
    } else if (type === 'bossSeed') {
      const { snapshot, seed, spVersion, enableProbe } = payload;
      const { mods, builder, ctx } = await getBossRuntime(spVersion);
      if (cancelled()) throw new Error('cancelled');
      ctx.spVersion = spVersion;
      const probe = enableProbe && mods.BOSS_PROBE_VERSION === 1
        ? createBossProbe(mods, workerData.data, `seat-${snapshot.seat}`, seed === 1 ? (limits) => {
            if (!cancelled()) parentPort.postMessage({ id, progress: { kind: 'limits', limits } });
          } : undefined)
        : null;
      const seedResult = runBossSingleSeed(snapshot, seed, ctx, mods, builder, {
        attachProbe: probe?.attach,
        onProgress: seed === 1 ? (progress) => {
          if (!cancelled()) parentPort.postMessage({ id, progress: { kind: 'bossProgress', progress } });
        } : undefined,
        cancelled,
      });
      if (!seedResult || cancelled()) throw new Error('cancelled');
      value = {
        seedResult,
        probeRows: probe ? probe.rows(seedResult.durationSec) : [],
        probeUnavailable: !probe,
        probeErrors: probe?.failures ?? 0,
      };
    } else if (type === 'diagnose') {
      const { spec, playerId, spVersion, missed } = payload;
      const { mods, ctx } = await getBossRuntime(spVersion);
      if (cancelled()) throw new Error('cancelled');
      ctx.spVersion = spVersion;
      value = runDiagnose(spec, ctx, mods, playerId, new Set(missed || []));
    } else if (type === 'warmupBoss') {
      const spVersion = payload?.spVersion || 'act3autochess@V3_1_1';
      await getBossRuntime(spVersion);
      value = { ok: true };
    } else if (type === 'warmup') {
      value = { ok: true };
    } else {
      throw new Error(`unknown simulation task: ${type}`);
    }
    parentPort.postMessage({ id, value });
  } catch (err) {
    parentPort.postMessage({ id, error: err?.message || String(err) });
  }
});
