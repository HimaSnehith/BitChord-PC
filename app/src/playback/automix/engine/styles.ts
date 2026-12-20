// BitChord: the transition styles, as data. Each style is a set of lanes
// (gain, EQ bands, filter cutoffs, echo send) for the outgoing and the
// incoming deck, each lane a few keyframes over the blend's 0..1 progress.
// One interpreter (renderStyle) plays any of them on a pair of decks, so a
// new style is a new entry here, not new scheduling code.

import type { Deck } from './deck';

export type StyleId =
  | 'seam'
  | 'crossfade'
  | 'soft-landing'
  | 'filter-handover'
  | 'echo-out'
  | 'bass-swap'
  | 'filter-sweep'
  | 'early-handover'
  | 'quick-swap'
  | 'beat-echo-out';

export type Lane = 'gain' | 'low' | 'mid' | 'high' | 'hp' | 'lp' | 'echo';

/** How a lane travels from the previous key to this one. */
export type Ease = 'linear' | 'in' | 'out' | 'cos' | 'sin';

export interface Key {
  /** Blend progress, 0..1. */
  at: number;
  value: number;
  ease?: Ease;
}

export type Lanes = Partial<Record<Lane, Key[]>>;

export interface Style {
  id: StyleId;
  /** What the stats line calls it. */
  name: string;
  /** Needs both songs on one tempo: the incoming deck is stretched to the outgoing one. */
  beatMatched: boolean;
  /** Placed on the outgoing song's bars (needs its beat grid at the end), beat-matched or not. */
  onGrid: boolean;
  /** The blend's length in outgoing bars (onGrid styles), a most; shortened to fit. */
  bars: number | null;
  /** The fewest bars it still works in; below it the planner substitutes a shorter style. */
  minBars: number;
  /** The blend's length in seconds for off-grid styles. */
  seconds: number | null;
  /** Where in the blend (0..1) the incoming song starts playing (0 = at the blend's start). */
  inStartsAt: number;
  /** Where the bass changes hands (0..1), for the overview; null when it doesn't. */
  bassSwapAt: number | null;
  out: Lanes;
  in: Lanes;
}

const KILL = -12;
const SOFT_KILL = -9;
const OPEN_LOW = 20;
const OPEN_HIGH = 20000;

/** Equal-power gain cross over the whole blend. */
const equalPower = (): { out: Key[]; in: Key[] } => ({
  out: [
    { at: 0, value: 1 },
    { at: 1, value: 0, ease: 'cos' },
  ],
  in: [
    { at: 0, value: 0 },
    { at: 1, value: 1, ease: 'sin' },
  ],
});

/** The bass changes hands over [width] of the blend, centred on [at]. */
const bassSwap = (at: number, width: number, depth = KILL): { out: Key[]; in: Key[] } => ({
  out: [
    { at: 0, value: 0 },
    { at: at - width / 2, value: 0 },
    { at: at + width / 2, value: depth },
  ],
  in: [
    { at: 0, value: depth },
    { at: at - width / 2, value: depth },
    { at: at + width / 2, value: 0 },
  ],
});

