// BitChord: which transition style a pair of songs gets. Strategies are tried
// in order and the first whose gates pass picks one of its candidate styles
// (the heaviest; a tie is broken by a hash of the pair, so the same two songs
// always mix the same way, and different pairs vary). A style that doesn't
// fit the room left is then swapped for a shorter one.

import { STYLES, type Style, type StyleId } from './styles';

/** What the planner knows about the pair, from both songs' analysis. */
export interface PairFacts {
  /** Both songs are analysed. */
  haveAnalysis: boolean;
  /** The outgoing song has a usable beat grid at its end. */
  outGrid: boolean;
  /** Both grids are usable and the tempi are close enough to stretch the incoming song onto the outgoing one. */
  beatLocked: boolean;
  /** Their keys clash on the Camelot wheel (both keys confidently read). */
  keysClash: boolean;
  /** Both songs are sung where they would overlap (the vocal mask). */
  vocalClash: boolean;
  /** Either song has too loose a pulse for a groove mix: rubato, acoustic, ambient. */
  soft: boolean;
  /** The incoming song comes in at full energy. */
  strongEntry: boolean;
  /** Seconds of the outgoing song left from the earliest start to its audible end. */
  runwaySec: number;
  /** Outgoing bars that fit in that room and under the length cap; 0 without a grid. */
  barsAvailable: number;
  outId: string;
  inId: string;
}

export interface Decision {
  /** The style that plays. */
  style: Style;
  /** The style the strategy picked, before any substitution. */
  selected: StyleId;
  /** The strategy that picked it. */
  strategy: string;
  /** Why, for the stats line. */
  why: string;
  /** "short-runway bass-swap → quick-swap" when the pick was swapped. */
  substitute: string | null;
}

/** Less than this left and there is no mix, only a gapless join. */
export const MIN_RUNWAY_SEC = 1.5;

interface Strategy {
  name: string;
  why: string;
  applies: (f: PairFacts) => boolean;
  candidates: (f: PairFacts) => [StyleId, number][];
}

const STRATEGIES: Strategy[] = [
  {
    name: 'groove',
    why: 'one tempo, keys and vocals clear',
    applies: (f) => f.beatLocked && !f.soft && !f.keysClash && !f.vocalClash,
    candidates: (f) => [
      ['bass-swap', 2],
      ['filter-sweep', 2],
      ['early-handover', f.strongEntry ? 3 : 1],
    ],
  },
  {
    name: 'groove-clash',
    why: 'one tempo, but the keys or the vocals clash: kept short',
    applies: (f) => f.beatLocked && !f.soft,
    candidates: (f) => [
      ['beat-echo-out', f.vocalClash ? 2 : 1],
      ['quick-swap', f.vocalClash ? 1 : 2],
    ],
  },
  {
    name: 'phrase',
    why: 'tempi too far apart to match: placed on the phrase',
    applies: (f) => f.outGrid && !f.soft,
    candidates: (f) =>
      f.vocalClash || f.keysClash
        ? [
            ['echo-out', 2],
            ['filter-handover', 1],
          ]
        : [
            ['filter-handover', 2],
            ['echo-out', 1],
          ],
  },
  {
    name: 'soft',
    why: 'a loose pulse: no beat mix',
    applies: (f) => f.soft,
    candidates: () => [['soft-landing', 1]],
  },
];

/** djb2 over the UTF-8 bytes of "out:in", as an unsigned 32-bit number. */
export function pairHash(outId: string, inId: string): number {
  let h = 5381;
  for (const b of new TextEncoder().encode(`${outId}:${inId}`)) h = ((h << 5) + h + b) >>> 0;
  return h;
}

function pick(candidates: [StyleId, number][], f: PairFacts): StyleId {
  const usable = candidates.filter(([id, w]) => w > 0 && (!STYLES[id].onGrid || STYLES[id].minBars <= f.barsAvailable));
  if (usable.length === 0) return candidates[0]![0];
  const top = Math.max(...usable.map(([, w]) => w));
  const tied = usable.filter(([, w]) => w === top);
  return tied.length === 1 ? tied[0]![0] : tied[pairHash(f.outId, f.inId) % tied.length]![0];
}

export function selectStrategy(f: PairFacts): Decision {
  if (f.runwaySec < MIN_RUNWAY_SEC) {
    return { style: STYLES.seam, selected: 'seam', strategy: 'refused', why: `${f.runwaySec.toFixed(1)} s left: gapless`, substitute: null };
  }
  if (!f.haveAnalysis) {
    return { style: STYLES.crossfade, selected: 'crossfade', strategy: 'fallback', why: 'not analysed in time', substitute: null };
  }
  for (const s of STRATEGIES) {
    if (!s.applies(f)) continue;
    const selected = pick(s.candidates(f), f);
    let style = STYLES[selected];
    let substitute: string | null = null;
    if (style.onGrid && style.minBars > f.barsAvailable) {
      const shorter: StyleId = style.beatMatched && f.barsAvailable >= STYLES['quick-swap'].minBars ? 'quick-swap' : 'crossfade';
      substitute = `short-runway ${selected} → ${shorter}`;
      style = STYLES[shorter];
    }
    return { style, selected, strategy: s.name, why: s.why, substitute };
  }
  return {
    style: STYLES.crossfade,
    selected: 'crossfade',
    strategy: 'fallback',
    why: f.outGrid ? 'no strategy fits' : 'this song has no beat grid at its end',
    substitute: null,
  };
}
