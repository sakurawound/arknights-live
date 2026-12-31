import type { ViewState } from './types';

export interface RoutePoint {
  row: number;
  col: number;
}

export interface SolvedEnemyRoute {
  motion: 'walk' | 'fly';
  isBounty: boolean;
  isBoss?: boolean;
  isPatrol?: boolean;
  label: string;
  segments: RoutePoint[][];
  spot: RoutePoint | null;
  teleports?: Array<{ from: RoutePoint; to: RoutePoint }>;
}

export interface BossCatalogEntry {
  id: string;
  round: 14 | 15;
  name: string;
  enemyId: string;
}

export interface SolvedBossOverview {
  bossId: string;
  round: 14 | 15;
  bossName: string;
  bossEnemyId: string;
  levelId: string;
  isSolo: boolean;
  bossRoutes: SolvedEnemyRoute[];
  walkRoutes: SolvedEnemyRoute[];
  flyRoutes: SolvedEnemyRoute[];
}

export const BOSS_META_BY_ID: Record<string, BossCatalogEntry> = {
  boss_1: { id: 'boss_1', round: 14, name: '假想敌：胄', enemyId: 'enemy_9013_acstmk' },
  boss_2: { id: 'boss_2', round: 14, name: '假想敌：铳', enemyId: 'enemy_9017_achunt' },
  boss_3: { id: 'boss_3', round: 14, name: '假想敌：管', enemyId: 'enemy_9021_acduml' },
  boss_4: { id: 'boss_4', round: 14, name: '盐风主教昆图斯', enemyId: 'enemy_1521_dslily' },
  boss_6: { id: 'boss_6', round: 14, name: '阿利斯泰尔，帝国余晖', enemyId: 'enemy_9032_aclionk' },
  boss_7: { id: 'boss_7', round: 14, name: '“萨米的意志”', enemyId: 'enemy_9033_acdeer' },
  boss_11: { id: 'boss_11', round: 14, name: '假想敌：械', enemyId: 'enemy_9029_acfnc' },
  boss_12: { id: 'boss_12', round: 14, name: '假想敌：茧', enemyId: 'enemy_9035_acspider' },
  boss_13: { id: 'boss_13', round: 14, name: '假想敌：鳍', enemyId: 'enemy_9037_aceel' },
  boss_17: { id: 'boss_17', round: 14, name: '矩兽', enemyId: 'enemy_2124_dyjsfg' },
  boss_8: { id: 'boss_8', round: 15, name: '假想敌：胄', enemyId: 'enemy_9013_acstmk_2' },
  boss_9: { id: 'boss_9', round: 15, name: '假想敌：铳', enemyId: 'enemy_9017_achunt_2' },
  boss_10: { id: 'boss_10', round: 15, name: '假想敌：管', enemyId: 'enemy_9021_acduml_2' },
  boss_14: { id: 'boss_14', round: 15, name: '假想敌：械', enemyId: 'enemy_9029_acfnc_2' },
  boss_15: { id: 'boss_15', round: 15, name: '假想敌：茧', enemyId: 'enemy_9035_acspider_2' },
  boss_16: { id: 'boss_16', round: 15, name: '假想敌：鳍', enemyId: 'enemy_9037_aceel_2' },
};

interface RawRoute {
  m?: 'W' | 'F';
  s: [number, number];
  e: [number, number];
  c?: Array<[string, number, number]>;
  w?: number;
}

interface RawLevel {
  boss?: boolean;
  routes: RawRoute[];
  actions: number[];
  bossRoutes?: number[];
}

interface RouteDataset {
  defaultMode?: string;
  modes?: Record<string, Record<string, Array<{ l: string; b?: string }>>>;
  levels?: Record<string, RawLevel>;
  flyEnemies?: string[];
  versions?: Record<string, RouteDataset>;
}

/** Arknights SPFA 官方邻域顺序（严格与 `grid.js` `FOUR_WAYS` 一致）：上、右、下、左 — 切勿改序 */
const DIRS: Array<[number, number]> = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];

const GRID_ROWS = 12;
const GRID_COLS = 21;

function activeDataset(routeData: RouteDataset | null | undefined, state: ViewState | null): RouteDataset | null {
  if (!routeData) return null;
  const ver = state?.gameVersion;
  if (ver && routeData.versions?.[ver]?.modes && routeData.versions?.[ver]?.levels) {
    return routeData.versions[ver];
  }
  return routeData;
}

