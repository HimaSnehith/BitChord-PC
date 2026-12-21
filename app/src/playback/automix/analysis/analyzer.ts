// Adapted from AutoMix's src/lib/analysis/analyzer.ts (https://github.com/heydavidf/automix),
// Copyright (C) 2026 David Finnegan. AGPL-3.0-only: see ../LICENSE and ../NOTICE.md.
// BitChord: the audio comes from YouTube (fetchTrackAudio) instead of a local
// file, the queue is keyed by video id and takes priorities, and results are
// kept in memory as well as IndexedDB so the mix loop can read them synchronously.
// As on the phone, a song is only ever measured from its YouTube Opus: never
// an addon's lossless stream, which takes far longer to fetch and decode for
// the same beats, and a track picked from an addon isn't analysed at all.
import { isAddonKey } from '@/addons/resolve';
import { collectGarbage } from '@/lib/gc';
import { useKaraoke } from '@/playback/karaoke/store';
import { AUTOMIX_MODELS, ensureModels, modelBase } from '@/playback/models';
import { trackLog } from '@/playback/trackLog';
import { getAnalysis, putAnalysis } from '../db';
import { fetchLocalTrackAudio, fetchTrackAudio, type TrackAudio } from '../fetchAudio';
import type { AnalyzeRequest, AnalyzeResponse } from './analysis.worker';
import type { ModelsRequest, ModelsResponse } from './models.worker';
import { BEAT_SR, VOCAL_WINDOW_SEC } from './models';
import type { TrackAnalysis, TrackTags } from './types';
import { ANALYSIS_VERSION } from './types';

/** 'skipped': a track picked from an addon, which Automix doesn't measure (as on the phone). */
export type AnalysisStatus = 'pending' | 'analyzing' | 'done' | 'error' | 'skipped';

/** A failed analysis is asked for again after this long. */
const RETRY_FAILED_MS = 60_000;
/**
 * The Opus YouTube serves at about 70 kbps (itag 250) rather than 160: plenty
 * for beats, key and the vocal mask, and well under half the download.
 */
const ANALYSIS_MAX_BITRATE = 80_000;
const ANALYSIS_SR = 44100; // RhythmExtractor2013 assumes 44.1 kHz
/** BitChord: Beat This! is run over this much of the opening and of the end: two model chunks. */
const BEAT_WINDOW_SEC = 59;
/**
 * BitChord: the phone's models (analysis/models.ts). Beat This! runs from a
 * re-export of the official checkpoint (the phone's beat_this_int8.onnx finds
 * no beats); its beats and downbeats are the grids the planner mixes on, with
 * essentia's grid as the fallback. The open-unmix vocal mask tells the
 * planner where two songs would sing over each other.
 */
const USE_BEAT_MODEL = true;
const USE_VOCAL_MODEL = true;
/** BitChord: compressed audio kept for the overview's waveforms to decode from: the playing track and the next. */
const KEEP_BYTES_FOR = 2;
const MAX_ANALYZED_IN_MEMORY = 120;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}


/**
 * Sequential analysis queue: fetch -> decode at 44.1k -> mono downmix ->
 * transfer to the essentia worker -> persist TrackAnalysis to IndexedDB. One
 * track at a time keeps peak memory at one decoded file.
 *
 * BitChord: each step runs in a worker of its own that ends with its answer
 * (runWorker): essentia's WebAssembly heap and ONNX Runtime's only ever grow
 * (~150 MB and ~360 MB on a song), so a worker kept alive held both for as
 * long as the app ran, and one after the other they are never held together.
 */
