// Adapted from AutoMix's src/lib/engine/autodj.ts (https://github.com/heydavidf/automix),
// Copyright (C) 2026 David Finnegan. AGPL-3.0-only: see ../LICENSE and ../NOTICE.md.
//
// BitChord: AutoMix picks every next track from a local library. Here the
// queue decides what comes next, as on the phone, and only the playing and
// the next song are analysed, so AutoMix's selector isn't used. Tracks
// are analyzed from YouTube on the way (analysis/analyzer.ts); the planner
// (planner.ts) chooses and times each mix from both analyses, and a pair
// that isn't analysed in time crossfades into the outgoing song's end. The
// handoff to the incoming track happens at the blend's midpoint, where the
// phone's CrossfadeController hands over.
import type { TrackAnalysis } from '../analysis/types';
import { analyzer } from '../analysis/analyzer';
import type { Deck } from './deck';
import type { Candidate } from './selector';
import { planTransition, type MixPlan } from './planner';
import { describePlan, scheduleTransition, type TransitionPlan } from './transition-scheduler';
import { audioState, trace } from './trace';

export type AutoDJState = 'idle' | 'playing' | 'scheduled';

export interface QueuedTrack {
  videoId: string;
  title: string;
  artist: string;
  /** The album it is from, when known: two songs in a row from one album join gapless unless asked otherwise. */
  albumId?: string | null;
}

/** What the player gives the mix loop: its decks and its queue. */
export interface AutomixHost {
  ctx: AudioContext;
  /** The deck in front (the one the app shows and controls). */
  front(): Deck;
  back(): Deck;
  /** The track in front, if one is playing. */
  current(): QueuedTrack | null;
  /** What the queue plays next on its own (repeat and AutoPlay applied), or null at the end. */
  next(): QueuedTrack | null;
  /** Loads [videoId] onto the back deck, paused. Resolves false if it can't play. */
  loadBack(videoId: string): Promise<boolean>;
  /** The blend's midpoint: the incoming track becomes the one playing, as far as the app knows. */
  handoff(): void;
  /** The blend is over: the old deck can let go of its track. */
  finished(): void;
}

export interface AutoDJSnapshot {
  state: AutoDJState;
  currentKey: string | null;
  nextKey: string | null;
  nextLoaded: boolean;
  candidates: Candidate[];
  /** AudioContext time of the next blend start, when scheduled. */
  transitionAt: number | null;
  transitionDuration: number | null;
  plan: TransitionPlan | null;
  /**
   * The stretch of the playing (outgoing) track the next blend covers, in its
   * own seconds: planned while it is ahead, the real one once scheduled. For
   * the seek bar's highlight, as on the phone.
   */
  window: MixWindow | null;
  /** Seconds until the blend starts (negative once it has), when scheduled. */
  startsInSec: number | null;
  /** The outgoing track's beat at the rate it plays, for a pulse in time with the blend; null without a grid. */
  beatSec: number | null;
}

export interface MixWindow {
  videoId: string;
  startSec: number;
  endSec: number;
}

const PRELOAD_WINDOW_SEC = 60;
const SCHEDULE_WINDOW_SEC = 12;
const EMERGENCY_REMAINING_SEC = 10;
/** A seek leaving less than this of the song: no mix, a gapless join at its end. */
const SEEK_TOO_LATE_SEC = 10;
/** A mix that would start this soon (in track seconds) after where the user seeked to: a gapless join instead. */
const SEEK_GUARD_SEC = 10.5;

/**
 * The auto-mix loop: preload the queue's next track into the idle deck as
 * the mix-out point approaches, schedule the blend, flip decks, repeat. All
 * timing decisions read the active deck's timeline; the tick only decides,
 * the Web Audio clock executes.
 */
export class AutoDJ {
  transitionBars = 16;
  /** Mix two songs in a row from the same album too (off: they join gapless, as the album runs). */
  mixSameAlbum = false;