export const STYLES: Record<StyleId, Style> = {
  // A gapless join: the next song starts as this one's sound ends.
  seam: {
    id: 'seam',
    name: 'gapless',
    beatMatched: false,
    onGrid: false,
    bars: null,
    minBars: 0,
    seconds: 0.08,
    inStartsAt: 0,
    bassSwapAt: null,
    out: { gain: [{ at: 0, value: 1 }, { at: 1, value: 0 }] },
    in: { gain: [{ at: 0, value: 0 }, { at: 1, value: 1 }] },
  },
  crossfade: {
    id: 'crossfade',
    name: 'crossfade',
    beatMatched: false,
    onGrid: false,
    bars: null,
    minBars: 0,
    seconds: 8,
    inStartsAt: 0,
    bassSwapAt: null,
    out: { gain: equalPower().out },
    in: { gain: equalPower().in },
  },
  // For quiet, rubato or acoustic songs: this one rings out as it would on its
  // own, the next one eases in under it and takes its lows only at the end.
  'soft-landing': {
    id: 'soft-landing',
    name: 'soft landing',
    beatMatched: false,
    onGrid: false,
    bars: null,
    minBars: 0,
    seconds: 10,
    inStartsAt: 0,
    bassSwapAt: null,
    out: {
      gain: [
        { at: 0, value: 1 },
        { at: 0.6, value: 0.75 },
        { at: 1, value: 0, ease: 'cos' },
      ],
    },
    in: {
      gain: [
        { at: 0, value: 0 },
        { at: 1, value: 1, ease: 'in' },
      ],
      low: [
        { at: 0, value: -6 },
        { at: 0.7, value: -6 },
        { at: 1, value: 0 },
      ],
    },
  },
  // Two tempi that can't be matched: placed on this song's phrase, it drains
  // out through a rising high-pass while the next opens from a low-pass.
  'filter-handover': {
    id: 'filter-handover',
    name: 'filter handover',
    beatMatched: false,
    onGrid: true,
    bars: 8,
    minBars: 2,
    seconds: null,
    inStartsAt: 0,
    bassSwapAt: 0.5,
    out: {
      gain: equalPower().out,
      hp: [
        { at: 0, value: OPEN_LOW },
        { at: 1, value: 1800 },
      ],
      low: bassSwap(0.5, 0.125).out,
    },
    in: {
      gain: equalPower().in,
      lp: [
        { at: 0, value: 350 },
        { at: 1, value: OPEN_HIGH },
      ],
      low: bassSwap(0.5, 0.125).in,
    },
  },
  // This song's last beats go into the echo and it thins and fades away
  // under it; the next song starts on its own downbeat, at its own tempo,
  // while the echo rings. Measured on a live mix (the outgoing at -10 dB RMS):
  // a hold at full level to the midpoint, then 0.5 s to silence, read as a
  // loud moment and a cliff; it now eases down from a quarter in, and the
  // two overlap only once the outgoing is thin (high-passed) and quieter.
  'echo-out': {
    id: 'echo-out',
    name: 'echo out',
    beatMatched: false,
    onGrid: true,
    bars: 4,
    minBars: 2,
    seconds: null,
    inStartsAt: 0.4,
    bassSwapAt: null,
    out: {
      echo: [
        { at: 0, value: 0 },
        { at: 0.25, value: 0 },
        { at: 0.45, value: 0.8 },
        { at: 0.65, value: 0 },
      ],
      gain: [
        { at: 0, value: 1 },
        { at: 0.25, value: 1 },
        { at: 0.45, value: 0.7 },
        // equal power down (cos), not the old fast-at-the-end drop
        { at: 0.65, value: 0, ease: 'cos' },
      ],
      hp: [
        { at: 0, value: OPEN_LOW },
        { at: 0.25, value: OPEN_LOW },
        { at: 0.45, value: 400, ease: 'in' },
      ],
    },
    in: {
      gain: [
        { at: 0, value: 0 },
        { at: 0.4, value: 0 },
        { at: 0.7, value: 1, ease: 'sin' },
      ],
      low: [
        { at: 0, value: KILL },
        { at: 0.6, value: KILL },
        { at: 0.8, value: 0 },
      ],
    },
  },
  // The classic: a long equal-power blend on one tempo, the bass swapped halfway.
  'bass-swap': {
    id: 'bass-swap',
    name: 'bass swap',
    beatMatched: true,
    onGrid: true,
    bars: 16,
    minBars: 8,
    seconds: null,
    inStartsAt: 0,
    bassSwapAt: 0.5,
    out: {
      gain: equalPower().out,
      low: bassSwap(0.5, 0.0625).out,
      high: [
        { at: 0, value: 0 },
        { at: 1, value: -8 },
      ],
    },
    in: {
      gain: equalPower().in,
      low: bassSwap(0.5, 0.0625).in,
      high: [
        { at: 0, value: -8 },
        { at: 1, value: 0 },
      ],
    },
  },
  // On one tempo: the next song comes up through an opening low-pass in the
  // first half, this one leaves through a rising high-pass in the second.
  'filter-sweep': {
    id: 'filter-sweep',
    name: 'filter sweep',
    beatMatched: true,
    onGrid: true,
    bars: 8,
    minBars: 8,
    seconds: null,
    inStartsAt: 0,
    bassSwapAt: 0.5,
    out: {
      gain: [
        { at: 0, value: 1 },
        { at: 0.5, value: 0.9 },
        { at: 1, value: 0, ease: 'cos' },
      ],
      hp: [
        { at: 0, value: OPEN_LOW },
        { at: 0.5, value: OPEN_LOW },
        { at: 1, value: 1800, ease: 'in' },
      ],
      low: bassSwap(0.5, 0.125).out,
    },
    in: {
      gain: [
        { at: 0, value: 0 },
        { at: 0.5, value: 0.85, ease: 'sin' },
        { at: 1, value: 1 },
      ],
      lp: [
        { at: 0, value: 400 },
        { at: 0.6, value: OPEN_HIGH, ease: 'out' },
      ],
      low: bassSwap(0.5, 0.125).in,
    },
  },
  // On one tempo, for an incoming song that starts strong: it takes over in
  // the first third and this one's tail fades out under it.
  'early-handover': {
    id: 'early-handover',
    name: 'early handover',
    beatMatched: true,
    onGrid: true,
    bars: 8,
    minBars: 8,
    seconds: null,
    inStartsAt: 0,
    bassSwapAt: 0.3,
    out: {
      gain: [
        { at: 0, value: 1 },
        { at: 0.3, value: 0.8 },
        { at: 1, value: 0, ease: 'cos' },
      ],
      low: bassSwap(0.3, 0.125).out,
      high: [
        { at: 0, value: 0 },
        { at: 1, value: -10 },
      ],
    },
    in: {
      gain: [
        { at: 0, value: 0 },
        { at: 0.3, value: 1, ease: 'sin' },
      ],
      low: bassSwap(0.3, 0.125).in,
    },
  },
  // On one tempo, short: for little room, or two vocals that mustn't overlap long.
  'quick-swap': {
    id: 'quick-swap',
    name: 'quick swap',
    beatMatched: true,
    onGrid: true,
    bars: 4,
    minBars: 1,
    seconds: null,
    inStartsAt: 0,
    bassSwapAt: 0.5,
    out: {
      gain: equalPower().out,
      low: bassSwap(0.5, 0.2, SOFT_KILL).out,
      mid: [
        { at: 0, value: 0 },
        { at: 1, value: -6 },
      ],
    },
    in: {
      gain: equalPower().in,
      low: bassSwap(0.5, 0.2, SOFT_KILL).in,
    },
  },
  // On one tempo: this song's last beats go into the echo, in time with the
  // next one, which drops in under the echo with its bass.
  'beat-echo-out': {
    id: 'beat-echo-out',
    name: 'echo out on the beat',
    beatMatched: true,
    onGrid: true,
    bars: 4,
    minBars: 2,
    seconds: null,
    inStartsAt: 0,
    bassSwapAt: 0.5,
    out: {
      echo: [
        { at: 0, value: 0 },
        { at: 0.3, value: 0 },
        { at: 0.5, value: 0.75 },
        { at: 0.6, value: 0 },
      ],
      gain: [
        { at: 0, value: 1 },
        { at: 0.5, value: 1 },
        { at: 0.6, value: 0, ease: 'in' },
      ],
      hp: [
        { at: 0, value: OPEN_LOW },
        { at: 0.3, value: OPEN_LOW },
        { at: 0.55, value: 500, ease: 'in' },
      ],
    },
    in: {
      gain: [
        { at: 0, value: 0 },
        { at: 0.4, value: 0.3 },
        { at: 0.6, value: 1, ease: 'sin' },
      ],
      low: [
        { at: 0, value: KILL },
        { at: 0.45, value: KILL },
        { at: 0.55, value: 0 },
      ],
    },
  },
};

