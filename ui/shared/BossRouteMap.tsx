import { useEffect, useMemo, useState } from 'preact/hooks';
import { enemyIconUrl, handleEnemyIconError } from './enemy-icon';
import {
  listBossCatalog,
  solveBossOverviewRoutes,
  type BossCatalogEntry,
  type RoutePoint,
  type SolvedEnemyRoute,
  type TerrainCellLike,
} from './routes-solver';
import type { OperatorRangeMap, ViewState } from './types';

export interface BossTerrainTile extends TerrainCellLike {
  px: number;
  py: number;
}

export interface BossTerrainBundle {
  no: string;
  levelId: string;
  stage: 'initial' | 'boss';
  image: { w: number; h: number; cellPx?: number; cellPy?: number };
  grid: { w: number; h: number; cellPx: number; cellPy: number };
  cells: BossTerrainTile[];
}

export interface BossRouteMapProps {
  routeData: unknown;
  terrainBundle: BossTerrainBundle | null;
  assetsBase: string;
  state?: ViewState | null;
  /** 干员攻击范围静态表（悬停已上场干员头像时高亮其真实攻击覆盖格）。 */
  operatorRanges?: OperatorRangeMap | null;
  /** 紧凑模式用于悬浮窗卡片，大图模式用于弹窗/图鉴浏览。 */
  compact?: boolean;
  /** 悬停具体伴随怪时传入其解析路线，高亮该怪专属路径并淡化背景路径。 */
  highlightRoutes?: SolvedEnemyRoute[] | null;
  /** 初始优先显示的 Boss 回合（14 或 15）或指定 bossId。 */
  initialRound?: 14 | 15;
  initialBossId?: string | null;
  /** 大图模式下显示全 16 Boss 自由切换栏。 */
  allowCatalogSwitch?: boolean;
  /** 紧凑模式右上角放大按钮回调。 */
  onExpand?: (ctx: { round: 14 | 15; bossId: string }) => void;
  /** 可选：保留 R15 休整切回 R14 战报按钮。 */
  hasR14Recap?: boolean;
  onOpenR14Recap?: () => void;
}

type ViewSide = 'full' | 'left' | 'right';

interface CropViewport {
  left: number;
  top: number;
  width: number;
  height: number;
  cellW: number;
  cellH: number;
}

const ROW_MIN = 1;
const ROW_MAX = 5;

function colRangeFor(side: ViewSide, isSolo: boolean): [number, number] {
  if (isSolo || side === 'left') return [2, 11];
  if (side === 'right') return [9, 18];
  return [2, 18];
}

function computeBossViewport(
  bundle: BossTerrainBundle | null,
  colMin: number,
  colMax: number,
): CropViewport | null {
  if (
    !bundle ||
    bundle.stage !== 'boss' ||
    !(bundle.image?.w > 0 && bundle.image?.h > 0) ||
    !(bundle.grid?.cellPx > 0 && bundle.grid?.cellPy > 0) ||
    !Array.isArray(bundle.cells)
  ) {
    return null;
  }
  const cells = bundle.cells.filter(
    (c) => c.row >= ROW_MIN && c.row <= ROW_MAX && c.col >= colMin && c.col <= colMax,
  );
  if (!cells.length || cells.some((c) => !Number.isFinite(c.px) || !Number.isFinite(c.py))) return null;
  const cw = bundle.grid.cellPx;
  const ch = bundle.grid.cellPy;
  const left = Math.min(...cells.map((c) => c.px)) - cw / 2;
  const top = Math.min(...cells.map((c) => c.py)) - ch / 2;
  const width = Math.max(...cells.map((c) => c.px)) + cw / 2 - left;
  const height = Math.max(...cells.map((c) => c.py)) + ch / 2 - top;
  return { left, top, width, height, cellW: cw, cellH: ch };
}

function chevronPolygon(ax: number, ay: number, bx: number, by: number, size: number): string | null {
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy);
  if (len < size * 2.4) return null;
  const ux = dx / len;
  const uy = dy / len;
  const mx = (ax + bx) * 0.5;
  const my = (ay + by) * 0.5;
  const tipX = mx + ux * size;
  const tipY = my + uy * size;
  const backX = mx - ux * size * 0.65;
  const backY = my - uy * size * 0.65;
  const px = -uy * size * 0.72;
  const py = ux * size * 0.72;
  return `${tipX.toFixed(1)},${tipY.toFixed(1)} ${(backX + px).toFixed(1)},${(backY + py).toFixed(1)} ${(backX - px).toFixed(1)},${(backY - py).toFixed(1)}`;
}

function rotateRangeOffset(dr: number, dc: number, dn: number): [number, number] {
  // 与 vendor/stronghold-sim/server/sim/dir.js rotateOffset 保持 100% 一致：0=UP, 1=RIGHT, 2=DOWN, 3=LEFT
  switch (dn) {
    case 0: return [dc, 0 - dr];
    case 3: return [0 - dr, 0 - dc];
    case 2: return [0 - dc, dr];
    default: return [dr, dc];
  }
}

function collectRouteTileKeys(routes: SolvedEnemyRoute[]): Set<string> {
  const keys = new Set<string>();
  for (const rt of routes) {
    if (rt.spot) keys.add(`${rt.spot.row},${rt.spot.col}`);
    for (const seg of rt.segments) {
      for (let i = 0; i < seg.length; i++) {
        const a = seg[i];
        keys.add(`${a.row},${a.col}`);
        if (i + 1 >= seg.length) continue;
        const b = seg[i + 1];
        let r = a.row;
        let c = a.col;
        const dr = Math.abs(b.row - r);
        const dc = Math.abs(b.col - c);
        const sr = b.row > r ? 1 : -1;
        const sc = b.col > c ? 1 : -1;
        let err = dc - dr;
        let guard = 64;
        while ((r !== b.row || c !== b.col) && guard-- > 0) {
          const e2 = 2 * err;
          if (e2 > -dr) { err -= dr; c += sc; }
          if (e2 < dc) { err += dc; r += sr; }
          keys.add(`${r},${c}`);
        }
      }
    }
  }
  return keys;
}

