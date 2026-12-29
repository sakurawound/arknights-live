import type { SimViewState, ViewState } from '@shared/types';

type SimResult = NonNullable<SimViewState['result']>;

export interface SimDeltaBadge {
  text: string;
  tone: 'good' | 'bad';
  title: string;
}

export interface SimDeltaSnap {
  meanLeaks: number;
  clearProb: number;
  allCollectProb: number | null;
}

export interface BossDeltaSnap {
  meanDamage: number;
  kills: number;
  seeds: number;
}

function boardPartSig(board: ViewState['board'] | undefined): string {
  if (!board?.length) return '';
  return [...board]
    .sort((a, b) => a.id - b.id)
    .map((u) => {
      const eq = Array.isArray(u.eq) ? u.eq.join(',') : '';
      return `${u.id}:${u.c}:${u.x}:${u.y}:${u.dn}:${eq}`;
    })
    .join(';');
}

function covenantPartSig(covs: ViewState['covenants'] | undefined): string {
  if (!covs?.length) return '';
  return covs
    .filter((c) => c.active)
    .map((c) => `${c.id}:${c.count}:${c.stackCount ?? ''}`)
    .sort()
    .join(';');
}

/**
 * 计算影响战斗结果的轻量站位签名（排除金币/刷新/商店抖动，确保同摆法点 ↻ 追加采样不误判为换位）。
 */
export function computeBoardLineupSig(state: ViewState, seat: number | null): string {
  const mySeat = state.mySeat ?? null;
  if (seat == null || seat === mySeat) {
    return `self|${boardPartSig(state.board)}|${covenantPartSig(state.covenants)}`;
  }
  const p = state.players?.find((x) => x.seat === seat);
  return `p${seat}|${boardPartSig(p?.board)}|${covenantPartSig(p?.covenants)}`;
}

/**
 * 计算 Boss 战（含双人组队友站位与朝向）的轻量阵容签名。
 */
export function computeBossLineupSig(state: ViewState, round: number, seat: number | null): string {
  const mySeat = state.mySeat ?? null;
  const targetSeat = seat ?? mySeat;
  const grp =
    state.boss?.round === round && state.boss.groups?.length
      ? state.boss.groups.find((g) => targetSeat != null && g.seats.includes(targetSeat)) ?? state.boss.groups[0]
      : null;
  if (grp && grp.seats.length >= 2) {
    const parts = [...grp.seats]
      .sort((a, b) => a - b)
      .map((s) => computeBoardLineupSig(state, s));
    return `grp:${parts.join('||')}`;
  }
  return computeBoardLineupSig(state, targetSeat);
}

function fmtWanCompact(val: number): string {
  const abs = Math.abs(val);
  if (abs >= 100_000) return `${(abs / 10_000).toFixed(0)}万`;
  if (abs >= 10_000) return `${(abs / 10_000).toFixed(1)}万`;
  return String(Math.round(abs));
}

