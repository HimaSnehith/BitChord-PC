// BitChord: plans the mix between two songs from their analysis (Beat This!
// and essentia grids, the open-unmix vocal mask, energy, key, audible
// bounds). It reads the pair (PairFacts), lets the strategy selector pick a
// style, and times it: where the outgoing song leaves, where the incoming one
// comes in, how long, at what rate. Pure: no audio here, so the scheduler,
// the mix loop and the overview all plan the same mix.

import { camelotScore } from '../analysis/camelot';
import type { TrackAnalysis } from '../analysis/types';
import { sungShare } from '../analysis/vocals';
import { asOutgoing, downbeatAtOrAfter, gridOf, phraseAtOrAfter, phraseAtOrBefore, type Grid } from './grid';
import { selectStrategy, type Decision, type PairFacts } from './strategy';
import { STYLES, type StyleId } from './styles';

/**
 * Below this, a beat-lock is more likely confidently wrong than right: a
 * clean crossfade beats a bad beatmatch.
 */
export const MIN_GRID_CONFIDENCE = 0.2;
/** No blend runs longer than this, nor a quarter of the outgoing song. */
const FADE_CAP_SEC = 20;
const FADE_CAP_SHARE = 0.25;
/**
 * No blend starts before this share of the outgoing song: a mix belongs in its last quarter.
 * The analyzer's outro can fall mid-song, at any drop in energy, and anchored there the
 * blend ran in the middle of the track.
 */
export const LAST_PART_SHARE = 0.75;
/** A blend ends this far before the outgoing song's audible end. */
const END_GUARD_SEC = 0.3;
/** Blend lengths, in bars, a grid blend is rounded down to. */
const BAR_STEPS = [16, 8, 4, 2, 1] as const;
/** essentia's key strength from which a key is believed. */
const KEY_CONFIDENT = 0.5;
/** A stretch the vocal mask calls sung this much of is sung. */
const SUNG_SHARE = 0.3;
/** Beat This!'s confidence (0.35-0.95, beatmatchable from 0.55) under which a song is too loose for a groove mix. */
const SOFT_BEAT_CONFIDENCE = 0.5;
/** An incoming song at this share of its peak energy where it comes in starts strong. */
const STRONG_ENTRY = 0.8;
/** How far a scored exit or entry may move from its natural point, in phrases. */
const SEARCH_PHRASES = 2;
/** Distances are scored over this many seconds. */
const SCORE_SPAN_SEC = 15;
/** The incoming song never starts this close to its own mix-out. */
const IN_TAIL_GUARD_SEC = 15;
/** The tempo gap a beatmatch may close: the next song slowed at most 10%, sped up at most 25%. */
const MAX_SLOW_DOWN = 0.1;
const MAX_SPEED_UP = 0.25;

export interface PlanInput {
  /** The outgoing song's analysis, as stored (its tail grid is applied here). */
  out: TrackAnalysis;
  /** The incoming song's analysis, or a stub without a grid. */
  in: TrackAnalysis;
  /** Both are real analyses, not stubs. */
  haveAnalysis: boolean;
  /** The earliest outgoing position a blend can start at. */
  earliestOutSec: number;
  /** The outgoing deck's playback rate. */
  outRate: number;
  /** The user's longest blend, in bars. */
  maxBars: number;
  /** The incoming deck's own duration, when its element knows it. */
  inDeckDurationSec?: number;
  /** Set to make this join gapless whatever the analysis says (the same album, a late seek). */
  seamReason?: string | null;
}

export interface MixPlan {
  style: StyleId;
  decision: Decision;
  /** Outgoing position at the blend's start. */
  mixOutTrackTime: number;
  /** Incoming position when it starts playing. */
  mixInTrackTime: number;
  /** Seconds into the blend the incoming song starts. */
  inStartDelaySec: number;
  /** Blend length in output seconds. */
  durationSec: number;
  /** The incoming deck's rate during the blend. */
  rate: number;
  /** Outgoing bars the blend spans, for a grid style. */
  bars: number | null;
  /** The outgoing beat in output seconds, for a grid style. */
  beatSec: number | null;
  bassSwapAt: number | null;
  facts: PairFacts;
}

/**
 * How far the element blend may stretch the incoming song. [rate] is the
 * incoming song's playback rate, outgoing BPM over incoming BPM.
 */
export function stretchAllowed(rate: number): boolean {
  return rate >= 1 ? rate - 1 <= MAX_SPEED_UP : 1 - rate <= MAX_SLOW_DOWN;
}