const DEFAULTS: Record<Lane, number> = { gain: 1, low: 0, mid: 0, high: 0, hp: OPEN_LOW, lp: OPEN_HIGH, echo: 0 };
/** Filter cutoffs travel in octaves, not hertz: a linear sweep would sit near the top and then fall off a cliff. */
const LOG_LANES = new Set<Lane>(['hp', 'lp']);

function shape(ease: Ease | undefined, u: number): number {
  switch (ease) {
    case 'in':
      return u * u;
    case 'out':
      return 1 - (1 - u) * (1 - u);
    case 'sin':
      return Math.sin((u * Math.PI) / 2);
    case 'cos':
      return 1 - Math.cos((u * Math.PI) / 2);
    default:
      return u;
  }
}

/** A lane's value at blend progress [x] (0..1); before its first key it holds that key, after its last, the last. */
export function laneValue(lane: Lane, keys: Key[] | undefined, x: number): number {
  if (!keys || keys.length === 0) return DEFAULTS[lane];
  if (x <= keys[0]!.at) return keys[0]!.value;
  for (let i = 1; i < keys.length; i++) {
    const a = keys[i - 1]!;
    const b = keys[i]!;
    if (x > b.at) continue;
    const span = b.at - a.at;
    const u = span > 0 ? shape(b.ease, (x - a.at) / span) : 1;
    if (LOG_LANES.has(lane)) return Math.exp(Math.log(a.value) + (Math.log(b.value) - Math.log(a.value)) * u);
    return a.value + (b.value - a.value) * u;
  }
  return keys[keys.length - 1]!.value;
}