function resolveLevel(active: RouteDataset, state: ViewState): RawLevel | null {
  if (!state.round) return null;
  const mode =
    (state.modeId && active.modes?.[state.modeId]) ||
    (active.defaultMode ? active.modes?.[active.defaultMode] : undefined);
  const entries = mode?.[String(state.round)];
  if (!Array.isArray(entries) || !entries.length) return null;
  if (entries.length === 1) return active.levels?.[entries[0].l] || null;
  const bossId =
    state.boss?.round === state.round
      ? state.boss.id
      : state.round === 14
        ? state.plannedBosses?.normal?.id ?? null
        : state.round === 15
          ? state.plannedBosses?.hidden?.id ?? null
          : null;
  const matched = bossId ? entries.find((e) => e.b === bossId) : null;
  return matched ? active.levels?.[matched.l] || null : null;
}

function defaultWalkable(isBoss: boolean): Set<string> {
  const set = new Set<string>();
  const maxCol = isBoss ? 18 : 10;
  for (let r = 2; r <= 5; r++) {
    for (let c = 2; c <= maxCol; c++) set.add(`${r},${c}`);
  }
  if (isBoss) {
    set.add('1,3');
    set.add('1,17');
  }
  return set;
}

/**
 * 严格移植自 Stronghold-Protocol `server/sim/grid.js` 的客户端 `_RaycastBresenhamLine`：
 * 每步按 Bresenham 步进；凡发生对角步（nr !== r && nc !== c），要求两侧正交邻格均可通过，
 * 既不切穿墙角，又在真正开阔区（如 m04 活性源石）精确还原实机斜走。
 */
export function bresenhamClear(
  a: RoutePoint,
  b: RoutePoint,
  isClear: (r: number, c: number) => boolean,
): boolean {
  let r = a.row;
  let c = a.col;
  const r1 = b.row;
  const c1 = b.col;
  const dr = Math.abs(r1 - r);
  const dc = Math.abs(c1 - c);
  const sr = r1 > r ? 1 : -1;
  const sc = c1 > c ? 1 : -1;
  let err = dc - dr;
  if (!isClear(r, c)) return false;
  let guard = 128;
  while ((r !== r1 || c !== c1) && guard-- > 0) {
    const e2 = 2 * err;
    let nr = r;
    let nc = c;
    if (e2 > -dr) {
      err -= dr;
      nc += sc;
    }
    if (e2 < dc) {
      err += dc;
      nr += sr;
    }
    if (nr !== r && nc !== c && !(isClear(nr, c) && isClear(r, nc))) {
      return false;
    }
    r = nr;
    c = nc;
    if (!isClear(r, c)) return false;
  }
  return true;
}

/** 判断格点 b 是否严格落在格点 a → c 的直线上（与 grid.js `onSegment` 一致） */
function onSegment(a: number, b: number, c: number): boolean {
  const ar = (a / GRID_COLS) | 0;
  const ac = a - ar * GRID_COLS;
  const br = (b / GRID_COLS) | 0;
  const bc = b - br * GRID_COLS;
  const cr = (c / GRID_COLS) | 0;
  const cc = c - cr * GRID_COLS;
  return (br - ar) * (cc - ac) === (bc - ac) * (cr - ar) && (br - ar) * (cr - br) + (bc - ac) * (cc - bc) > 0;
}

/** 精确枚举直连线段 a → b 穿过格心的格子（与 grid.js `crossTiles` 一致，仅碰角不计） */
function crossTiles(a: number, b: number, fn: (r: number, c: number) => void): void {
  let r = (a / GRID_COLS) | 0;
  let c = a - r * GRID_COLS;
  const r1 = (b / GRID_COLS) | 0;
  const c1 = b - r1 * GRID_COLS;
  const dy = Math.abs(r1 - r);
  const dx = Math.abs(c1 - c);
  const sr = r1 > r ? 1 : -1;
  const sc = c1 > c ? 1 : -1;
  fn(r, c);
  let guard = 256;
  for (let kx = 1, ky = 1; (r !== r1 || c !== c1) && guard-- > 0;) {
    const tx = kx <= dx ? (2 * kx - 1) * dy : Infinity;
    const ty = ky <= dy ? (2 * ky - 1) * dx : Infinity;
    if (tx === ty) {
      c += sc;
      r += sr;
      kx++;
      ky++;
    } else if (tx < ty) {
      c += sc;
      kx++;
    } else {
      r += sr;
      ky++;
    }
    fn(r, c);
  }
}

/**
 * 严格移植自 `vendor/stronghold-sim/server/sim/grid.js` 的 `_buildField`：
 * 1. 从 goal 反向 FIFO SPFA，邻域顺序严格按 UP / RIGHT / DOWN / LEFT；
 * 2. 分别跑纯官方链（official）与最小不可阻挡惩罚链（pref），行主序原地 Bresenham 平滑；
 * 3. 按距离递增逐格对比 `crossTiles` 穿过的不可阻挡地板数与深水区数，保证全图上下红门 100% 与模拟器一致。
 */
