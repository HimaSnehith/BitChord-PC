/*
 * BitChord: the first step of a track's analysis, before essentia's
 * (analysis.worker.ts): the phone's models, Beat This! for beats and
 * downbeats and the open-unmix vocal mask (models.ts). Essentia is then told
 * the grids Beat This! found and runs its own rhythm only where it found
 * none, as the fallback.
 *
 * One track per worker, ended by the analyzer after its answer: a run of
 * Beat This! grows ONNX Runtime's WebAssembly heap to ~360 MB, and that heap
 * never shrinks while the worker lives.
 *
 * Adapted from the analysis worker of AutoMix (https://github.com/heydavidf/automix),
 * Copyright (C) 2026 David Finnegan, AGPL-3.0-only: see ../LICENSE and ../NOTICE.md.
 * The models: see models.ts for their origin and licence (AGPL-3.0, Orchard).
 */
import { fitGrid, normalizeTempo } from './beatgrid';
import { setModelBase, trackBeats, vocalCurve, VOCAL_FPS, MODEL_THREADS, type ModelGrid } from './models';
import type { BeatSide, LocalGrid, VocalWindow } from './types';

export interface ModelsRequest {
  type: 'models';
  fileKey: string;
  /** Mono 22,050 Hz windows for Beat This! (the opening and the end). */
  beatWindows: { offsetSec: number; pcm: Float32Array }[];
  /** Stereo 44.1 kHz windows for the vocal mask. */
  vocalWindows: { offsetSec: number; left: Float32Array; right: Float32Array }[];
  /** Where the models are read from (setModelBase). */
  modelBase: string;
}

/** What the models found; a side's grid is null where Beat This! found none. */
export interface ModelsAnswer {
  headBeats: BeatSide | null;
  tailBeats: BeatSide | null;
  headGrid: LocalGrid | null;
  tailGrid: LocalGrid | null;
  vocals: VocalWindow[];
  threads: number;
  beatMs: number;
  vocalMs: number;
}

export interface ModelsResponse {
  type: 'result' | 'error';
  fileKey: string;
  message?: string;
  result?: ModelsAnswer;
}

self.onmessage = async (ev: MessageEvent<ModelsRequest>) => {
  const { fileKey, beatWindows, vocalWindows, modelBase } = ev.data;
  setModelBase(modelBase);
  try {
    const t0 = performance.now();
    // one at a time: a single wasm session runs one inference at once (each on MODEL_THREADS threads)
    const grids: (ModelGrid | null)[] = [];
    for (const w of beatWindows.slice(0, 2)) grids.push(await trackBeats(w.pcm, w.offsetSec).catch(() => null));
    const [head = null, tail = null] = grids;
    const headBeats = head ? beatSide(head) : null;
    const tailBeats = tail ? beatSide(tail) : (beatWindows.length === 1 ? headBeats : null);
    const t1 = performance.now();

    const vocals: VocalWindow[] = [];
    for (const w of vocalWindows) {
      const curve = await vocalCurve(w.left, w.right).catch(() => null);
      if (curve) vocals.push({ startSec: w.offsetSec, fps: VOCAL_FPS, curve: Array.from(curve) });
    }
    const result: ModelsAnswer = {
      headBeats,
      tailBeats,
      headGrid: headBeats ? localGrid(headBeats) : null,
      tailGrid: tailBeats ? localGrid(tailBeats) : null,
      vocals,
      threads: MODEL_THREADS,
      beatMs: Math.round(t1 - t0),
      vocalMs: Math.round(performance.now() - t1),
    };
    postMessage({ type: 'result', fileKey, result } satisfies ModelsResponse);
  } catch (e) {
    postMessage({ type: 'error', fileKey, message: String(e) } satisfies ModelsResponse);
  }
};

function beatSide(g: ModelGrid): BeatSide {
  return { beats: g.beats, downbeats: g.downbeats, bpm: g.bpm, confidence: g.confidence };
}

/**
 * BitChord: a model grid as AutoMix's constant grid. The model's confidence
 * (0.35-0.95, the phone's scale, beatmatch from 0.55) maps onto AutoMix's
 * (0.2 gate) so 0.55 lands at 0.33 and 0.95 at 1.
 */
function localGrid(side: BeatSide): LocalGrid {
  // the phase-coherence fit over the model's beats: a median gap of 50 Hz frames drifts over a song
  const fit = fitGrid(side.beats);
  const beatIntervalSec = fit ? normalizeTempo(fit).beatIntervalSec : 60 / side.bpm;
  return {
    bpm: 60 / beatIntervalSec,
    beatIntervalSec,
    firstDownbeatSec: side.downbeats[0] ?? side.beats[0]!,
    gridConfidence: Math.max(0, Math.min(1, (side.confidence - 0.35) / 0.6)),
  };
}