class Analyzer {
  private queue: { videoId: string; tags: TrackTags }[] = [];
  private running = false;
  private readonly results = new Map<string, TrackAnalysis>();
  private readonly status = new Map<string, AnalysisStatus>();
  private readonly listeners = new Set<() => void>();
  private readonly failedAt = new Map<string, number>();
  /** BitChord: each recent track's compressed audio (~5 MB), so the overview can draw its waveform. */
  private readonly bytes = new Map<string, Promise<TrackAudio>>();
  /**
   * The analysis running now, so the playing song can take its place: a
   * skip used to leave it waiting behind the old next song's whole run.
   */
  private inFlight: { videoId: string; tags: TrackTags; superseded: boolean; stop: (() => void) | null } | null = null;

  /**
   * BitChord, as the phone (TrackAnalyzer.stopped): nothing is analysed while Karaoke is on.
   * Its vocal mask needs all the CPU it can get to stay ahead of playback, and a pass
   * beside it would be for a mix that can't happen either (Karaoke holds the mix). The
   * analysis in progress stops and goes back in line; the queue runs again once it is off.
   */
  private get held(): boolean {
    return useKaraoke.getState().on;
  }

  constructor() {
    useKaraoke.subscribe((state, before) => {
      if (state.on === before.on) return;
      if (state.on) {
        const running = this.inFlight;
        if (running && !running.superseded) {
          running.superseded = true;
          running.stop?.();
          trackLog.d('automix analysis paused for Karaoke', running.videoId);
        }
      } else if (this.queue.length > 0) {
        void this.run();
      }
    });
  }

  /** The track's compressed audio: fetched once, kept for the last few tracks. */
  audioBytes(videoId: string): Promise<ArrayBuffer> {
    return this.trackAudio(videoId).then((a) => a.bytes);
  }

  private trackAudio(videoId: string): Promise<TrackAudio> {
    let held = this.bytes.get(videoId);
    if (held) {
      this.bytes.delete(videoId);
      this.bytes.set(videoId, held);
      return held;
    }
    held = isAddonKey(videoId)
      ? Promise.reject(new Error('a track picked from an addon is not analysed'))
      : fetchTrackAudio(videoId, undefined, { allowLocal: false, maxBitrate: ANALYSIS_MAX_BITRATE }).catch(
          // offline: the downloaded copy, if there is one
          async (ytError: unknown) => (await fetchLocalTrackAudio(videoId)) ?? Promise.reject(ytError),
        );
    held.catch(() => this.bytes.delete(videoId));
    this.bytes.set(videoId, held);
    while (this.bytes.size > KEEP_BYTES_FOR) this.bytes.delete(this.bytes.keys().next().value!);
    return held;
  }

  /** The analysis of [videoId], if it is done. */
  get(videoId: string): TrackAnalysis | null {
    return this.results.get(videoId) ?? null;
  }

