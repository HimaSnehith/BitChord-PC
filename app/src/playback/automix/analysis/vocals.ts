// BitChord: reading the open-unmix vocal curves (TrackAnalysis.vocals).

import type { VocalWindow } from './types';

/**
 * A vocal-mask frame above this is sung. Measured on real songs (2026-10-23):
 * a clear chorus reads 0.57-0.71, a soft verse over guitar 0.2-0.4, an
 * instrumental break 0.02-0.15.
 */
export const VOCAL_ACTIVE = 0.25;

/** How much of [from, to) the vocal mask calls sung, and its longest sung run; null when the windows cover under 80% of it. */
export function maskStats(windows: VocalWindow[], from: number, to: number): { share: number; longestRunSec: number } | null {
  let sung = 0;
  let n = 0;
  let covered = 0;
  let run = 0;
  let longest = 0;
  let fps = 1;
  for (const w of windows) {
    const a = Math.max(0, Math.ceil((from - w.startSec) * w.fps));
    const b = Math.min(w.curve.length, Math.floor((to - w.startSec) * w.fps));
    for (let i = a; i < b; i++) {
      n++;
      if (w.curve[i]! > VOCAL_ACTIVE) {
        sung++;
        run++;
        longest = Math.max(longest, run);
      } else run = 0;
    }
    if (b > a) {
      covered += (b - a) / w.fps;
      fps = w.fps;
    }
  }
  return n && covered >= (to - from) * 0.8 ? { share: sung / n, longestRunSec: longest / fps } : null;
}

/** Share of [from, to) the vocal mask calls sung (maskStats), or null where it doesn't reach. */
export function sungShare(windows: VocalWindow[] | undefined, from: number, to: number): number | null {
  if (!windows?.length || !(to > from)) return null;
  return maskStats(windows, from, to)?.share ?? null;
}