export function solveSmoothedWalk(
  walkable: Set<string>,
  start: RoutePoint,
  goal: RoutePoint,
  unblockable?: Set<string> | null,
  deepWater?: Set<string> | null,
): RoutePoint[] {
  if (start.row === goal.row && start.col === goal.col) return [start];

  const N = GRID_ROWS * GRID_COLS;
  const toId = (r: number, c: number) => r * GRID_COLS + c;
  const inBounds = (r: number, c: number) => r >= 0 && r < GRID_ROWS && c >= 0 && c < GRID_COLS;
  if (!inBounds(start.row, start.col) || !inBounds(goal.row, goal.col)) return [start, goal];

  const startId = toId(start.row, start.col);
  const goalId = toId(goal.row, goal.col);
  const startKey = `${start.row},${start.col}`;
  const goalKey = `${goal.row},${goal.col}`;
  const isClear = (r: number, c: number): boolean => {
    if (!inBounds(r, c)) return false;
    const k = `${r},${c}`;
    return k === startKey || k === goalKey || walkable.has(k);
  };

  const unb = new Uint8Array(N);
  const deepW = new Uint8Array(N);
  if (unblockable?.size) {
    for (const k of unblockable) {
      const [rs, cs] = k.split(',');
      const r = Number(rs);
      const c = Number(cs);
      if (inBounds(r, c)) unb[toId(r, c)] = 1;
    }
  }
  if (deepWater?.size) {
    for (const k of deepWater) {
      const [rs, cs] = k.split(',');
      const r = Number(rs);
      const c = Number(cs);
      if (inBounds(r, c)) deepW[toId(r, c)] = 1;
    }
  }

  const runSpfa = (penalty: Uint8Array | null) => {
    const dist = new Int32Array(N).fill(-1);
    const parent = new Int32Array(N).fill(-1);
    const pen = new Int32Array(N);
    const inQ = new Uint8Array(N);
    const q: number[] = [goalId];
    dist[goalId] = 0;
    inQ[goalId] = 1;
    for (let qh = 0; qh < q.length; qh++) {
      const cur = q[qh];
      inQ[cur] = 0;
      const r = (cur / GRID_COLS) | 0;
      const c = cur - r * GRID_COLS;
      for (let i = 0; i < 4; i++) {
        const nr = r + DIRS[i][0];
        const nc = c + DIRS[i][1];
        if (!isClear(nr, nc)) continue;
        const nb = toId(nr, nc);
        const nd = dist[cur] + 1;
        const np = penalty ? pen[cur] + penalty[nb] : 0;
        if (dist[nb] < 0 || nd < dist[nb] || (nd === dist[nb] && np < pen[nb])) {
          dist[nb] = nd;
          pen[nb] = np;
          parent[nb] = cur;
          if (!inQ[nb]) {
            q.push(nb);
            inQ[nb] = 1;
          }
        }
      }
    }
    return { dist, parent, pen };
  };

  const smoothChains = (
    baseParent: Int32Array,
    distArr: Int32Array,
    los: (a: number, b: number) => boolean,
    begin: ((n: number) => void) | null,
  ): Int32Array => {
    const next = new Int32Array(baseParent);
    for (let n = 0; n < N; n++) {
      if (distArr[n] < 0 || next[n] < 0) continue;
      if (begin) begin(n);
      let b = next[n];
      let guard = 64;
      while (next[b] >= 0 && guard-- > 0 && los(n, next[b])) {
        b = next[b];
      }
      next[n] = b;
    }
    return next;
  };

  const official = runSpfa(null);
  if (official.dist[startId] < 0) return [start, goal];

  const ray = (a: number, b: number, clearFn: (r: number, c: number) => boolean): boolean => {
    const ar = (a / GRID_COLS) | 0;
    const ac = a - ar * GRID_COLS;
    const br = (b / GRID_COLS) | 0;
    const bc = b - br * GRID_COLS;
    return bresenhamClear({ row: ar, col: ac }, { row: br, col: bc }, clearFn);
  };

  const nextO = smoothChains(official.parent, official.dist, (a, b) => ray(a, b, isClear), null);
  let nextFinal = nextO;

  if (unblockable?.size) {
    const pref = runSpfa(unb);
    const dist = pref.dist;
    const onChain = new Int32Array(N).fill(-1);
    let from = -1;
    let to = -1;
    const walkP = (r: number, c: number): boolean => {
      if (!isClear(r, c)) return false;
      const k = toId(r, c);
      return !unb[k] || (onChain[k] === from && dist[k] >= dist[to]);
    };
    const nextP = smoothChains(
      pref.parent,
      dist,
      (a, b) => {
        from = a;
        to = b;
        return ray(a, b, walkP);
      },
      (n) => {
        for (let x = n, g = N; x >= 0 && g-- > 0; x = pref.parent[x]) onChain[x] = n;
      },
    );

    const order: number[] = [];
    for (let k = 0; k < N; k++) if (dist[k] >= 0) order.push(k);
    order.sort((a, b) => dist[a] - dist[b] || a - b);

    const through = (a: number, b: number): number => {
      let n = -unb[a];
      crossTiles(a, b, (r, c) => {
        n += unb[toId(r, c)];
      });
      return n;
    };
    const wet = (a: number, b: number): number => {
      let n = -deepW[a];
      crossTiles(a, b, (r, c) => {
        n += deepW[toId(r, c)];
      });
      return n;
    };

    const next = new Int32Array(N).fill(-1);
    const cost = new Int32Array(N);
    const deep = new Int32Array(N);
    for (const k of order) {
      const o = nextO[k];
      const p = nextP[k];
      if (o < 0) continue;
      let use = o;
      let best = through(k, o) + cost[o];
      let bestWet = wet(k, o) + deep[o];
      if (p >= 0 && p !== o) {
        const cp = through(k, p) + cost[p];
        const wp = wet(k, p) + deep[p];
        if (wp <= bestWet && (cp < best || (cp === best && next[o] === p && onSegment(k, o, p)))) {
          use = p;
          best = cp;
          bestWet = wp;
        }
      }
      next[k] = use;
      cost[k] = best;
      deep[k] = bestWet;
    }
    nextFinal = next;
  }

  const pts: RoutePoint[] = [];
  let cur = startId;
  let guard = 128;
  while (cur >= 0 && guard-- > 0) {
    const r = (cur / GRID_COLS) | 0;
    const c = cur - r * GRID_COLS;
    pts.push({ row: r, col: c });
    if (cur === goalId) break;
    cur = nextFinal[cur];
  }
  return pts.length >= 2 ? pts : [start, goal];
}

