// Adapted from AutoMix's transition scheduler (https://github.com/heydavidf/automix),
// Copyright (C) 2026 David Finnegan. AGPL-3.0-only: see ../LICENSE and ../NOTICE.md.
//
// BitChord: the mix is planned by planner.ts (which style, where, how long)
// and played by the style interpreter (styles.ts). This file puts a plan on
// the Web Audio clock: the incoming deck's start and rate, the outgoing
// deck's stop, the style's automation, the cleanup and the rate glide back.

import type { TrackAnalysis } from '../analysis/types';
import type { Deck } from './deck';
import { planTransition, type MixPlan } from './planner';
import { renderStyle, STYLES, type StyleId } from './styles';

export { MIN_GRID_CONFIDENCE, stretchAllowed, effectiveBlendBars } from './planner';

export interface TransitionRequest {
  from: Deck;
  to: Deck;
  fromAnalysis: TrackAnalysis;
  toAnalysis: TrackAnalysis;
  /** Both analyses are real (not stubs). */
  haveAnalysis: boolean;
  /** The longest blend, in bars of the outgoing track. */
  bars: number;
  /** Set for a gapless join whatever the analysis says. */
  seamReason?: string | null;
}

export interface TransitionPlan {
  /** AudioContext time the blend starts. */
  t0: number;
  /** Blend duration in seconds (output time). */
  durationSec: number;
  /** Incoming track position when it starts. */
  mixInTrackTime: number;
  /** Outgoing track position at t0. */
  mixOutTrackTime: number;
  /** Seconds after t0 the incoming track starts. */
  inStartDelaySec: number;
  /** Rate the incoming deck plays at during the blend. */
  rate: number;
  /** True when the plan is a plain crossfade for want of analysis or a grid. */
  fallback: boolean;
  style: StyleId;
  styleName: string;
  /** The strategy that chose the style, and why (and any substitution), for stats for nerds. */
  strategy: string;
  reason: string | null;
  bars: number | null;
  /** Where the bass changes hands (0..1 of the blend), or null. */
  bassSwapAt: number | null;
  /** On the outgoing song's beat grid (draw its beats). */
  onGrid: boolean;
}

/** The plan as the snapshot and the overview see it, before or once it is on the clock. */
export function describePlan(mix: MixPlan, t0: number): TransitionPlan {
  const style = STYLES[mix.style];
  const d = mix.decision;
  return {
    t0,
    durationSec: mix.durationSec,
    mixInTrackTime: mix.mixInTrackTime,
    mixOutTrackTime: mix.mixOutTrackTime,
    inStartDelaySec: mix.inStartDelaySec,
    rate: mix.rate,
    fallback: d.strategy === 'fallback',
    style: mix.style,
    styleName: style.name,
    strategy: d.strategy,
    reason: d.substitute ? `${d.why}; ${d.substitute}` : d.why,
    bars: mix.bars,
    bassSwapAt: mix.bassSwapAt,
    onGrid: style.onGrid,
  };
}

/** Plans the mix for the two decks as they are now and schedules it. */
export function scheduleTransition(req: TransitionRequest): TransitionPlan {
  const { from, to, fromAnalysis, toAnalysis, haveAnalysis, bars, seamReason } = req;
  const ctx = from.ctx;
  const now = ctx.currentTime;
  const earliest = now + Math.max(from.scheduleAhead, to.scheduleAhead) + 0.1;
  const fromPos = from.expectedTrackTime ?? 0;
  const outRate = from.timeline.rateAt(now) || 1;
  const mix = planTransition({
    out: fromAnalysis,
    in: toAnalysis,
    haveAnalysis,
    earliestOutSec: from.timeline.trackTimeAt(earliest) ?? fromPos,
    outRate,
    maxBars: bars,
    inDeckDurationSec: to.durationSec,
    seamReason,
  });

  let t0 = from.timeline.ctxTimeAt(mix.mixOutTrackTime, now);
  if (t0 === null || t0 < earliest) t0 = earliest;
  const { durationSec } = mix;
  const style = STYLES[mix.style];

  to.playAt({ ctxTime: t0 + mix.inStartDelaySec, trackTime: mix.mixInTrackTime, rate: mix.rate });
  from.pauseAt(t0 + durationSec + 0.05);
  renderStyle(style, from, to, t0, durationSec, mix.beatSec);

  const tEnd = t0 + durationSec;
  scheduleAfter(ctx, tEnd + 0.2, () => {
    from.eq.reset();
    from.resetSweep();
    to.resetSweep();
    from.setVolume(1);
  });
  glideRateToUnity(to, mix.rate, tEnd);
  return describePlan(mix, t0);
}

/** Step the incoming deck's rate back to 1.0 in inaudible ~0.8% increments. */
function glideRateToUnity(deck: Deck, fromRate: number, startCtxTime: number): void {
  if (Math.abs(fromRate - 1) < 0.002) {
    deck.setRate(1, startCtxTime + 0.5);
    return;
  }
  const steps = 8;
  const stepSec = 3;
  for (let i = 1; i <= steps; i++) {
    const r = fromRate + (1 - fromRate) * (i / steps);
    deck.setRate(r, startCtxTime + i * stepSec);
  }
}

/** Fire a callback near an AudioContext time (cosmetic cleanup only). */
function scheduleAfter(ctx: AudioContext, ctxTime: number, fn: () => void): void {
  setTimeout(fn, Math.max(0, (ctxTime - ctx.currentTime) * 1000));
}