/** True when the style moves a filter, which the planner avoids where filters aren't wanted. */
export function usesFilters(style: Style): boolean {
  return Boolean(style.out.hp || style.out.lp || style.in.hp || style.in.lp);
}

function paramsOf(deck: Deck): Record<Lane, AudioParam> {
  return {
    gain: deck.gain.gain,
    low: deck.eq.param('low'),
    mid: deck.eq.param('mid'),
    high: deck.eq.param('high'),
    hp: deck.sweep.highpass.frequency,
    lp: deck.sweep.lowpass.frequency,
    echo: deck.echo.send.gain,
  };
}

const SAMPLES = 96;

/**
 * Puts [style]'s lanes on the two decks' params for a blend from [t0] lasting
 * [durationSec] (AudioContext seconds). Every lane a style names is written as
 * one value curve; a lane it doesn't name is left at its resting value.
 */
export function renderStyle(style: Style, from: Deck, to: Deck, t0: number, durationSec: number, beatSec: number | null): void {
  if (beatSec && beatSec > 0) {
    // the echo repeats on the beat (a dotted eighth would fight the incoming groove)
    const delay = Math.min(1.9, beatSec);
    from.echo.delay.delayTime.cancelScheduledValues(t0 - 0.05);
    from.echo.delay.delayTime.setValueAtTime(delay, t0 - 0.05);
  }
  for (const [deck, lanes] of [
    [from, style.out],
    [to, style.in],
  ] as const) {
    const params = paramsOf(deck);
    for (const lane of Object.keys(lanes) as Lane[]) {
      const keys = lanes[lane];
      if (!keys) continue;
      const param = params[lane];
      const curve = new Float32Array(SAMPLES);
      for (let i = 0; i < SAMPLES; i++) curve[i] = laneValue(lane, keys, i / (SAMPLES - 1));
      param.cancelScheduledValues(t0 - 0.03);
      param.setValueAtTime(curve[0]!, t0 - 0.02);
      param.setValueCurveAtTime(curve, t0, Math.max(0.01, durationSec));
    }
  }
}