function simplify(pts: RoutePoint[]): RoutePoint[] {
  if (pts.length <= 2) return pts;
  const out: RoutePoint[] = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = out[out.length - 1];
    const b = pts[i];
    const c = pts[i + 1];
    const dx1 = b.col - a.col;
    const dy1 = b.row - a.row;
    const dx2 = c.col - b.col;
    const dy2 = c.row - b.row;
    // 共线同向才合并，保留真实拐点
    if (dx1 * dy2 === dy1 * dx2 && dx1 * dx2 + dy1 * dy2 > 0) continue;
    out.push(b);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

function appendSegment(target: RoutePoint[], seg: RoutePoint[]): void {
  if (!seg.length) return;
  if (!target.length) {
    target.push(...seg);
    return;
  }
  const last = target[target.length - 1];
  const first = seg[0];
  if (last.row === first.row && last.col === first.col) target.push(...seg.slice(1));
  else target.push(...seg);
}

function expandRoute(
  raw: RawRoute,
  isBoss: boolean,
  walkable: Set<string>,
  unblockable?: Set<string> | null,
  deepWater?: Set<string> | null,
): {
  motion: 'walk' | 'fly';
  isPatrol: boolean;
  segments: RoutePoint[][];
  spot: RoutePoint | null;
  teleports: Array<{ from: RoutePoint; to: RoutePoint }>;
} {
  const toCell = (r: number, c: number): RoutePoint => ({ row: r + (isBoss ? 1 : 2), col: c + 2 });
  const start = toCell(raw.s[0], raw.s[1]);
  const end = toCell(raw.e[0], raw.e[1]);
  const cps = raw.c || [];
  const patrols = cps.filter((cp) => cp[0] === 'P').map((cp) => toCell(cp[1], cp[2]));
  const moves = cps.filter((cp) => cp[0] === 'M');
  const motion: 'walk' | 'fly' = raw.m === 'F' ? 'fly' : 'walk';

  if (!patrols.length && !moves.length && ((start.row === end.row && start.col === end.col) || (raw.w || 0) >= 50)) {
    return { motion, isPatrol: false, segments: [], spot: start, teleports: [] };
  }
  if (patrols.length) {
    const seg: RoutePoint[] = [];
    let cur = start;
    for (const p of patrols) {
      const leg = motion === 'fly' ? [cur, p] : solveSmoothedWalk(walkable, cur, p, unblockable, deepWater);
      appendSegment(seg, leg);
      cur = p;
    }
    if (patrols.length > 1) {
      const leg = motion === 'fly' ? [cur, patrols[0]] : solveSmoothedWalk(walkable, cur, patrols[0], unblockable, deepWater);
      appendSegment(seg, leg);
    }
    return { motion, isPatrol: true, segments: [simplify(seg)], spot: null, teleports: [] };
  }

  const segments: RoutePoint[][] = [];
  const teleports: Array<{ from: RoutePoint; to: RoutePoint }> = [];
  let cur = start;
  let curSeg: RoutePoint[] = [];
  let hidden = false;
  let vanishAt: RoutePoint | null = null;
  for (const cp of cps) {
    if (cp[0] === 'M') {
      const dst = toCell(cp[1], cp[2]);
      if (!hidden) {
        const leg = motion === 'fly' ? [cur, dst] : solveSmoothedWalk(walkable, cur, dst, unblockable, deepWater);
        appendSegment(curSeg, leg);
      }
      cur = dst;
    } else if (cp[0] === 'D') {
      if (curSeg.length >= 2) segments.push(simplify(curSeg));
      vanishAt = cur;
      curSeg = [];
      hidden = true;
    } else if (cp[0] === 'A') {
      const appearAt = toCell(cp[1], cp[2]);
      if (vanishAt) {
        teleports.push({ from: vanishAt, to: appearAt });
        vanishAt = null;
      }
      cur = appearAt;
      curSeg = [];
      hidden = false;
    }
  }
  if (!hidden) {
    const leg = motion === 'fly' ? [cur, end] : solveSmoothedWalk(walkable, cur, end, unblockable, deepWater);
    appendSegment(curSeg, leg);
    if (curSeg.length >= 2) segments.push(simplify(curSeg));
  }
  return { motion, isPatrol: false, segments, spot: null, teleports };
}

export interface TerrainCellLike {
  row: number;
  col: number;
  key?: string;
  passable?: string;
  buildable?: string;
  height?: string;
}

const ENEMY_ROUTES_CACHE_LIMIT = 96;
const enemyRoutesCache = new Map<string, SolvedEnemyRoute[]>();
const terrainSigByRef = new WeakMap<TerrainCellLike[], string>();

function terrainSigOf(terrainCells?: TerrainCellLike[] | null): string {
  if (!terrainCells || !terrainCells.length) return 'default';
  const hit = terrainSigByRef.get(terrainCells);
  if (hit) return hit;
  let sig = `${terrainCells.length}:`;
  for (let i = 0; i < terrainCells.length; i++) {
    const c = terrainCells[i];
    if (c.passable === 'ALL') {
      sig += `${c.row},${c.col},${c.key ?? ''},${c.buildable ?? ''};`;
    }
  }
  terrainSigByRef.set(terrainCells, sig);
  return sig;
}

/**
 * 解析悬停敌人（普通波次怪或悬赏/额外怪）在本回合棋盘上的真实路线：
 * - 悬赏/额外怪严格遵循客户端 `_InsertSpActionToNormal` 规则：仅接入首个同移动类型（地面/飞行）单条路线，绝不双门重复；
 * - 同一几何路径自动去重，避免顶部标签重复叠加；
 * - 按关卡/波次/敌人/地形签名启用轻量 LRU 缓存，消除同回合悬停切换时的重复 SPFA 求解。
 */
export function solveRoutesForEnemy(
  routeData: unknown,
  state: ViewState | null,
  target: { enemyId: string; name: string; isBounty?: boolean; isBoss?: boolean; round?: number },
  terrainCells?: TerrainCellLike[] | null,
): SolvedEnemyRoute[] {
  if (!state || !target.enemyId) return [];
  const active = activeDataset(routeData as RouteDataset, state);
  if (!active) return [];
  const effRound = target.round && target.round > 0 ? target.round : state.round;
  const wave =
    effRound === state.round && state.wave?.round === effRound
      ? state.wave
      : (state.wavePlan?.find((w) => w.round === effRound) ?? null);
  const actions = Array.isArray(wave?.actions) ? wave.actions : [];
  const bossIdKey =
    state.boss?.round === effRound
      ? state.boss.id
      : effRound === 14
        ? state.plannedBosses?.normal?.id ?? ''
        : effRound === 15
          ? state.plannedBosses?.hidden?.id ?? ''
          : '';
  const bossEnemyId =
    state.boss?.round === effRound
      ? state.boss.enemyId
      : effRound === 14
        ? state.plannedBosses?.normal?.enemyId
        : effRound === 15
          ? state.plannedBosses?.hidden?.enemyId
          : null;
  const actionSig = target.isBounty
    ? actions.map((a) => a.index).join(',')
    : actions.filter((a) => a.id === target.enemyId).map((a) => a.index).join(',');
  const cacheKey = [
    state.gameVersion ?? '',
    state.modeId ?? '',
    effRound,
    bossIdKey,
    bossEnemyId ?? '',
    target.enemyId,
    target.name,
    target.isBounty ? '1' : '0',
    target.isBoss ? '1' : '0',
    actionSig,
    terrainSigOf(terrainCells),
  ].join('|');
  const cached = enemyRoutesCache.get(cacheKey);
  if (cached) {
    enemyRoutesCache.delete(cacheKey);
    enemyRoutesCache.set(cacheKey, cached);
    return cached;
  }

  const level = resolveLevel(active, effRound === state.round ? state : { ...state, round: effRound });
  if (!level) return [];

  const isBoss = Boolean(level.boss);
  const { walkable, deepWater, unblockable } = buildWalkabilitySets(isBoss, terrainCells);

  const wantBossRoutes = Boolean(
    isBoss &&
      level.bossRoutes?.length &&
      (target.isBoss || (bossEnemyId && target.enemyId === bossEnemyId)),
  );

  const routeIndices = new Set<number>();

  if (wantBossRoutes) {
    for (const ri of level.bossRoutes!) {
      if (ri >= 0 && level.routes[ri]) routeIndices.add(ri);
    }
  } else if (target.isBounty) {
    // 客户端 `_InsertSpActionToNormal`：悬赏怪只插入首个对应地面/飞行刷怪动作，固定单条路线
    const isFly = Array.isArray(active.flyEnemies) && active.flyEnemies.includes(target.enemyId);
    const wantCode = isFly ? 'F' : 'W';
    let chosenRi = -1;
    for (const a of actions) {
      const ri = level.actions[a.index];
      if (ri != null && ri >= 0 && level.routes[ri]?.m === wantCode) {
        chosenRi = ri;
        break;
      }
    }
    if (chosenRi < 0) {
      chosenRi = level.routes.findIndex((r) => r && r.m === wantCode);
    }
    if (chosenRi >= 0) routeIndices.add(chosenRi);
  } else {
    for (const a of actions) {
      if (a.id !== target.enemyId) continue;
      const ri = level.actions[a.index];
      if (ri != null && ri >= 0 && level.routes[ri]) routeIndices.add(ri);
    }
    if (!routeIndices.size) {
      const isFly = Array.isArray(active.flyEnemies) && active.flyEnemies.includes(target.enemyId);
      const wantCode = isFly ? 'F' : 'W';
      const firstRi = level.routes.findIndex((r) => r && r.m === wantCode);
      if (firstRi >= 0) routeIndices.add(firstRi);
    }
  }

  const out: SolvedEnemyRoute[] = [];
  const seenSig = new Set<string>();
  for (const ri of routeIndices) {
    const raw = level.routes[ri];
    if (!raw) continue;
    const expanded = expandRoute(raw, isBoss, walkable, unblockable, deepWater);
    const sig = JSON.stringify([expanded.motion, expanded.spot, expanded.segments]);
    if (seenSig.has(sig)) continue;
    seenSig.add(sig);
    const gate = !isBoss
      ? raw.s[0] >= 2
        ? '上红门'
        : '下红门'
      : wantBossRoutes
        ? expanded.spot
          ? '中路驻守'
          : raw.e[1] <= 8
            ? '左半场巡逻'
            : '右半场巡逻'
        : raw.s[0] >= 3
          ? '上路'
          : '下路';
    out.push({
      motion: expanded.motion,
      isBounty: Boolean(target.isBounty),
      isBoss: wantBossRoutes,
      isPatrol: expanded.isPatrol,
      label: `${wantBossRoutes ? '首领 · ' : target.isBounty ? '悬赏 · ' : ''}${target.name}（${gate}${wantBossRoutes ? '' : ` · ${expanded.motion === 'fly' ? '飞行' : '地面'}`}）`,
      segments: expanded.segments,
      spot: expanded.spot,
      teleports: expanded.teleports.length ? expanded.teleports : undefined,
    });
  }
  enemyRoutesCache.set(cacheKey, out);
  if (enemyRoutesCache.size > ENEMY_ROUTES_CACHE_LIMIT) {
    const oldest = enemyRoutesCache.keys().next();
    if (!oldest.done) enemyRoutesCache.delete(oldest.value);
  }
  return out;
}

function buildWalkabilitySets(isBoss: boolean, terrainCells?: TerrainCellLike[] | null) {
  const walkable =
    terrainCells && terrainCells.length
      ? new Set(terrainCells.filter((c) => c.passable === 'ALL').map((c) => `${c.row},${c.col}`))
      : defaultWalkable(isBoss);
  const deepWater =
    terrainCells && terrainCells.length
      ? new Set(
          terrainCells
            .filter((c) => c.passable === 'ALL' && (c.key === 'tile_deepsea' || c.key === 'tile_deepwater'))
            .map((c) => `${c.row},${c.col}`),
        )
      : null;
  const unblockable =
    terrainCells && terrainCells.length
      ? new Set(
          terrainCells
            .filter(
              (c) =>
                c.passable === 'ALL' &&
                (c.key === 'tile_deepsea' ||
                  c.key === 'tile_deepwater' ||
                  (c.buildable && c.buildable !== 'ALL' && c.buildable !== 'MELEE')),
            )
            .map((c) => `${c.row},${c.col}`),
        )
      : null;
  return { walkable, deepWater, unblockable };
}

type ModeRoundEntries = Record<string, Array<{ l: string; b?: string }>>;

/** 列出当前游戏版本可用的全部 R14 / R15 Boss 图鉴目录（按 R14 常规首领 → R15 隐秘首领排序）。 */
export function listBossCatalog(
  routeData: unknown,
  gameVersion?: string | null,
  modeId?: string | null,
): BossCatalogEntry[] {
  const active = activeDataset(
    routeData as RouteDataset,
    gameVersion ? ({ gameVersion } as ViewState) : null,
  );
  const modes = active?.modes;
  if (!modes) return [];
  const hasFullBossPool = (m?: ModeRoundEntries) =>
    Boolean(m && Array.isArray(m['14']) && m['14'].length > 0 && Array.isArray(m['15']) && m['15'].length > 0);
  const candidates: Array<ModeRoundEntries | undefined> = [
    modeId ? modes[modeId] : undefined,
    active.defaultMode ? modes[active.defaultMode] : undefined,
    ...Object.values(modes),
  ];
  const mode =
    candidates.find((m) => hasFullBossPool(m)) ||
    candidates.find((m) => Boolean(m && (m['14']?.length || m['15']?.length)));
  if (!mode) return [];
  const out: BossCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const round of [14, 15] as const) {
    const entries = mode[String(round)];
    if (!Array.isArray(entries)) continue;
    for (const e of entries) {
      if (!e?.b || seen.has(e.b)) continue;
      seen.add(e.b);
      const meta = BOSS_META_BY_ID[e.b];
      out.push(meta || { id: e.b, round, name: e.b, enemyId: '' });
    }
  }
  return out;
}

