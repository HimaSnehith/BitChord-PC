// BitChord: where a song's sound really starts and ends, so a mix never
// blends in a stretch of silence (a lead-in, or dead air after the last note).

const WINDOW_SEC = 0.05;
/** Quieter than this under the song's loudest window is silence: -45 dB. */
const SILENCE = Math.pow(10, -45 / 20);

export interface AudibleBounds {
  audibleStartSec: number;
  audibleEndSec: number;
}

export function audibleBounds(samples: Float32Array, sampleRate: number): AudibleBounds {
  const win = Math.max(1, Math.round(WINDOW_SEC * sampleRate));
  const count = Math.ceil(samples.length / win);
  const rms = new Float32Array(count);
  let peak = 0;
  for (let w = 0; w < count; w++) {
    const start = w * win;
    const end = Math.min(samples.length, start + win);
    let acc = 0;
    for (let i = start; i < end; i++) acc += samples[i]! * samples[i]!;
    rms[w] = Math.sqrt(acc / Math.max(1, end - start));
    if (rms[w]! > peak) peak = rms[w]!;
  }
  const durationSec = samples.length / sampleRate;
  if (peak <= 0) return { audibleStartSec: 0, audibleEndSec: durationSec };
  const floor = peak * SILENCE;
  let first = 0;
  while (first < count && rms[first]! < floor) first++;
  let last = count - 1;
  while (last > first && rms[last]! < floor) last--;
  return {
    audibleStartSec: Math.min(durationSec, first * WINDOW_SEC),
    audibleEndSec: Math.min(durationSec, (last + 1) * WINDOW_SEC),
  };
}