function fmtLeak(v: number): string {
  const r = Math.round(v * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

export function simSnapOf(res: SimResult): SimDeltaSnap {
  return {
    meanLeaks: res.meanLeaks,
    clearProb: res.clearProb,
    allCollectProb: res.bountySummary ? res.bountySummary.allCollectProb : null,
  };
}

export function formatSimDelta(prev: SimDeltaSnap | null, cur: SimDeltaSnap): SimDeltaBadge | null {
  if (!prev) return null;
  const leakDiff = cur.meanLeaks - prev.meanLeaks;
  if (Math.abs(leakDiff) >= 0.05) {
    if (cur.meanLeaks === 0 && prev.meanLeaks > 0) {
      return {
        text: `原漏${fmtLeak(prev.meanLeaks)}`,
        tone: 'good',
        title: `对比上一套站位：均漏 ${fmtLeak(prev.meanLeaks)} → 0 漏`,
      };
    }
    if (leakDiff < 0) {
      return {
        text: `↓${fmtLeak(leakDiff)}`,
        tone: 'good',
        title: `对比上一套站位：均漏 ${fmtLeak(prev.meanLeaks)} → ${fmtLeak(cur.meanLeaks)}`,
      };
    }
    return {
      text: `↑+${fmtLeak(leakDiff)}`,
      tone: 'bad',
      title: `对比上一套站位：均漏 ${fmtLeak(prev.meanLeaks)} → ${fmtLeak(cur.meanLeaks)}`,
    };
  }
  if (prev.allCollectProb != null && cur.allCollectProb != null) {
    const bpDiff = cur.allCollectProb - prev.allCollectProb;
    if (Math.abs(bpDiff) >= 0.05) {
      const pct = Math.round(Math.abs(bpDiff) * 100);
      return bpDiff > 0
        ? {
            text: `悬赏+${pct}%`,
            tone: 'good',
            title: `对比上一套站位：全收概率 ${Math.round(prev.allCollectProb * 100)}% → ${Math.round(cur.allCollectProb * 100)}%`,
          }
        : {
            text: `悬赏-${pct}%`,
            tone: 'bad',
            title: `对比上一套站位：全收概率 ${Math.round(prev.allCollectProb * 100)}% → ${Math.round(cur.allCollectProb * 100)}%`,
          };
    }
  }
  return null;
}

export function bossSnapOf(boss: NonNullable<SimViewState['boss']>): BossDeltaSnap {
  return {
    meanDamage: boss.meanDamage,
    kills: boss.kills,
    seeds: boss.seeds,
  };
}

export interface DeltaTrackerState<TSnap, TPayload> {
  contextKey: string;
  lastPayload: TPayload;
  current: { sig: string; snap: TSnap };
  previous: TSnap | null;
}

/**
 * 仅在新推演结果对象引用真正到达时推进对比状态：
 * - 防抖窗口内（state 已换成新站位，但 sim 仍停留旧 ready 结果引用）直接保持不变，绝不把旧结果误绑到新站位；
 * - 同站位追加采样（新结果引用到达，但 lineupSig 未变）静默刷新当前基准，保留 previous 不丢；
 * - 真正换位并完成推演（新结果引用到达且 lineupSig 变化）将旧 current 推入 previous，精准显示 Δ。
 */
export function advanceDeltaTracker<TSnap, TPayload>(
  prev: DeltaTrackerState<TSnap, TPayload> | null,
  contextKey: string,
  payload: TPayload,
  sig: string,
  snap: TSnap,
): DeltaTrackerState<TSnap, TPayload> {
  if (!prev || prev.contextKey !== contextKey) {
    return { contextKey, lastPayload: payload, current: { sig, snap }, previous: null };
  }
  if (prev.lastPayload === payload) {
    return prev;
  }
  if (prev.current.sig !== sig) {
    return { contextKey, lastPayload: payload, current: { sig, snap }, previous: prev.current.snap };
  }
  return { ...prev, lastPayload: payload, current: { sig, snap } };
}

export function formatBossDelta(prev: BossDeltaSnap | null, cur: BossDeltaSnap): SimDeltaBadge | null {
  if (!prev) return null;
  const diff = cur.meanDamage - prev.meanDamage;
  const prevKill = prev.kills > 0 && prev.kills === prev.seeds;
  const curKill = cur.kills > 0 && cur.kills === cur.seeds;
  const killFlipped = prevKill !== curKill;
  if (!killFlipped && Math.abs(diff) < 50_000) return null;
  const sign = diff >= 0 ? '+' : '-';
  const dmgPart = Math.abs(diff) >= 50_000 ? `${sign}${fmtWanCompact(diff)}` : '';
  const killPart = killFlipped ? (curKill ? ' 斩杀↑' : ' 未斩↓') : (diff >= 0 ? ' ↑' : ' ↓');
  const good = killFlipped ? curKill : diff >= 0;
  return {
    text: `${dmgPart}${killPart}`.trim(),
    tone: good ? 'good' : 'bad',
    title: `对比上一套站位：场均 ${fmtWanCompact(prev.meanDamage)} → ${fmtWanCompact(cur.meanDamage)}（${diff >= 0 ? '+' : '-'}${fmtWanCompact(diff)}）`,
  };
}