  private state: AutoDJState = 'idle';
  private history: string[] = [];
  private currentKey: string | null = null;
  private nextKey: string | null = null;
  private nextLoadedKey: string | null = null;
  private candidates: Candidate[] = [];
  private plan: TransitionPlan | null = null;
  private blend: { from: Deck; to: Deck; handedOff: boolean } | null = null;
  /** The deck a finished blend left gliding back to rate 1. */
  private settling: Deck | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private loadToken = 0;
  private window: MixWindow | null = null;
  /** Both songs of the coming mix are analysed (the seek bar shows nothing until they are). */
  private bothAnalyzed = false;
  private beatSec: number | null = null;
  /** The mix planned for the coming pair while it is still ahead (the overview's and the stats' preview). */
  private preview: TransitionPlan | null = null;
  /** Where the user last seeked to in the track in front, for the late-seek guard. */
  private seekTarget: { key: string; sec: number } | null = null;

  constructor(
    private host: AutomixHost,
    private onUpdate: (snap: AutoDJSnapshot) => void = () => {},
    private onTransition?: (from: TrackAnalysis, to: TrackAnalysis, plan: TransitionPlan, bars: number) => void,
  ) {}

  get snapshot(): AutoDJSnapshot {
    return {
      state: this.state,
      currentKey: this.currentKey,
      nextKey: this.nextKey,
      nextLoaded: this.nextKey !== null && this.nextLoadedKey === this.nextKey,
      candidates: this.candidates.slice(0, 8),
      transitionAt: this.plan?.t0 ?? null,
      transitionDuration: this.plan?.durationSec ?? null,
      plan: this.plan ?? this.preview,
      window: this.window,
      startsInSec: this.plan ? this.plan.t0 - this.host.ctx.currentTime : null,
      beatSec: this.beatSec,
    };
  }

  /**
   * The running mix's beat, for the seek bar's pulse: [phase] 0 on the beat,
   * rising to 1; null phase when the tempo isn't known. Null between mixes.
   */
  mixBeat(): { phase: number | null } | null {
    if (this.state !== 'scheduled' || !this.plan) return null;
    const now = this.host.ctx.currentTime;
    const { t0, durationSec } = this.plan;
    if (now < t0 || now > t0 + durationSec) return null;
    const beat = this.beatSec;
    if (!beat) return { phase: null };
    const x = (now - t0) / beat;
    return { phase: x - Math.floor(x) };
  }

  /** Normalized 0..1 progress through an active blend, or null between blends. */
  mixProgress(): number | null {
    if (this.state !== 'scheduled' || !this.plan) return null;
    const now = this.host.ctx.currentTime;
    const { t0, durationSec } = this.plan;
    if (now < t0 || durationSec <= 0) return null;
    return Math.min(1, Math.max(0, (now - t0) / durationSec));
  }

  /** True between scheduling a blend and its handoff: the back deck carries the next track. */
  get mixing(): boolean {
    return this.state === 'scheduled';
  }

  start(): void {
    if (this.state === 'idle') this.state = 'playing';
    this.timer ??= setInterval(() => void this.tick(), 1000);
    void this.tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.cancel();
    this.state = 'idle';
    this.push();
  }

  /**
   * The user took over (pause, seek, another track): drop the blend and the
   * preloaded deck. The deck in front plays on, at full volume and rate 1
   * once the glide is gone.
   */
  cancel(): void {
    this.loadToken++;
    if (this.blend) {
      this.blend.from.cancel();
      this.blend.to.cancel();
    }
    this.settling?.cancel();
    this.settling = null;
    this.window = null;
    this.blend = null;
    this.plan = null;
    this.preview = null;
    this.nextKey = null;
    this.nextLoadedKey = null;
    this.candidates = [];

    if (this.state === 'scheduled') this.state = 'playing';
    this.push();
  }

  /** The user seeked the track in front to [sec]: a mix that would start right after it is dropped for a gapless join. */
  noteSeek(sec: number): void {
    const key = this.host.current()?.videoId ?? this.currentKey;
    this.seekTarget = key ? { key, sec } : null;
  }

  /** The outgoing track ran out before the midpoint (a stalled stream): hand over now. */
  forceHandoff(): boolean {
    if (!this.blend || this.blend.handedOff) return false;
    this.blend.handedOff = true;
    this.host.handoff();
    return true;
  }