/** Confidence-scaled blend length: long overlaps on a shaky grid are mush, so weaker grids get shorter blends. */
export function effectiveBlendBars(requestedBars: number, fromConfidence: number, toConfidence: number): number {
  const conf = Math.min(fromConfidence, toConfidence);
  if (conf >= 0.6) return requestedBars;
  if (conf >= 0.45) return Math.min(requestedBars, 8);
  return Math.min(requestedBars, 4);
}

/** Folds half and double time so the stretch stays near 1 (64 vs 128 BPM still beat-locks). */
function foldRate(raw: number): number {
  return [raw, raw / 2, raw * 2].reduce((best, r) => (Math.abs(r - 1) < Math.abs(best - 1) ? r : best));
}

function usableGrid(a: TrackAnalysis): Grid | null {
  return a.gridConfidence >= MIN_GRID_CONFIDENCE ? gridOf(a) : null;
}

/** The song's energy (0-1 of its peak) at [t], from the worker's energy curve. */
function energyAt(a: TrackAnalysis, t: number): number {
  const curve = a.energyCurve;
  if (!curve.length) return 0.5;
  const beat = a.beatIntervalSec ?? a.tailGrid?.beatIntervalSec ?? null;
  const windowSec = beat ? beat * 16 : 4;
  return curve[Math.max(0, Math.min(curve.length - 1, Math.floor(t / windowSec)))]!;
}

/** Beat This!'s confidence where the song is mixed (its end going out, its opening coming in), when it ran. */
function beatConfidence(a: TrackAnalysis, side: 'out' | 'in'): number | null {
  return (side === 'out' ? a.tailBeats?.confidence : a.headBeats?.confidence) ?? null;
}

function isCamelot(k: unknown): k is { num: number; letter: 'A' | 'B' } {
  return typeof k === 'object' && k !== null && 'num' in k && 'letter' in k;
}

/**
 * Never start the incoming track at or past its own mix-out window (short
 * tracks, long quiet intros), which would chain straight into the next song.
 */
export function clampMixIn(mixIn: number, to: TrackAnalysis, blendInputSec: number, deckDurationSec: number): number {
  const safe = Math.max(0, mixIn);
  const knownDur = deckDurationSec > 0 ? deckDurationSec : to.durationSec;
  if (knownDur <= 0) return safe;
  const tailBoundary = to.outroStartSec && to.outroStartSec <= knownDur ? to.outroStartSec : knownDur;
  return Math.min(safe, Math.max(0, tailBoundary - blendInputSec - IN_TAIL_GUARD_SEC));
}