  statusOf(videoId: string): AnalysisStatus | null {
    return this.status.get(videoId) ?? null;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Asks for [videoId] to be analyzed. A cached analysis resolves at once;
   * `urgent` puts it at the head of the queue (the playing and next tracks
   * outrank AutoPlay candidates). `preempt` (the playing song) also stops
   * another song's analysis in progress, which goes back in the queue
   * behind it: the playing song's mix-out comes first.
   */
  request(videoId: string, tags: TrackTags, urgent = false, preempt = false): void {
    if (isAddonKey(videoId)) {
      if (!this.status.has(videoId)) this.setStatus(videoId, 'skipped');
      return;
    }
    const known = this.status.get(videoId);
    if (known === 'done' || known === 'analyzing') return;
    // a failure (a refused download, a network blip) is tried again after a while, not given up on
    if (known === 'error' && Date.now() - (this.failedAt.get(videoId) ?? 0) < RETRY_FAILED_MS) return;
    if (known === 'pending') {
      if (urgent) {
        const at = this.queue.findIndex((q) => q.videoId === videoId);
        if (at > 0) this.queue.unshift(...this.queue.splice(at, 1));
      }
      if (preempt) this.supersede(videoId);
      return;
    }
    this.setStatus(videoId, 'pending');
    void getAnalysis(videoId)
      .then((cached) => {
        if (cached && cached.analysisVersion === ANALYSIS_VERSION) {
          setBounded(this.results, videoId, cached, MAX_ANALYZED_IN_MEMORY);
          this.queue = this.queue.filter((q) => q.videoId !== videoId);
          this.setStatus(videoId, 'done');
        }
      })
      .catch(() => undefined);
    if (urgent) this.queue.unshift({ videoId, tags });
    else this.queue.push({ videoId, tags });
    if (preempt) this.supersede(videoId);
    void this.run();
  }

  private checkSuperseded(): void {
    if (this.inFlight?.superseded) throw new Error('superseded');
  }

  /** Stops the analysis in progress if it is another song's; it is queued again right after [videoId]. */
  private supersede(videoId: string): void {
    const running = this.inFlight;
    if (!running || running.superseded || running.videoId === videoId) return;
    running.superseded = true;
    running.stop?.();
    trackLog.d(`automix analysis paused for the playing song (${videoId})`, running.videoId);
  }

  private setStatus(videoId: string, status: AnalysisStatus) {
    setBounded(this.status, videoId, status, MAX_ANALYZED_IN_MEMORY);
    for (const l of this.listeners) l();
  }

  /**
   * Posts [message] to a new worker and ends the worker once it answers (or
   * fails), which frees everything it allocated.
   */
  private runWorker<R extends AnalyzeResponse | ModelsResponse>(
    create: () => Worker,
    message: AnalyzeRequest | ModelsRequest,
    transfer: Transferable[],
  ): Promise<R> {
    return new Promise((resolve) => {
      const worker = create();
      const finish = (response: R) => {
        if (this.inFlight) this.inFlight.stop = null;
        worker.terminate();
        resolve(response);
      };
      if (this.inFlight) this.inFlight.stop = () => finish({ type: 'error', fileKey: message.fileKey, message: 'superseded' } as R);
      worker.onmessage = (ev: MessageEvent<R>) => finish(ev.data);
      worker.onerror = (ev) => finish({ type: 'error', fileKey: message.fileKey, message: ev.message ?? 'worker error' } as R);
      try {
        worker.postMessage(message, transfer);
      } catch (e) {
        finish({ type: 'error', fileKey: message.fileKey, message: String(e) } as R);
      }
    });
  }

  private async run(): Promise<void> {
    if (this.running || this.held) return;
    this.running = true;
    // Let the cache lookups above answer before downloading anything.
    await new Promise((r) => setTimeout(r, 50));
    while (this.queue.length > 0 && !this.held) {
      const { videoId, tags } = this.queue.shift()!;
      if (this.status.get(videoId) !== 'pending') continue;
      this.setStatus(videoId, 'analyzing');
      const started = performance.now();
      const flight = (this.inFlight = { videoId, tags, superseded: false, stop: null });
      try {
        const analysis = await this.analyzeOne(videoId, tags);
        if (flight.superseded) throw new Error('superseded');
        this.failedAt.delete(videoId);
        setBounded(this.results, videoId, analysis, MAX_ANALYZED_IN_MEMORY);
        await putAnalysis(analysis).catch((e: unknown) => {
          trackLog.d(`automix cache write skipped: ${String(e)}`, videoId);
        });
        trackLog.i(
          `automix analysis: ${analysis.bpm?.toFixed(1) ?? '?'} BPM, ${analysis.keyName ?? '?'}, grid ${analysis.gridConfidence.toFixed(2)} in ${Math.round(performance.now() - started)}ms`,
          videoId,
        );
        this.setStatus(videoId, 'done');
      } catch (e) {
        if (flight.superseded) {
          // not a failure: back in line, right behind the song that took its place (or first, after Karaoke)
          this.queue.splice(this.held ? 0 : Math.min(1, this.queue.length), 0, { videoId, tags });
          this.setStatus(videoId, 'pending');
          continue;
        }
        trackLog.w(`automix analysis failed: ${String(e)}`, videoId);
        setBounded(this.failedAt, videoId, Date.now(), MAX_ANALYZED_IN_MEMORY);
        this.bytes.delete(videoId);
        this.setStatus(videoId, 'error');
      }
    }
    this.inFlight = null;
    this.running = false;
    // what the analyses decoded and handed back, at once rather than whenever V8 next looks
    collectGarbage();
  }

  private async analyzeOne(videoId: string, tags: TrackTags): Promise<TrackAnalysis> {
    const started = performance.now();
    const { bytes: arrayBuffer, musicVideo } = await this.trackAudio(videoId);
    const fetched = performance.now();
    const { mono, durationSec, beatWindows, vocalWindows } = await decodeForAnalysis(arrayBuffer);
    // the decodes the windows were cut from are garbage now, before the workers' heaps grow
    collectGarbage();
    const decoded = performance.now();
    this.checkSuperseded();

    // The models first: where Beat This! finds a grid, essentia's slow
    // RhythmExtractor is skipped for it and only the key and energy run.
    // Vite bundles each worker from the literal URL inside `new Worker(...)`.
    let models: ModelsResponse['result'];
    // As on the phone, a song isn't measured without the models: until they are downloaded
    // (on first use, desktop/src/models.ts) it fails for now, is asked for again later, and
    // meanwhile songs crossfade at their ends.
    if (!(await ensureModels(AUTOMIX_MODELS))) throw new Error('the Automix models are not downloaded');
    this.checkSuperseded();
    if (beatWindows.length || vocalWindows.length) {
      const answer = await this.runWorker<ModelsResponse>(
        () => new Worker(new URL('./models.worker.ts', import.meta.url), { type: 'module' }),
        { type: 'models', fileKey: videoId, beatWindows, vocalWindows, modelBase },
        [...beatWindows.map((w) => w.pcm.buffer), ...vocalWindows.flatMap((w) => [w.left.buffer, w.right.buffer])],
      );
      this.checkSuperseded();
      if (answer.type === 'error' || !answer.result) {
        trackLog.w(`automix models skipped (${answer.message ?? 'unknown error'}); using Essentia's grid`, videoId);
      } else {
        models = answer.result;
      }
    }
    this.checkSuperseded();
    const modelsDone = performance.now();

    const essentia = await this.runWorker<AnalyzeResponse>(
      () => new Worker(new URL('./analysis.worker.ts', import.meta.url), { type: 'module' }),
      { type: 'analyze', fileKey: videoId, samples: mono, sampleRate: ANALYSIS_SR, headGrid: models?.headGrid, tailGrid: models?.tailGrid },
      [mono.buffer],
    );
    if (essentia.type === 'error' || !essentia.result) throw new Error(essentia.message ?? 'analysis failed');
    const result = essentia.result;
    if (models) Object.assign(result, { headBeats: models.headBeats, tailBeats: models.tailBeats, vocals: models.vocals });

    const ms = (a: number, b: number) => Math.round(b - a);
    const rhythm = models?.headGrid && models.tailGrid ? 'skipped' : models?.headGrid || models?.tailGrid ? 'one side' : 'both sides';
    trackLog.d(
      `automix analysis steps: fetch ${ms(started, fetched)}ms, decode ${ms(fetched, decoded)}ms, ` +
        (models ? `beats ${models.beatMs}ms + vocals ${models.vocalMs}ms (${models.threads} threads), ` : 'models failed, ') +
        `essentia ${ms(modelsDone, performance.now())}ms (rhythm ${rhythm})`,
      videoId,
    );
    return {
      fileKey: videoId,
      path: `youtube:${videoId}`,
      tags,
      durationSec,
      ...result,
      musicVideo,
      analysisVersion: ANALYSIS_VERSION,
    };
  }
}

/**
 * What the workers read from a song, decoded from its compressed bytes. A
 * function of its own so the decoded AudioBuffers (a 4-minute song is ~85 MB
 * as 44.1 kHz stereo floats) are out of scope, and collectable, before the
 * analysis waits on the workers.
 */
async function decodeForAnalysis(arrayBuffer: ArrayBuffer): Promise<{
  mono: Float32Array;
  durationSec: number;
  beatWindows: { offsetSec: number; pcm: Float32Array }[];
  vocalWindows: { offsetSec: number; left: Float32Array; right: Float32Array }[];
}> {
  // BitChord: one decoded copy of the song at a time (a 4-minute song is
  // ~85 MB as 44.1 kHz stereo floats), and only the windows the models read
  // are kept from each: the 22,050 Hz decode goes before the 44.1 kHz one.

  const beatWindows: { offsetSec: number; pcm: Float32Array }[] = [];
  // BitChord: the phone's models read the opening and the end. Beat This!
  // wants mono at 22,050 Hz (the browser's resampler, not decimation: an
  // aliased spectrogram gives a wrong grid, not a noisy one); open-unmix
  // stereo at 44.1 kHz.
  if (USE_BEAT_MODEL) {
    const beatCtx = new OfflineAudioContext({ numberOfChannels: 1, length: 1, sampleRate: BEAT_SR });
    const beatBuffer = await beatCtx.decodeAudioData(arrayBuffer.slice(0));
    const beatSec = beatBuffer.duration;
    const head = Math.round(Math.min(beatSec, BEAT_WINDOW_SEC) * BEAT_SR);
    beatWindows.push({ offsetSec: 0, pcm: monoRange(beatBuffer, 0, head) });
    if (beatSec > BEAT_WINDOW_SEC) {
      const from = beatSec - BEAT_WINDOW_SEC;
      beatWindows.push({ offsetSec: from, pcm: monoRange(beatBuffer, Math.round(from * BEAT_SR), beatBuffer.length) });
    }
  }

  const decodeCtx = new OfflineAudioContext({ numberOfChannels: 1, length: 1, sampleRate: ANALYSIS_SR });
  const buffer = await decodeCtx.decodeAudioData(arrayBuffer.slice(0));
  const mono = monoRange(buffer, 0, buffer.length);
  const durationSec = buffer.duration;

  const vocalWindows: { offsetSec: number; left: Float32Array; right: Float32Array }[] = [];
  if (USE_VOCAL_MODEL) {
    const left = buffer.getChannelData(0);
    const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
    // the opening a song is mixed in on and the end it is mixed out on (each
    // window ~22 s): one and two, where the song is long enough. The mask is
    // the slowest model; five windows took as long as both beat windows.
    const vocalStarts = [0].filter((s) => s + VOCAL_WINDOW_SEC <= durationSec);
    for (let k = 1; k <= 2; k++) {
      const start = durationSec - k * VOCAL_WINDOW_SEC;
      if (start >= VOCAL_WINDOW_SEC) vocalStarts.push(start);
    }
    for (const start of vocalStarts) {
      const a = Math.round(start * ANALYSIS_SR);
      const b = Math.min(left.length, a + Math.floor(VOCAL_WINDOW_SEC * ANALYSIS_SR));
      vocalWindows.push({ offsetSec: start, left: left.slice(a, b), right: right.slice(a, b) });
    }
  }

  return { mono, durationSec, beatWindows, vocalWindows };
}

/** Samples [from, to) of [buffer], downmixed to mono: only that range is copied. */
function monoRange(buffer: AudioBuffer, from: number, to: number): Float32Array {
  const channels = buffer.numberOfChannels;
  if (channels === 1) return buffer.getChannelData(0).slice(from, to);
  const out = new Float32Array(Math.max(0, to - from));
  for (let ch = 0; ch < channels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < out.length; i++) out[i]! += data[from + i]! / channels;
  }
  return out;
}

export const analyzer = new Analyzer();