const BOSS_OVERVIEW_CACHE_LIMIT = 64;
const bossOverviewCache = new Map<string, SolvedBossOverview>();

/**
 * 解析指定 R14/R15 Boss 关卡的全景路线图数据（拆分为 Boss 本体 + 地面伴随 + 飞行伴随，均做几何去重）。
 * 支持自动识别单人模式 (`_s`) 与联机双半场，也允许在图鉴/弹窗中手动切换单人或联机视图。
 */
export function solveBossOverviewRoutes(
  routeData: unknown,
  opts: {
    round: 14 | 15;
    bossId?: string | null;
    bossName?: string | null;
    bossEnemyId?: string | null;
    modeId?: string | null;
    gameVersion?: string | null;
    solo?: boolean;
  },
  terrainCells?: TerrainCellLike[] | null,
): SolvedBossOverview | null {
  const terrainSig = terrainSigOf(terrainCells);
  const cacheKey = [
    opts.gameVersion ?? '',
    opts.modeId ?? '',
    opts.solo == null ? 'auto' : opts.solo ? '1' : '0',
    opts.round,
    opts.bossId ?? '',
    opts.bossName ?? '',
    opts.bossEnemyId ?? '',
    terrainSig,
  ].join('|');
  const cached = bossOverviewCache.get(cacheKey);
  if (cached) {
    bossOverviewCache.delete(cacheKey);
    bossOverviewCache.set(cacheKey, cached);
    return cached;
  }
  const active = activeDataset(
    routeData as RouteDataset,
    opts.gameVersion ? ({ gameVersion: opts.gameVersion } as ViewState) : null,
  );
  const modes = active?.modes;
  if (!modes || !active?.levels) return null;

  const isSolo =
    opts.solo != null
      ? opts.solo
      : Boolean(opts.modeId && /^mode_(?:single|training)/i.test(opts.modeId));
  const rKey = String(opts.round);
  const hasEntry = (m?: ModeRoundEntries, strictBoss = true): boolean => {
    const list = m?.[rKey];
    if (!Array.isArray(list) || !list.length) return false;
    return !strictBoss || !opts.bossId || list.some((e) => e.b === opts.bossId);
  };
  const sameSideRe = isSolo ? /^mode_single_/i : /^mode_multi_/i;
  const pickSameSide = (strictBoss: boolean): ModeRoundEntries | undefined => {
    const keys = Object.keys(modes).filter((k) => sameSideRe.test(k));
    const preferred = keys.find(
      (k) => hasEntry(modes[k], strictBoss) && modes[k]['14']?.length && modes[k]['15']?.length,
    );
    if (preferred) return modes[preferred];
    const fallback = keys.find((k) => hasEntry(modes[k], strictBoss));
    return fallback ? modes[fallback] : undefined;
  };

  let mode: ModeRoundEntries | undefined;
  if (opts.modeId && sameSideRe.test(opts.modeId) && hasEntry(modes[opts.modeId], true)) {
    mode = modes[opts.modeId];
  } else if (opts.solo != null) {
    mode = pickSameSide(true) || pickSameSide(false);
  } else {
    mode =
      (opts.modeId && hasEntry(modes[opts.modeId], true) ? modes[opts.modeId] : undefined) ||
      pickSameSide(true) ||
      (active.defaultMode && hasEntry(modes[active.defaultMode], true)
        ? modes[active.defaultMode]
        : undefined) ||
      pickSameSide(false) ||
      Object.values(modes).find((m) => hasEntry(m, true)) ||
      Object.values(modes).find((m) => hasEntry(m, false));
  }
  const entries = mode?.[rKey];
  if (!Array.isArray(entries) || !entries.length) return null;

  const matched = (opts.bossId ? entries.find((e) => e.b === opts.bossId) : null) ?? entries[0];
  if (!matched) return null;
  const levelId = matched.l;
  const level = active.levels[levelId];
  if (!level) return null;

  const meta = matched.b ? BOSS_META_BY_ID[matched.b] : undefined;
  const bossId = matched.b || opts.bossId || '';
  const bossName = opts.bossName || meta?.name || bossId || `R${opts.round} 首领`;
  const bossEnemyId = opts.bossEnemyId || meta?.enemyId || '';

  const { walkable, deepWater, unblockable } = buildWalkabilitySets(true, terrainCells);
  const bossIdxSet = new Set<number>(level.bossRoutes || []);

  const bossRoutes: SolvedEnemyRoute[] = [];
  const walkRoutes: SolvedEnemyRoute[] = [];
  const flyRoutes: SolvedEnemyRoute[] = [];
  const seenBoss = new Set<string>();
  const seenWalk = new Set<string>();
  const seenFly = new Set<string>();

  for (let ri = 0; ri < level.routes.length; ri++) {
    const raw = level.routes[ri];
    if (!raw) continue;
    const expanded = expandRoute(raw, true, walkable, unblockable, deepWater);
    const sig = JSON.stringify([expanded.motion, expanded.spot, expanded.segments, expanded.teleports]);

    if (bossIdxSet.has(ri)) {
      if (seenBoss.has(sig)) continue;
      seenBoss.add(sig);
      const label = expanded.spot
        ? `${bossName}（中路驻守）`
        : `${bossName}（${raw.e[1] <= 8 ? '左半场巡逻' : '右半场巡逻'}）`;
      bossRoutes.push({
        motion: expanded.motion,
        isBounty: false,
        isBoss: true,
        isPatrol: expanded.isPatrol,
        label,
        segments: expanded.segments,
        spot: expanded.spot,
        teleports: expanded.teleports.length ? expanded.teleports : undefined,
      });
    } else if (expanded.motion === 'fly') {
      if (seenFly.has(sig)) continue;
      seenFly.add(sig);
      flyRoutes.push({
        motion: 'fly',
        isBounty: false,
        label: `飞行伴随（${raw.e[1] <= 8 ? '攻左蓝门' : '攻右蓝门'}）`,
        segments: expanded.segments,
        spot: expanded.spot,
        teleports: expanded.teleports.length ? expanded.teleports : undefined,
      });
    } else {
      if (seenWalk.has(sig)) continue;
      seenWalk.add(sig);
      walkRoutes.push({
        motion: 'walk',
        isBounty: false,
        label: `地面伴随（${raw.e[1] <= 8 ? '攻左蓝门' : '攻右蓝门'}）`,
        segments: expanded.segments,
        spot: expanded.spot,
        teleports: expanded.teleports.length ? expanded.teleports : undefined,
      });
    }
  }

  const solved: SolvedBossOverview = {
    bossId,
    round: opts.round,
    bossName,
    bossEnemyId,
    levelId,
    isSolo: levelId.endsWith('_s') || isSolo,
    bossRoutes,
    walkRoutes,
    flyRoutes,
  };
  bossOverviewCache.set(cacheKey, solved);
  if (bossOverviewCache.size > BOSS_OVERVIEW_CACHE_LIMIT) {
    const oldest = bossOverviewCache.keys().next();
    if (!oldest.done) bossOverviewCache.delete(oldest.value);
  }
  return solved;
}