export function planTransition(input: PlanInput): MixPlan {
  const rawOut = input.out;
  const out = asOutgoing(rawOut);
  const inn = input.in;
  const outRate = input.outRate > 0 ? input.outRate : 1;
  const outDur = out.durationSec;
  const audibleEnd = Math.min(outDur, out.audibleEndSec && out.audibleEndSec > 1 ? out.audibleEndSec : outDur);
  const inStart = Math.max(0, inn.audibleStartSec ?? 0);
  // The last quarter, but never past the sound itself on a song with a long silent tail.
  const lastPart = Math.min(LAST_PART_SHARE * outDur, Math.max(0, audibleEnd - END_GUARD_SEC));
  const earliest = Math.max(0, input.earliestOutSec, lastPart);
  const fadeCap = Math.min(FADE_CAP_SEC, FADE_CAP_SHARE * outDur);
  const runwaySec = Math.max(0, (audibleEnd - END_GUARD_SEC - earliest) / outRate);
  const inDeckDur = input.inDeckDurationSec ?? 0;

  const outGrid = usableGrid(out);
  const inGrid = input.haveAnalysis ? usableGrid(inn) : null;
  let rate = 1;
  let beatLocked = false;
  if (outGrid && inGrid) {
    rate = foldRate((outGrid.bpm * outRate) / inGrid.bpm);
    beatLocked = stretchAllowed(rate);
  }
  const barOutSec = outGrid ? outGrid.barSec / outRate : null;
  const barsAvailable = barOutSec ? Math.floor(Math.min(runwaySec, fadeCap) / barOutSec) : 0;

  // The natural stretches an 8-bar blend would cover, for the facts below.
  const probeOut = outGrid ? naturalExit(out, outGrid, audibleEnd, 8 * outGrid.barSec, lastPart) : Math.max(0, audibleEnd - 10);
  const probeOutEnd = outGrid ? probeOut + 8 * outGrid.barSec : audibleEnd;
  const probeIn = inGrid ? naturalEntry(inn, inGrid, 8 * inGrid.barSec) : inStart;
  const probeInEnd = probeIn + (inGrid ? 8 * inGrid.barSec : 10);

  const outSung = sungShare(rawOut.vocals, probeOut, probeOutEnd) ?? 0;
  const inSung = input.haveAnalysis ? (sungShare(inn.vocals, probeIn, probeInEnd) ?? 0) : 0;
  const outConf = beatConfidence(rawOut, 'out');
  const inConf = input.haveAnalysis ? beatConfidence(inn, 'in') : null;
  const facts: PairFacts = {
    haveAnalysis: input.haveAnalysis,
    outGrid: outGrid !== null,
    beatLocked,
    keysClash:
      input.haveAnalysis &&
      isCamelot(out.camelot) &&
      isCamelot(inn.camelot) &&
      out.keyConfidence >= KEY_CONFIDENT &&
      inn.keyConfidence >= KEY_CONFIDENT &&
      camelotScore(out.camelot, inn.camelot) === 0,
    vocalClash: outSung > SUNG_SHARE && inSung > SUNG_SHARE,
    soft: input.haveAnalysis && ((outConf !== null && outConf < SOFT_BEAT_CONFIDENCE) || (inConf !== null && inConf < SOFT_BEAT_CONFIDENCE)),
    strongEntry: input.haveAnalysis && energyAt(inn, probeIn) >= STRONG_ENTRY,
    runwaySec,
    barsAvailable,
    outId: out.fileKey,
    inId: inn.fileKey,
  };

  let decision: Decision = input.seamReason
    ? { style: STYLES.seam, selected: 'seam', strategy: 'seam', why: input.seamReason, substitute: null }
    : selectStrategy(facts);
  const base = { decision, facts };

  // --- a gapless join: the next song starts as this one's sound ends ---
  if (decision.style.id === 'seam') {
    const dur = decision.style.seconds!;
    return {
      ...base,
      style: 'seam',
      mixOutTrackTime: Math.max(earliest, audibleEnd - dur * outRate),
      mixInTrackTime: clampMixIn(inStart, inn, dur, inDeckDur),
      inStartDelaySec: 0,
      durationSec: dur,
      rate: 1,
      bars: null,
      beatSec: null,
      bassSwapAt: null,
    };
  }

  // --- a grid style: on the outgoing song's bars ---
  if (decision.style.onGrid && outGrid && barOutSec) {
    const style = decision.style;
    let cap = Math.min(style.bars ?? 8, input.maxBars, barsAvailable);
    if (style.beatMatched) cap = Math.min(cap, effectiveBlendBars(cap, out.gridConfidence, inn.gridConfidence));
    let bars: number = BAR_STEPS.find((b) => b <= cap) ?? 0;
    let blendIn = bars * outGrid.barSec;

    // exits: the natural one first, then whole phrases around it that still fit
    const anchor = naturalExit(out, outGrid, audibleEnd, blendIn, lastPart);
    const latest = audibleEnd - END_GUARD_SEC - blendIn;
    let exits = [0, -1, 1, -2, 2]
      .filter((k) => Math.abs(k) <= SEARCH_PHRASES)
      .map((k) => anchor + k * outGrid.phraseSec)
      .filter((x) => x >= 0 && x >= earliest - 1e-6 && x <= latest + 1e-6);
    if (exits.length === 0) {
      // past the natural point: the next downbeat, the blend shortened to the bars still left
      const x = downbeatAtOrAfter(outGrid, earliest);
      const room = audibleEnd - END_GUARD_SEC - x;
      bars = BAR_STEPS.find((b) => b <= Math.min(bars, Math.floor(room / outGrid.barSec))) ?? 0;
      blendIn = bars * outGrid.barSec;
      exits = bars > 0 ? [x] : [];
    }
    if (bars > 0 && exits.length > 0) {
      const durationSec = bars * barOutSec;
      const inSpan = style.beatMatched ? durationSec * rate : durationSec * (1 - style.inStartsAt);
      // entries: beat-matched, the phrase before the incoming song's full energy (and phrases around it);
      // otherwise its first downbeat, at its own tempo
      let inAnchor: number;
      let entries: number[];
      if (style.beatMatched && inGrid) {
        inAnchor = naturalEntry(inn, inGrid, inSpan);
        entries = [0, -1, 1]
          .map((k) => inAnchor + k * inGrid.phraseSec)
          .concat(inGrid.downbeatSec)
          .filter((y, i, all) => y >= inGrid.downbeatSec - 1e-6 && all.indexOf(y) === i);
      } else {
        inAnchor = inGrid ? inGrid.downbeatSec : inStart;
        entries = [inAnchor];
      }

      let best = { x: exits[0]!, y: entries[0]!, score: -Infinity };
      for (const x of exits) {
        const vOut = sungShare(rawOut.vocals, x, x + blendIn) ?? 0;
        for (const y of entries) {
          const vIn = input.haveAnalysis ? (sungShare(inn.vocals, y, y + inSpan) ?? 0) : 0;
          const score =
            0.6 * (1 - Math.abs(energyAt(rawOut, x) - energyAt(inn, y))) -
            0.25 * Math.min(1, Math.abs(x - anchor) / SCORE_SPAN_SEC) -
            0.15 * Math.min(1, Math.abs(y - inAnchor) / SCORE_SPAN_SEC) -
            0.4 * vOut * vIn;
          if (score > best.score + 1e-9) best = { x, y, score };
        }
      }

      let mixIn = best.y;
      const clamped = clampMixIn(mixIn, inn, inSpan, inDeckDur);
      if (clamped < mixIn && inGrid) {
        // pulled earlier for a short track: back by whole phrases (or bars), so the beats keep their phase
        const over = mixIn - clamped;
        const byPhrase = mixIn - Math.ceil(over / inGrid.phraseSec) * inGrid.phraseSec;
        const byBar = mixIn - Math.ceil(over / inGrid.barSec) * inGrid.barSec;
        mixIn = byPhrase >= 0 ? byPhrase : byBar >= 0 ? byBar : clamped;
      } else mixIn = clamped;

      return {
        ...base,
        style: style.id,
        mixOutTrackTime: best.x,
        mixInTrackTime: mixIn,
        inStartDelaySec: style.inStartsAt * durationSec,
        durationSec,
        rate: style.beatMatched ? rate : 1,
        bars,
        beatSec: outGrid.beatSec / outRate,
        bassSwapAt: style.bassSwapAt,
      };
    }
    // no bar fits: a short crossfade instead
    decision = { ...decision, style: STYLES.crossfade, substitute: `no-room ${style.id} → crossfade` };
  }

  // --- an off-grid style: a time-based blend into the audible end ---
  const style = decision.style.onGrid ? STYLES.crossfade : decision.style;
  if (style !== decision.style) decision = { ...decision, style, substitute: `no-grid ${decision.style.id} → crossfade` };
  const durationSec = Math.max(0.5, Math.min(style.seconds ?? 8, fadeCap, runwaySec));
  return {
    decision,
    facts,
    style: style.id,
    mixOutTrackTime: Math.max(earliest, audibleEnd - END_GUARD_SEC - durationSec * outRate),
    mixInTrackTime: clampMixIn(inStart, inn, durationSec, inDeckDur),
    inStartDelaySec: style.inStartsAt * durationSec,
    durationSec,
    rate: 1,
    bars: null,
    beatSec: null,
    bassSwapAt: style.bassSwapAt,
  };
}

/**
 * The outgoing song's natural exit: the phrase that ends a blend of [blendIn] track seconds at its outro, and inside
 * its sound. An outro found before [lastPart] is a mid-song dip, not the end: the blend then rides into the sound's end.
 */
function naturalExit(out: TrackAnalysis, g: Grid, audibleEnd: number, blendIn: number, lastPart: number): number {
  const outroSec = out.outroStartSec != null && out.outroStartSec >= lastPart ? out.outroStartSec : audibleEnd;
  const outro = Math.min(outroSec, audibleEnd);
  return Math.max(0, Math.min(phraseAtOrBefore(g, outro - blendIn), phraseAtOrBefore(g, audibleEnd - blendIn - g.barSec)));
}

/** The incoming song's natural entry: [inSpan] before the phrase where it reaches full energy, never before its first downbeat. */
function naturalEntry(inn: TrackAnalysis, g: Grid, inSpan: number): number {
  const fullEnergy = phraseAtOrAfter(g, Math.max(inn.introEndSec ?? 0, g.downbeatSec));
  return Math.max(g.downbeatSec, fullEnergy - inSpan);
}