  private currentAnalysis(): TrackAnalysis | null {
    return this.currentKey ? analyzer.get(this.currentKey) : null;
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.state === 'idle') return;
    this.ticking = true;
    try {
      const now = this.host.ctx.currentTime;

      if (this.state === 'scheduled' && this.plan && this.blend) {
        const handoffAt = this.plan.t0 + this.plan.durationSec / 2;
        if (!this.blend.handedOff && now >= handoffAt) {
          this.blend.handedOff = true;
          trace(`HANDOFF now=${now.toFixed(2)} handoffAt=${handoffAt.toFixed(2)}`, `from ${audioState(this.blend.from.audio)}`, `to ${audioState(this.blend.to.audio)}`);
          this.host.handoff();
        }
        if (now > this.plan.t0 + this.plan.durationSec + 0.3) this.completeTransition();
        this.push();
        return;
      }

      const playing = this.host.current();
      const front = this.host.front();
      if (!playing || !front.isPlaying) return;
      if (playing.videoId !== this.currentKey) {
        // A new track in front that this loop didn't mix in (a tap, a skip).
        this.currentKey = playing.videoId;
        this.nextKey = null;
        this.nextLoadedKey = null;

        this.candidates = [];
        this.window = null;
        this.preview = null;
      }
      front.anchor();
      // the playing song first, even over the next song's analysis already under way
      analyzer.request(playing.videoId, tags(playing), true, true);

      const queued = this.host.next();
      if (!queued) {
        this.nextKey = null;
        this.window = null;
        this.preview = null;
        this.push();
        return;
      }
      if (queued.videoId !== this.nextKey) {
        this.nextKey = queued.videoId;
        this.nextLoadedKey = null;
        this.loadToken++;
      }
      analyzer.request(queued.videoId, tags(queued), true);
      // and the playing track ahead of it, if it's still waiting: its mix-out comes first
      analyzer.request(playing.videoId, tags(playing), true);

      // BitChord, as the phone: only with both songs analysed is there a mix
      // to plan. Until then nothing is drawn on the seek bar, and if they
      // aren't ready in time the song plays to its end and crossfades there
      // (a stub has no grid and no outro, so AutoMix's fallback lands at the
      // last 12 s) rather than cutting away mid-song.
      const rawCurrent = this.currentAnalysis();
      const liveDur = front.durationSec;
      if (!rawCurrent && liveDur <= 1) {
        // Audio element hasn't reported a valid duration yet; never treat it as a 0s track.
        this.window = null;
        this.push();
        return;
      }
      const currentTruncated = Boolean(rawCurrent && liveDur > 15 && rawCurrent.durationSec < liveDur - 15);
      const validCurrent = currentTruncated ? null : rawCurrent;
      const nextAnalysis = analyzer.get(queued.videoId);
      this.bothAnalyzed = validCurrent !== null && nextAnalysis !== null;
      const cur = this.bothAnalyzed
        ? validCurrent!
        : stubAnalysis(playing, liveDur > 1 ? liveDur : (validCurrent?.durationSec ?? 0));
      const remaining = this.timeToMixOut(cur, queued);
      if (!this.bothAnalyzed) this.window = null;

      if (this.nextKey && this.nextLoadedKey !== this.nextKey && remaining < PRELOAD_WINDOW_SEC) {
        await this.loadNext(this.nextKey);
        if (this.state !== 'playing' || this.host.current()?.videoId !== this.currentKey || this.host.next()?.videoId !== this.nextKey) {
          this.push();
          return;
        }
      }

      const remainingNow = this.timeToMixOut(cur, queued);
      if (!this.bothAnalyzed) this.window = null;
      const ready = this.nextKey !== null && this.nextLoadedKey === this.nextKey;
      if (ready && (remainingNow < SCHEDULE_WINDOW_SEC || this.trackRemaining() < EMERGENCY_REMAINING_SEC)) {
        this.scheduleBlend(cur, queued);
      }
      this.push();
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Why the coming join must be gapless whatever the analysis says, or null:
   * two songs in a row from one album (unless mixSameAlbum), or a seek that
   * left too little of the song, or landed just before the mix would start.
   */
  private seamReason(cur: TrackAnalysis, queued: QueuedTrack, mixOutSec: number | null): string | null {
    const playing = this.host.current();
    if (!this.mixSameAlbum && playing?.albumId && queued.albumId && playing.albumId === queued.albumId) {
      return 'same album: gapless, as the album runs';
    }
    const seek = this.seekTarget;
    if (seek && seek.key === cur.fileKey) {
      if (cur.durationSec - seek.sec < SEEK_TOO_LATE_SEC) return 'seeked too near the end: gapless';
      if (mixOutSec !== null && seek.sec < mixOutSec && mixOutSec < seek.sec + SEEK_GUARD_SEC - 1e-6) {
        return 'seeked just before the mix: gapless';
      }
    }
    return null;
  }

  /** Plans the coming mix as it stands now (the same plan the scheduler will make). */
  private planNow(cur: TrackAnalysis, queued: QueuedTrack): MixPlan {
    const front = this.host.front();
    const now = this.host.ctx.currentTime;
    const pos = Math.max(0, front.expectedTrackTime ?? front.reportedTrackTime);
    const next = this.bothAnalyzed && this.nextKey ? analyzer.get(this.nextKey) : null;
    const input = {
      out: cur,
      in: next ?? stubAnalysis(queued, this.host.back().durationSec),
      haveAnalysis: this.bothAnalyzed && next !== null,
      earliestOutSec: pos,
      outRate: front.timeline.rateAt(now) || 1,
      maxBars: this.transitionBars,
      inDeckDurationSec: this.host.back().durationSec,
    };
    const natural = planTransition(input);
    const seamReason = this.seamReason(cur, queued, natural.mixOutTrackTime);
    return seamReason ? planTransition({ ...input, seamReason }) : natural;
  }

  /** Output seconds until the planned blend starts on the active deck; sets the seek bar's window. */
  private timeToMixOut(cur: TrackAnalysis, queued: QueuedTrack): number {
    const front = this.host.front();
    const now = this.host.ctx.currentTime;
    const pos = Math.max(0, front.expectedTrackTime ?? front.reportedTrackTime);
    const outRate = front.timeline.rateAt(now) || 1;
    const mix = this.planNow(cur, queued);
    this.window = { videoId: cur.fileKey, startSec: mix.mixOutTrackTime, endSec: mix.mixOutTrackTime + mix.durationSec * outRate };
    this.beatSec = mix.beatSec;
    const t0 = front.timeline.ctxTimeAt(mix.mixOutTrackTime, now);
    this.preview = this.bothAnalyzed ? describePlan(mix, t0 ?? now + (mix.mixOutTrackTime - pos) / outRate) : null;
    return t0 === null ? Math.max(0, (mix.mixOutTrackTime - pos) / outRate) : Math.max(0, t0 - now);
  }

  private trackRemaining(): number {
    const front = this.host.front();
    if (front.durationSec <= 1) return Infinity;
    const pos = Math.max(0, front.expectedTrackTime ?? front.reportedTrackTime);
    return Math.max(0, front.durationSec - pos);
  }

  private async loadNext(videoId: string): Promise<void> {
    const token = ++this.loadToken;
    const ok = await this.host.loadBack(videoId);
    if (token !== this.loadToken) return; // superseded by cancel() or a newer load
    if (ok) this.nextLoadedKey = videoId;
    else this.nextKey = null;
  }

  private scheduleBlend(cur: TrackAnalysis, queued: QueuedTrack): void {
    if (!this.nextKey || this.host.next()?.videoId !== this.nextKey || queued.videoId !== this.nextKey) return;
    const from = this.host.front();
    const to = this.host.back();
    const real = this.bothAnalyzed ? analyzer.get(this.nextKey) : null;
    const next = real ?? stubAnalysis(queued, to.durationSec);
    // The outgoing deck runs free (only its scheduled stop applies); the incoming one follows it.
    to.lock(from);
    to.setVolume(1);
    to.eq.reset();
    to.resetSweep();
    const natural = this.planNow(cur, queued);
    this.plan = scheduleTransition({
      from,
      to,
      fromAnalysis: cur,
      toAnalysis: next,
      haveAnalysis: this.bothAnalyzed && real !== null,
      bars: this.transitionBars,
      seamReason: natural.style === 'seam' ? natural.decision.why : null,
    });
    this.preview = null;
    this.blend = { from, to, handedOff: false };
    const outRate = from.timeline.rateAt(this.host.ctx.currentTime) || 1;
    this.window = {
      videoId: cur.fileKey,
      startSec: this.plan.mixOutTrackTime,
      endSec: this.plan.mixOutTrackTime + this.plan.durationSec * outRate,
    };
    if (!this.bothAnalyzed) this.window = null;
    this.state = 'scheduled';
    this.onTransition?.(cur, next, this.plan, this.transitionBars);
    trace(
      `BLEND planned (${this.plan.style} by ${this.plan.strategy}${this.plan.reason ? `: ${this.plan.reason}` : ''}): mixOut=${this.plan.mixOutTrackTime.toFixed(2)} mixIn=${this.plan.mixInTrackTime.toFixed(2)} rate=${this.plan.rate.toFixed(3)} duration=${this.plan.durationSec.toFixed(2)} t0=${this.plan.t0.toFixed(2)}`,
      `front ${audioState(from.audio)}`,
      `back ${audioState(to.audio)}`,
    );
  }

  private completeTransition(): void {
    const blend = this.blend;
    if (blend) {
      trace(
        `COMPLETE now=${this.host.ctx.currentTime.toFixed(2)}`,
        `from ${audioState(blend.from.audio)}`,
        `to ${audioState(blend.to.audio)}`,
      );
    }
    if (blend) {
      if (!blend.handedOff) this.host.handoff();
      blend.from.cancel();
      blend.to.unfollow();
      // the incoming deck keeps its rate glide (posted up to ~24 s ahead); it
      // releases itself once that is played out
      this.settling = blend.to;
      releaseWhenSettled(blend.to, () => this.settling === blend.to);
    }
    if (this.currentKey) this.history.unshift(this.currentKey);
    if (this.nextKey) this.history.unshift(this.nextKey);
    this.history.length = Math.min(this.history.length, 50);
    this.currentKey = this.nextKey;
    this.nextKey = null;
    this.nextLoadedKey = null;
    this.plan = null;
    this.preview = null;
    this.seekTarget = null;
    this.blend = null;
    this.window = null;
    this.candidates = [];

    this.state = 'playing';
    if (blend) this.host.finished();
  }

  private push(): void {
    this.onUpdate(this.snapshot);
  }
}

function tags(t: QueuedTrack) {
  return { title: t.title, artist: t.artist };
}

/** A track with no analysis yet: no grid, so the scheduler takes AutoMix's plain-crossfade fallback. */
function stubAnalysis(t: QueuedTrack, durationSec: number): TrackAnalysis {
  return {
    fileKey: t.videoId,
    path: `youtube:${t.videoId}`,
    tags: tags(t),
    durationSec,
    bpm: null,
    beatIntervalSec: null,
    firstDownbeatSec: null,
    gridConfidence: 0,
    camelot: null,
    keyName: null,
    keyConfidence: 0,
    energy: 0.5,
    energyCurve: [],
    introEndSec: null,
    outroStartSec: null,
    analysisVersion: 0,
  };
}

/** The glide's last step lands at blend end + 24 s; hold the servo until no rate change is left ahead. */
function releaseWhenSettled(deck: Deck, isCurrent: () => boolean) {
  const check = () => {
    if (!isCurrent()) return;
    const now = deck.ctx.currentTime;
    if (Math.abs(deck.timeline.rateAt(now + 60) - deck.timeline.rateAt(now)) < 1e-6) deck.release();
    else setTimeout(check, 1000);
  };
  setTimeout(check, 1000);
}