export function BossRouteMap({
  routeData,
  terrainBundle,
  assetsBase,
  state,
  operatorRanges,
  compact = false,
  highlightRoutes,
  initialRound,
  initialBossId,
  allowCatalogSwitch = false,
  onExpand,
  hasR14Recap = false,
  onOpenR14Recap,
}: BossRouteMapProps) {
  const defaultIsSolo = Boolean(state?.modeId && /^mode_(?:single|training)/i.test(state.modeId));

  const plannedNormal = state?.plannedBosses?.normal ?? null;
  const plannedHidden = state?.plannedBosses?.hidden ?? null;
  const liveBoss = state?.boss && (state.boss.round === 14 || state.boss.round === 15) ? state.boss : null;

  const autoRound: 14 | 15 =
    initialRound ??
    (liveBoss?.round === 15 || state?.round === 15 ? 15 : 14);
  const autoBossId =
    initialBossId ??
    (autoRound === 15
      ? liveBoss?.round === 15
        ? liveBoss.id
        : plannedHidden?.id ?? null
      : liveBoss?.round === 14
        ? liveBoss.id
        : plannedNormal?.id ?? null);

  const [selectedRound, setSelectedRound] = useState<14 | 15>(autoRound);
  const [selectedBossId, setSelectedBossId] = useState<string | null>(autoBossId);
  const [soloOverride, setSoloOverride] = useState<boolean | null>(null);
  const [viewSide, setViewSide] = useState<ViewSide>('full');
  const [showBoss, setShowBoss] = useState(true);
  const [showWalk, setShowWalk] = useState(true);
  const [showFly, setShowFly] = useState(true);
  const [showTeleports, setShowTeleports] = useState(true);
  const [showUnits, setShowUnits] = useState(true);
  const [hoveredRouteKey, setHoveredRouteKey] = useState<string | null>(null);
  const [hoveredUnitKey, setHoveredUnitKey] = useState<string | null>(null);

  // 对局推进或外部传入新目标 Boss 时同步跟随
  useEffect(() => {
    setSelectedRound(autoRound);
    setSelectedBossId(autoBossId);
    setHoveredRouteKey(null);
    setHoveredUnitKey(null);
  }, [autoRound, autoBossId]);

  useEffect(() => {
    setHoveredRouteKey(null);
    setHoveredUnitKey(null);
  }, [selectedRound, selectedBossId]);

  useEffect(() => {
    if (!showUnits) setHoveredUnitKey(null);
  }, [showUnits]);

  const catalog = useMemo<BossCatalogEntry[]>(
    () => listBossCatalog(routeData, state?.gameVersion, state?.modeId),
    [routeData, state?.gameVersion, state?.modeId],
  );

  const effectiveSolo = soloOverride ?? defaultIsSolo;
  const effectiveBossName =
    (liveBoss && liveBoss.id === selectedBossId ? liveBoss.name : null) ??
    (plannedNormal && plannedNormal.id === selectedBossId ? plannedNormal.name : null) ??
    (plannedHidden && plannedHidden.id === selectedBossId ? plannedHidden.name : null);
  const effectiveBossEnemyId =
    (liveBoss && liveBoss.id === selectedBossId ? liveBoss.enemyId : null) ??
    (plannedNormal && plannedNormal.id === selectedBossId ? plannedNormal.enemyId : null) ??
    (plannedHidden && plannedHidden.id === selectedBossId ? plannedHidden.enemyId : null);

  const overview = useMemo(
    () =>
      solveBossOverviewRoutes(
        routeData,
        {
          round: selectedRound,
          bossId: selectedBossId,
          bossName: effectiveBossName,
          bossEnemyId: effectiveBossEnemyId,
          modeId: state?.modeId,
          gameVersion: state?.gameVersion,
          solo: soloOverride ?? undefined,
        },
        terrainBundle?.cells ?? null,
      ),
    [
      routeData,
      selectedRound,
      selectedBossId,
      effectiveBossName,
      effectiveBossEnemyId,
      state?.modeId,
      state?.gameVersion,
      soloOverride,
      terrainBundle?.cells,
    ],
  );

  const isSolo = overview?.isSolo ?? effectiveSolo;
  const effectiveSide: ViewSide = isSolo ? 'left' : viewSide;
  const [colMin, colMax] = colRangeFor(effectiveSide, isSolo);
  const numCols = colMax - colMin + 1;
  const numRows = ROW_MAX - ROW_MIN + 1;

  const crop = useMemo(
    () => computeBossViewport(terrainBundle, colMin, colMax),
    [terrainBundle, colMin, colMax],
  );

  const tileByKey = useMemo(() => {
    const map = new Map<string, BossTerrainTile>();
    for (const c of terrainBundle?.cells ?? []) map.set(`${c.row},${c.col}`, c);
    return map;
  }, [terrainBundle]);

  const vbW = 1000;
  const vbH = crop ? (crop.height / crop.width) * vbW : (numRows / numCols) * vbW;

  const toCoord = (pt: RoutePoint): { x: number; y: number } => {
    if (crop) {
      const tile = tileByKey.get(`${pt.row},${pt.col}`);
      if (tile) {
        return {
          x: ((tile.px - crop.left) / crop.width) * vbW,
          y: ((tile.py - crop.top) / crop.height) * vbH,
        };
      }
    }
    return {
      x: ((pt.col - colMin + 0.5) / numCols) * vbW,
      y: ((ROW_MAX - pt.row + 0.5) / numRows) * vbH,
    };
  };

  const hasHighlight = Boolean(highlightRoutes && highlightRoutes.length > 0);
  const hasRouteHover = !hasHighlight && hoveredRouteKey != null;
  const strokeScale = compact ? 1.15 : 0.85;
  const bgAlpha = hasHighlight ? 0.2 : hasRouteHover ? 0.16 : 0.94;

  const mirrorDir = (dn: number) => (dn === 1 ? 3 : dn === 3 ? 1 : dn);
  const dirLabel = (dn: number) => (dn === 0 ? '↑' : dn === 1 ? '→' : dn === 2 ? '↓' : '←');
  const overlayUnits = useMemo(() => {
    type OverlayUnitItem = { id: number; chess: number; name: string; av: string; star: boolean; row: number; col: number; dn: number; teammate: boolean; seat: number | null };
    if (!state) return [] as OverlayUnitItem[];
    const out: OverlayUnitItem[] = [];
    const mySeat = state.mySeat ?? null;
    const boardOf = (seat: number) =>
      seat === mySeat ? (state.board ?? []) : (state.players?.find((p) => p.seat === seat)?.board ?? []);
    if (!isSolo && state.boss?.round === selectedRound && state.boss.groups?.length) {
      const grp =
        state.boss.groups.find((g) => mySeat != null && g.seats.includes(mySeat)) ?? state.boss.groups[0];
      if (grp && grp.seats.length >= 2) {
        const [leftSeat, rightSeat] = grp.seats;
        for (const u of boardOf(leftSeat)) {
          out.push({ id: u.id, chess: u.c, name: u.n, av: u.av, star: Boolean(u.star), row: u.x, col: u.y, dn: u.dn, teammate: leftSeat !== mySeat, seat: leftSeat });
        }
        for (const u of boardOf(rightSeat)) {
          out.push({ id: u.id, chess: u.c, name: u.n, av: u.av, star: Boolean(u.star), row: u.x, col: 20 - u.y, dn: mirrorDir(u.dn), teammate: rightSeat !== mySeat, seat: rightSeat });
        }
        return out;
      }
    }
    for (const u of state.board ?? []) {
      out.push({ id: u.id, chess: u.c, name: u.n, av: u.av, star: Boolean(u.star), row: u.x, col: u.y, dn: u.dn, teammate: false, seat: mySeat });
    }
    return out;
  }, [state, isSolo, selectedRound]);

  const hoveredUnit = useMemo(() => {
    if (!showUnits || !hoveredUnitKey) return null;
    return overlayUnits.find((u) => `${u.seat ?? 's'}-${u.id}` === hoveredUnitKey) ?? null;
  }, [showUnits, hoveredUnitKey, overlayUnits]);

  const routeCoverageTiles = useMemo(() => ({
    boss: overview && showBoss ? collectRouteTileKeys(overview.bossRoutes) : new Set<string>(),
    walk: overview && showWalk ? collectRouteTileKeys(overview.walkRoutes) : new Set<string>(),
    fly: overview && showFly ? collectRouteTileKeys(overview.flyRoutes) : new Set<string>(),
  }), [overview, showBoss, showWalk, showFly]);

  const hoveredRangeInfo = useMemo(() => {
    if (!hoveredUnit || !operatorRanges) return null;
    const entry = operatorRanges[String(hoveredUnit.chess)] ?? (hoveredUnit.av ? operatorRanges[hoveredUnit.av] : undefined);
    if (!entry || !Array.isArray(entry.grid) || !entry.grid.length) return null;
    const canHitFly = Boolean(entry.canHitFly);
    const seen = new Set<string>();
    const tiles: Array<RoutePoint & { hitBoss: boolean; hitPath: boolean }> = [];
    let hitBossCount = 0;
    let hitWalkCount = 0;
    let hitFlyCount = 0;
    for (const [dr, dc] of entry.grid) {
      const [ar, ac] = rotateRangeOffset(dr, dc, hoveredUnit.dn);
      const row = hoveredUnit.row + ar;
      const col = hoveredUnit.col + ac;
      if (row < ROW_MIN || row > ROW_MAX || col < colMin || col > colMax) continue;
      const k = `${row},${col}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const hitBoss = routeCoverageTiles.boss.has(k);
      const hitWalk = routeCoverageTiles.walk.has(k);
      const hitFly = canHitFly && routeCoverageTiles.fly.has(k);
      if (hitBoss) hitBossCount++;
      if (hitWalk) hitWalkCount++;
      if (hitFly) hitFlyCount++;
      tiles.push({ row, col, hitBoss, hitPath: hitBoss || hitWalk || hitFly });
    }
    return {
      unit: hoveredUnit,
      canHitFly,
      tiles,
      totalCells: entry.grid.length,
      hitBossCount,
      hitWalkCount,
      hitFlyCount,
    };
  }, [hoveredUnit, operatorRanges, colMin, colMax, routeCoverageTiles]);

  const routeItems = useMemo(() => {
    if (!overview) return [] as Array<{ key: string; kind: 'boss' | 'walk' | 'fly'; color: string; label: string; route: SolvedEnemyRoute }>;
    const items: Array<{ key: string; kind: 'boss' | 'walk' | 'fly'; color: string; label: string; route: SolvedEnemyRoute }> = [];
    if (showBoss) {
      overview.bossRoutes.forEach((route, i) => items.push({ key: `boss-${i}`, kind: 'boss', color: '#fbbf24', label: route.label, route }));
    }
    if (showWalk) {
      overview.walkRoutes.forEach((route, i) => {
        const suffix = overview.walkRoutes.length > 1 ? ` #${i + 1}` : '';
        items.push({ key: `walk-${i}`, kind: 'walk', color: '#fb7185', label: `${route.label}${suffix}${route.teleports?.length ? ' · 含传送' : ''}`, route });
      });
    }
    if (showFly) {
      overview.flyRoutes.forEach((route, i) => {
        const suffix = overview.flyRoutes.length > 1 ? ` #${i + 1}` : '';
        items.push({ key: `fly-${i}`, kind: 'fly', color: '#38bdf8', label: `${route.label}${suffix}${route.teleports?.length ? ' · 含传送' : ''}`, route });
      });
    }
    return items;
  }, [overview, showBoss, showWalk, showFly]);
  const hoveredRouteItem = hasRouteHover ? routeItems.find((r) => r.key === hoveredRouteKey) ?? null : null;

  const renderRouteList = (
    list: SolvedEnemyRoute[],
    color: string,
    opts: { dashed?: boolean; width: number; keyPrefix: string; alpha: number; drawTele?: boolean; isBoss?: boolean; interactive?: boolean },
  ) =>
    list.map((rt, idx) => {
      const rKey = `${opts.keyPrefix}-${idx}`;
      const isFocused = !hasHighlight && hoveredRouteKey === rKey;
      const effAlpha = isFocused ? 1 : opts.alpha;
      const effWidth = isFocused ? opts.width + 1.8 : opts.width;
      const hoverProps =
        opts.interactive && !compact && !hasHighlight
          ? {
              style: { cursor: 'pointer', pointerEvents: 'stroke' as const },
              onMouseEnter: () => setHoveredRouteKey(rKey),
              onMouseLeave: () => setHoveredRouteKey((prev) => (prev === rKey ? null : prev)),
            }
          : undefined;
      return (
      <g key={rKey} opacity={effAlpha}>
        {opts.drawTele &&
          showTeleports &&
          rt.teleports?.map((tp, ti) => {
            const a = toCoord(tp.from);
            const b = toCoord(tp.to);
            return (
              <g key={`tp-${ti}`}>
                <line
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  stroke="#c084fc"
                  strokeWidth={2.8 * strokeScale}
                  strokeDasharray="6 6"
                  opacity={isFocused ? 0.96 : 0.72}
                />
                <circle cx={a.x} cy={a.y} r={5.5 * strokeScale} fill="#3b0764" stroke="#d8b4fe" strokeWidth={2} />
                <circle cx={b.x} cy={b.y} r={5.5 * strokeScale} fill="#c084fc" stroke="#090d14" strokeWidth={2} />
              </g>
            );
          })}
        {rt.segments.map((seg, si) => {
          if (seg.length < 2) return null;
          const coords = seg.map(toCoord);
          const pts = coords.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
          const start = coords[0];
          const end = coords[coords.length - 1];
          return (
            <g key={`seg-${si}`}>
              <polyline
                points={pts}
                fill="none"
                stroke="rgba(6, 9, 15, 0.88)"
                strokeWidth={(effWidth + 5) * strokeScale}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <polyline
                points={pts}
                fill="none"
                stroke={color}
                strokeWidth={effWidth * strokeScale}
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray={opts.dashed ? '12 9' : undefined}
              />
              {hoverProps && (
                <polyline
                  points={pts}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={22 * strokeScale}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  {...hoverProps}
                />
              )}
              {opts.isBoss && (
                <polyline
                  points={pts}
                  fill="none"
                  stroke="#fffbeb"
                  strokeWidth={2.2 * strokeScale}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeDasharray="8 12"
                  opacity="0.9"
                />
              )}
              {coords.slice(0, -1).map((p, pi) => {
                const tri = chevronPolygon(p.x, p.y, coords[pi + 1].x, coords[pi + 1].y, (opts.isBoss ? 8.5 : 6.5) * strokeScale);
                if (!tri) return null;
                return <polygon key={`ar-${pi}`} points={tri} fill="#ffffff" stroke="rgba(0,0,0,0.9)" strokeWidth={1.6} />;
              })}
              <circle cx={start.x} cy={start.y} r={(opts.isBoss ? 8 : 5.5) * strokeScale} fill="#0b0f16" stroke={color} strokeWidth={3} />
              <circle cx={end.x} cy={end.y} r={(opts.isBoss ? 8.5 : 6) * strokeScale} fill={color} stroke="#0b0f16" strokeWidth={2} />
            </g>
          );
        })}
        {rt.spot && (() => {
          const sp = toCoord(rt.spot);
          return (
            <g
              style={opts.interactive && !compact && !hasHighlight ? { cursor: 'pointer', pointerEvents: 'all' } : undefined}
              onMouseEnter={opts.interactive && !compact && !hasHighlight ? () => setHoveredRouteKey(rKey) : undefined}
              onMouseLeave={opts.interactive && !compact && !hasHighlight ? () => setHoveredRouteKey((prev) => (prev === rKey ? null : prev)) : undefined}
            >
              <circle cx={sp.x} cy={sp.y} r={22 * strokeScale} fill="rgba(251, 191, 36, 0.2)" stroke="#fbbf24" strokeWidth={3 * strokeScale} strokeDasharray="6 4" />
              <circle cx={sp.x} cy={sp.y} r={11 * strokeScale} fill="#fbbf24" stroke="#0b0f16" strokeWidth={3 * strokeScale} />
              <text
                x={sp.x}
                y={sp.y + 4 * strokeScale}
                textAnchor="middle"
                fontSize={11 * strokeScale}
                fontWeight="800"
                fill="#0b0f16"
              >
                首
              </text>
            </g>
          );
        })()}
      </g>
      );
    });

  const imgUrl =
    crop && terrainBundle
      ? `${assetsBase}/maps/tunlab/maps/${terrainBundle.no}-boss.webp`
      : null;

  const isMovingBoss = Boolean(overview?.bossRoutes.some((r) => r.segments.length > 0));
  const bossBehaviorText = overview
    ? isMovingBoss
      ? '巡逻移动型（绕场巡逻后进蓝门）'
      : '中路驻守型（驻守中线 · 伴随波次分路攻门）'
    : '暂无当前首领路线数据';

  const pickRoundTab = (r: 14 | 15) => {
    setSelectedRound(r);
    const id =
      r === 14
        ? (liveBoss?.round === 14 ? liveBoss.id : plannedNormal?.id) ?? catalog.find((c) => c.round === 14)?.id ?? null
        : (liveBoss?.round === 15 ? liveBoss.id : plannedHidden?.id) ?? catalog.find((c) => c.round === 15)?.id ?? null;
    setSelectedBossId(id);
  };

  const hasBothPlanned = Boolean(plannedNormal?.id && plannedHidden?.id);

  // 关键地标（蓝门、中路刷怪/传送点）
  const blueGates: RoutePoint[] = isSolo ? [{ row: 2, col: 2 }] : [{ row: 2, col: 2 }, { row: 2, col: 18 }];
  const teleIns: RoutePoint[] = isSolo ? [{ row: 1, col: 3 }] : [{ row: 1, col: 3 }, { row: 1, col: 17 }];

  const chipStyle = (active: boolean, activeBorder = '#38bdf8', activeColor = '#e0f2fe', activeBg = 'rgba(56,189,248,0.18)') => ({
    padding: compact ? '2px 6px' : '3px 8px',
    fontSize: compact ? '10.5px' : '11.5px',
    fontWeight: 600,
    lineHeight: 1.35,
    borderRadius: '4px',
    border: `1px solid ${active ? activeBorder : 'rgba(148,163,184,0.28)'}`,
    color: active ? activeColor : '#94a3b8',
    background: active ? activeBg : 'rgba(15,23,42,0.68)',
    cursor: 'pointer',
    whiteSpace: 'nowrap' as const,
  });

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: compact ? '6px' : '10px' }}>
      {/* 顶行：首领信息 + 回合/放大/R14 战报操作 */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
          {overview?.bossEnemyId && (
            <img
              src={enemyIconUrl(assetsBase, overview.bossEnemyId)}
              alt={overview.bossName}
              style={{
                width: compact ? '22px' : '28px',
                height: compact ? '22px' : '28px',
                borderRadius: '4px',
                border: '1.5px solid #fbbf24',
                objectFit: 'cover',
                flexShrink: 0,
              }}
              onError={(e) => handleEnemyIconError(e.currentTarget as HTMLImageElement, assetsBase, overview.bossEnemyId)}
            />
          )}
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: compact ? '12px' : '14px', fontWeight: 700, color: '#fde68a' }}>
                R{overview?.round ?? selectedRound} {overview?.bossName || '首领路线'}
              </span>
              {terrainBundle?.no && (
                <span class="mono" style={{ fontSize: '10.5px', color: '#94a3b8' }}>
                  {terrainBundle.no.toUpperCase()} · {isSolo ? '单人' : '联机'}
                </span>
              )}
            </div>
            {!compact && (
              <div style={{ fontSize: '11.5px', color: '#cbd5e1', marginTop: '1px' }}>
                {bossBehaviorText}
                {overview && (
                  <span style={{ color: '#94a3b8' }}>
                    {' '}· 地面 {overview.walkRoutes.length} 路 / 飞行 {overview.flyRoutes.length} 路
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
          {(hasBothPlanned || allowCatalogSwitch) && (
            <>
              <button
                type="button"
                data-direct-click="1"
                class="ov-btn-direct"
                style={chipStyle(selectedRound === 14, '#fbbf24', '#fde68a', 'rgba(251,191,36,0.18)')}
                onClick={() => pickRoundTab(14)}
                title={plannedNormal ? `查看 R14 首领：${plannedNormal.name}` : '查看 R14 常规首领路线'}
              >
                R14
              </button>
              <button
                type="button"
                data-direct-click="1"
                class="ov-btn-direct"
                style={chipStyle(selectedRound === 15, '#c084fc', '#f3e8ff', 'rgba(192,132,252,0.2)')}
                onClick={() => pickRoundTab(15)}
                title={plannedHidden ? `查看 R15 隐秘首领：${plannedHidden.name}` : '查看 R15 隐秘首领路线'}
              >
                R15
              </button>
            </>
          )}
          {hasR14Recap && onOpenR14Recap && (
            <button
              type="button"
              data-direct-click="1"
              class="ov-btn-direct"
              style={chipStyle(false)}
              title="切回查看 R14 Boss 伤害战报（免解锁直点）"
              onClick={onOpenR14Recap}
            >
              R14战报
            </button>
          )}
          {compact && onExpand && overview && (
            <button
              type="button"
              data-direct-click="1"
              class="ov-btn-direct"
              style={chipStyle(false)}
              title="打开大图查看完整首领路线与全部 Boss 图鉴"
              onClick={() => onExpand({ round: overview.round, bossId: overview.bossId })}
            >
              放大↗
            </button>
          )}
        </div>
      </div>

      {/* 大图模式：允许自由切换全部 16 个 Boss 与单人/联机 */}
      {allowCatalogSwitch && catalog.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '5px' }}>
          <select
            data-direct-click="1"
            value={overview?.bossId ?? selectedBossId ?? ''}
            onChange={(e) => {
              const id = (e.target as HTMLSelectElement).value;
              const hit = catalog.find((c) => c.id === id);
              if (hit) {
                setSelectedRound(hit.round);
                setSelectedBossId(hit.id);
              }
            }}
            style={{
              background: 'rgba(15, 23, 42, 0.92)',
              color: '#f8fafc',
              border: '1px solid rgba(148, 163, 184, 0.35)',
              borderRadius: '4px',
              padding: '3px 8px',
              fontSize: '12px',
              cursor: 'pointer',
            }}
          >
            {catalog.map((b) => {
              const isPlanned = b.id === plannedNormal?.id || b.id === plannedHidden?.id;
              return (
                <option key={b.id} value={b.id}>
                  R{b.round} {b.name}{isPlanned ? ' ★本局' : ''}
                </option>
              );
            })}
          </select>
          <button
            type="button"
            data-direct-click="1"
            class="ov-btn-direct"
            style={chipStyle(!isSolo)}
            onClick={() => setSoloOverride(false)}
          >
            联机双半场
          </button>
          <button
            type="button"
            data-direct-click="1"
            class="ov-btn-direct"
            style={chipStyle(isSolo)}
            onClick={() => setSoloOverride(true)}
          >
            单人半场
          </button>
        </div>
      )}

      {/* 路线滤镜与视角切换条 */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px', flexWrap: 'wrap' }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
          <button
            type="button"
            data-direct-click="1"
            class="ov-btn-direct"
            style={chipStyle(showBoss, '#fbbf24', '#fde68a', 'rgba(251,191,36,0.16)')}
            onClick={() => setShowBoss((v) => !v)}
          >
            ● 首领
          </button>
          <button
            type="button"
            data-direct-click="1"
            class="ov-btn-direct"
            style={chipStyle(showWalk, '#fb7185', '#fda4af', 'rgba(251,113,133,0.16)')}
            onClick={() => setShowWalk((v) => !v)}
          >
            ━ 地面({overview?.walkRoutes.length ?? 0})
          </button>
          <button
            type="button"
            data-direct-click="1"
            class="ov-btn-direct"
            style={chipStyle(showFly, '#38bdf8', '#7dd3fc', 'rgba(56,189,248,0.16)')}
            onClick={() => setShowFly((v) => !v)}
          >
            ┄ 飞行({overview?.flyRoutes.length ?? 0})
          </button>
          {!compact && (
            <button
              type="button"
              data-direct-click="1"
              class="ov-btn-direct"
              style={chipStyle(showTeleports, '#c084fc', '#e9d5ff', 'rgba(192,132,252,0.16)')}
              onClick={() => setShowTeleports((v) => !v)}
            >
              ⇢ 传送
            </button>
          )}
          {overlayUnits.length > 0 && (
            <button
              type="button"
              data-direct-click="1"
              class="ov-btn-direct"
              style={chipStyle(showUnits, '#34d399', '#d1fae5', 'rgba(52,211,153,0.18)')}
              onClick={() => setShowUnits((v) => !v)}
              title="在 Boss 地形图上叠加显示当前棋盘站位与干员朝向"
            >
              站位({overlayUnits.length})
            </button>
          )}
        </div>

        {!isSolo && (
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
            {([
              ['full', '全图'],
              ['left', '左半'],
              ['right', '右半'],
            ] as Array<[ViewSide, string]>).map(([s, lbl]) => (
              <button
                key={s}
                type="button"
                data-direct-click="1"
                class="ov-btn-direct"
                style={chipStyle(effectiveSide === s)}
                onClick={() => setViewSide(s)}
              >
                {lbl}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Boss 地图画布（真实地形底图精准裁剪 + 高对比 SVG 路径层） */}
      <div
        style={{
          position: 'relative',
          width: '100%',
          aspectRatio: `${vbW} / ${vbH}`,
          borderRadius: '6px',
          overflow: 'hidden',
          background: '#0b1019',
          border: '1px solid rgba(148, 163, 184, 0.26)',
        }}
      >
        {imgUrl && crop && terrainBundle ? (
          <img
            src={imgUrl}
            alt="Boss 地形图"
            draggable={false}
            style={{
              position: 'absolute',
              left: `${(-crop.left / crop.width) * 100}%`,
              top: `${(-crop.top / crop.height) * 100}%`,
              width: `${(terrainBundle.image.w / crop.width) * 100}%`,
              height: `${(terrainBundle.image.h / crop.height) * 100}%`,
              maxWidth: 'none',
              userSelect: 'none',
              pointerEvents: 'none',
              filter: 'brightness(0.84) contrast(1.06)',
            }}
          />
        ) : (
          /* 无底图时清晰回退战术网格 */
          <svg
            viewBox={`0 0 ${vbW} ${vbH}`}
            preserveAspectRatio="none"
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
          >
            {Array.from({ length: numRows }, (_, ri) =>
              Array.from({ length: numCols }, (_, ci) => {
                const row = ROW_MAX - ri;
                const col = colMin + ci;
                const cw = vbW / numCols;
                const ch = vbH / numRows;
                const isMid = col >= 9 && col <= 11 && row >= 3 && row <= 5;
                const isBlue = row === 2 && (col === 2 || col === 18);
                const isTeleIn = row === 1 && (col === 3 || col === 17);
                const fill = isBlue
                  ? 'rgba(56, 189, 248, 0.25)'
                  : isTeleIn
                    ? 'rgba(192, 132, 252, 0.22)'
                    : isMid
                      ? 'rgba(251, 191, 36, 0.14)'
                      : row === 1
                        ? 'rgba(15, 23, 42, 0.85)'
                        : 'rgba(30, 41, 59, 0.55)';
                return (
                  <rect
                    key={`${row}-${col}`}
                    x={ci * cw + 1}
                    y={ri * ch + 1}
                    width={cw - 2}
                    height={ch - 2}
                    fill={fill}
                    stroke="rgba(148, 163, 184, 0.18)"
                    strokeWidth={1}
                  />
                );
              }),
            )}
          </svg>
        )}

        {/* SVG 攻击范围高亮层（底图之上、路线层之下） */}
        {hoveredRangeInfo && hoveredRangeInfo.tiles.length > 0 && (() => {
          const tileW = crop ? (crop.cellW / crop.width) * vbW : vbW / numCols;
          const tileH = crop ? (crop.cellH / crop.height) * vbH : vbH / numRows;
          const fill = hoveredRangeInfo.canHitFly ? 'rgba(56, 189, 248, 0.28)' : 'rgba(52, 211, 153, 0.28)';
          const stroke = hoveredRangeInfo.canHitFly ? '#38bdf8' : '#34d399';
          return (
            <svg
              viewBox={`0 0 ${vbW} ${vbH}`}
              preserveAspectRatio="none"
              style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}
            >
              {hoveredRangeInfo.tiles.map((pt) => {
                const c = toCoord(pt);
                const pad = 1.5;
                const cellFill = pt.hitBoss
                  ? 'rgba(251, 191, 36, 0.36)'
                  : pt.hitPath
                    ? (hoveredRangeInfo.canHitFly ? 'rgba(56, 189, 248, 0.42)' : 'rgba(52, 211, 153, 0.42)')
                    : fill;
                const cellStroke = pt.hitBoss ? '#fde68a' : stroke;
                return (
                  <rect
                    key={`rng-${pt.row}-${pt.col}`}
                    x={(c.x - tileW / 2 + pad).toFixed(1)}
                    y={(c.y - tileH / 2 + pad).toFixed(1)}
                    width={Math.max(2, tileW - pad * 2).toFixed(1)}
                    height={Math.max(2, tileH - pad * 2).toFixed(1)}
                    rx={3}
                    fill={cellFill}
                    stroke={cellStroke}
                    strokeWidth={pt.hitPath ? 2.6 : 1.8}
                    strokeDasharray={hoveredRangeInfo.canHitFly ? undefined : '6 3'}
                  />
                );
              })}
            </svg>
          );
        })()}

        {/* SVG 路线叠加层 */}
        <svg
          viewBox={`0 0 ${vbW} ${vbH}`}
          preserveAspectRatio="none"
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            pointerEvents: !compact && !hasHighlight ? 'visiblePainted' : 'none',
          }}
        >
          {/* 蓝门 / 传送入口地标 */}
          {blueGates.map((g, i) => {
            if (g.col < colMin || g.col > colMax) return null;
            const p = toCoord(g);
            return (
              <g key={`bg-${i}`}>
                <rect
                  x={p.x - 10 * strokeScale}
                  y={p.y - 10 * strokeScale}
                  width={20 * strokeScale}
                  height={20 * strokeScale}
                  rx={4}
                  fill="rgba(14, 165, 233, 0.35)"
                  stroke="#38bdf8"
                  strokeWidth={2.2}
                />
                <text x={p.x} y={p.y + 4 * strokeScale} textAnchor="middle" fontSize={10 * strokeScale} fontWeight="800" fill="#e0f2fe">
                  蓝
                </text>
              </g>
            );
          })}
          {teleIns.map((g, i) => {
            if (g.col < colMin || g.col > colMax) return null;
            const p = toCoord(g);
            return (
              <g key={`ti-${i}`} opacity="0.85">
                <circle cx={p.x} cy={p.y} r={8.5 * strokeScale} fill="rgba(88, 28, 135, 0.65)" stroke="#d8b4fe" strokeWidth={1.8} />
                <text x={p.x} y={p.y + 3.5 * strokeScale} textAnchor="middle" fontSize={9.5 * strokeScale} fontWeight="800" fill="#f3e8ff">
                  传
                </text>
              </g>
            );
          })}

          {/* 伴随地面怪路线 */}
          {overview && showWalk && renderRouteList(overview.walkRoutes, '#fb7185', { width: 4.5, keyPrefix: 'walk', alpha: bgAlpha, drawTele: true, interactive: true })}
          {/* 伴随飞行怪路线 */}
          {overview && showFly && renderRouteList(overview.flyRoutes, '#38bdf8', { dashed: true, width: 4, keyPrefix: 'fly', alpha: bgAlpha, drawTele: true, interactive: true })}
          {/* Boss 本体路线（置顶金色高亮） */}
          {overview && showBoss && renderRouteList(overview.bossRoutes, '#fbbf24', { width: 6.2, keyPrefix: 'boss', alpha: hasHighlight ? 0.35 : hasRouteHover ? 0.28 : 0.98, isBoss: true, interactive: true })}

          {/* 悬停具体伴随怪时的专属高亮路线 */}
          {hasHighlight &&
            renderRouteList(
              highlightRoutes!,
              highlightRoutes![0].isBoss ? '#fbbf24' : highlightRoutes![0].motion === 'fly' ? '#22d3ee' : '#ff3b5c',
              {
                dashed: highlightRoutes![0].motion === 'fly',
                width: 6.5,
                keyPrefix: 'hl',
                alpha: 1,
                drawTele: true,
                isBoss: Boolean(highlightRoutes![0].isBoss),
              },
            )}
        </svg>

        {/* 我方/双人当前站位叠加层（置于路径层之上，外层穿透仅头像响应悬停以高亮真实攻击范围） */}
        {showUnits && overlayUnits.length > 0 && (
          <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
            {overlayUnits.map((u) => {
              if (u.row < ROW_MIN || u.row > ROW_MAX || u.col < colMin || u.col > colMax) return null;
              const uKey = `${u.seat ?? 's'}-${u.id}`;
              const isUnitHovered = hoveredUnitKey === uKey;
              const p = toCoord({ row: u.row, col: u.col });
              const sizePx = compact ? 18 : 26;
              const borderColor = isUnitHovered ? '#f8fafc' : u.star ? '#fbbf24' : u.teammate ? '#34d399' : '#38bdf8';
              const arrowPos =
                u.dn === 0
                  ? { left: '50%', top: '-4px', transform: 'translate(-50%, 0) rotate(-90deg)' }
                  : u.dn === 2
                    ? { left: '50%', bottom: '-4px', transform: 'translate(-50%, 0) rotate(90deg)' }
                    : u.dn === 3
                      ? { left: '-4px', top: '50%', transform: 'translate(0, -50%) rotate(180deg)' }
                      : { right: '-4px', top: '50%', transform: 'translate(0, -50%)' };
              const rangeEntry = operatorRanges?.[String(u.chess)] ?? (u.av ? operatorRanges?.[u.av] : undefined);
              const rangeHint = rangeEntry ? ` · 悬停看攻击范围(${rangeEntry.canHitFly ? '可对空' : '仅对地'})` : '';
              return (
                <div
                  key={uKey}
                  data-direct-click={!compact ? '1' : undefined}
                  title={`${u.name}${u.star ? '★' : ''}${u.teammate && u.seat != null ? `（队友 ${u.seat}P）` : '（我方）'} · 朝向 ${dirLabel(u.dn)}${rangeHint}`}
                  onMouseEnter={!compact ? () => setHoveredUnitKey(uKey) : undefined}
                  onMouseLeave={!compact ? () => setHoveredUnitKey((prev) => (prev === uKey ? null : prev)) : undefined}
                  style={{
                    position: 'absolute',
                    left: `${(p.x / vbW) * 100}%`,
                    top: `${(p.y / vbH) * 100}%`,
                    width: `${sizePx}px`,
                    height: `${sizePx}px`,
                    transform: isUnitHovered ? 'translate(-50%, -50%) scale(1.12)' : 'translate(-50%, -50%)',
                    borderRadius: '4px',
                    border: `${isUnitHovered ? 2 : 1.5}px solid ${borderColor}`,
                    background: 'rgba(15, 23, 42, 0.85)',
                    boxShadow: isUnitHovered ? '0 0 10px rgba(56,189,248,0.8)' : '0 1px 4px rgba(0,0,0,0.65)',
                    opacity: isUnitHovered ? 1 : (hasHighlight || hasRouteHover || hoveredUnitKey ? 0.55 : 0.9),
                    pointerEvents: compact ? 'none' : 'auto',
                    cursor: compact ? undefined : 'pointer',
                    transition: 'transform 120ms ease, opacity 120ms ease',
                  }}
                >
                  {u.av ? (
                    <img
                      src={`${assetsBase}/operator-avatars/${encodeURIComponent(u.av)}.png`}
                      alt={u.name}
                      draggable={false}
                      style={{ width: '100%', height: '100%', borderRadius: '3px', objectFit: 'cover', display: 'block' }}
                      onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }}
                    />
                  ) : null}
                  <span
                    style={{
                      position: 'absolute',
                      width: 0,
                      height: 0,
                      borderTop: '4px solid transparent',
                      borderBottom: '4px solid transparent',
                      borderLeft: `6px solid ${borderColor}`,
                      pointerEvents: 'none',
                      ...arrowPos,
                    }}
                  />
                </div>
              );
            })}
          </div>
        )}

        {/* 左下角简明图例/悬停提示 */}
        <div
          style={{
            position: 'absolute',
            left: '6px',
            bottom: '5px',
            background: 'rgba(8, 12, 20, 0.78)',
            border: '1px solid rgba(148, 163, 184, 0.25)',
            borderRadius: '4px',
            padding: '2px 7px',
            fontSize: '10.5px',
            color: '#e2e8f0',
            pointerEvents: 'none',
            maxWidth: '94%',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {hoveredRangeInfo
            ? (() => {
                const cov: string[] = [];
                if (hoveredRangeInfo.hitBossCount > 0) cov.push(`首领 ${hoveredRangeInfo.hitBossCount} 格`);
                if (hoveredRangeInfo.hitWalkCount > 0) cov.push(`地面 ${hoveredRangeInfo.hitWalkCount} 格`);
                if (hoveredRangeInfo.hitFlyCount > 0) cov.push(`飞行 ${hoveredRangeInfo.hitFlyCount} 格`);
                const covText = cov.length ? `覆盖 ${cov.join(' / ')}` : '未覆盖当前可见路径';
                return `「${hoveredRangeInfo.unit.name}${hoveredRangeInfo.unit.star ? '★' : ''}」射程 ${hoveredRangeInfo.tiles.length}/${hoveredRangeInfo.totalCells} 格（${hoveredRangeInfo.canHitFly ? '可对空' : '仅对地'}）· ${covText}`;
              })()
            : hasHighlight
              ? highlightRoutes!.map((r) => r.label).join(' / ')
              : hoveredRouteItem
                ? hoveredRouteItem.label
                : compact
                  ? bossBehaviorText
                  : '悬停干员看攻击范围 · 悬停线路单独高亮 · 蓝=蓝门 · 传=传送口 · 金=首领'}
        </div>
      </div>

      {/* 大图模式可交互路线列表（悬停单条路线即时淡化其余） */}
      {!compact && routeItems.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
          {routeItems.map((it) => {
            const active = hoveredRouteKey === it.key;
            return (
              <span
                key={it.key}
                data-direct-click="1"
                onMouseEnter={() => setHoveredRouteKey(it.key)}
                onMouseLeave={() => setHoveredRouteKey((prev) => (prev === it.key ? null : prev))}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                  padding: '2px 7px',
                  fontSize: '11px',
                  borderRadius: '4px',
                  cursor: 'pointer',
                  border: `1px solid ${active ? it.color : 'rgba(148,163,184,0.24)'}`,
                  background: active ? 'rgba(30, 41, 59, 0.92)' : 'rgba(15, 23, 42, 0.65)',
                  color: active ? '#f8fafc' : '#cbd5e1',
                }}
              >
                <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: it.color, flexShrink: 0 }} />
                {it.label}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}
