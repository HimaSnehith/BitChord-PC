import { create } from 'zustand';
import { desktop, type ScrobbleRules, type ScrobbleService, type ScrobbleSnapshot, type ScrobbleTrack } from '@/desktop';
import { getAudio, isRemote, onAutoHandoff, onTrackEnded, usePlayer } from '@/state/player';
import { trackLog } from './trackLog';

/**
 * Scrobbling to Last.fm, ListenBrainz and Resonance, as the phone does
 * (ScrobbleManager.kt, PlaybackService.kt). Desktop only: the accounts, the
 * signing and the queue live in the main process (desktop/src/scrobble.ts),
 * so Last.fm's secret never reaches the site. This side decides when a play
 * counts, from the time that actually sounded:
 *
 *  - Last.fm: a track longer than the minimum (30 s) counts once half of it,
 *    or three minutes, has played, whichever comes first. A pause stops the
 *    count and a seek doesn't add to it;
 *  - ListenBrainz: a track counts when it ends by itself — played to its end,
 *    repeated, or crossfaded or blended into the next — however much of it
 *    played; a skip never counts. "Playing now" goes on every start and resume;
 *  - Resonance: once its own share of the track (45% by default) has played,
 *    or when the track plays to its end.
 *
 * Each play counts once
 * per service; playing the song again is a new play. When this window is
 * only a remote for a phone (BitChord Connect), the phone scrobbles itself.
 */

export const scrobblingAvailable = !!desktop?.scrobbling;

export const useScrobbling = create<{ snapshot: ScrobbleSnapshot | null }>()(() => ({ snapshot: null }));

if (desktop?.scrobbling) {
  const api = desktop.scrobbling;
  api.onChange((snapshot) => useScrobbling.setState({ snapshot }));
  void api.snapshot().then((snapshot) => snapshot && useScrobbling.setState({ snapshot }));
}

/** Seconds that must sound before a play counts for Last.fm and ListenBrainz; null when it never will. */
export function scrobbleThresholdSec(durationSec: number, rules: ScrobbleRules): number | null {
  if (!(durationSec > 0) || durationSec <= rules.minDurationSec) return null;
  return Math.min(durationSec * rules.delayPercent, rules.delaySeconds);
}

/** Seconds that must sound before a play counts for Resonance; null when the length isn't known. */
export function resonanceThresholdSec(durationSec: number, percent: number): number | null {
  if (!(durationSec > 0)) return null;
  return (durationSec * Math.min(100, Math.max(1, percent))) / 100;
}

/**
 * Which services a play has now earned, given what it already counted for. [ended]: the
 * track finished by itself (its end, a repeat, a crossfade or blend into the next).
 */
export function servicesDue(
  heardSec: number,
  durationSec: number,
  snapshot: ScrobbleSnapshot,
  counted: ReadonlySet<ScrobbleService>,
  ended = false,
): ScrobbleService[] {
  const due: ScrobbleService[] = [];
  const shared = scrobbleThresholdSec(durationSec, snapshot.rules);
  if (shared !== null && heardSec >= shared) {
    if (snapshot.lastfm.connected && snapshot.lastfm.scrobble && !counted.has('lastfm')) due.push('lastfm');
  }
  // As on the phone: only a track that ended counts, and then whatever share of it played.
  if (ended && snapshot.listenbrainz.connected && snapshot.listenbrainz.enabled && !counted.has('listenbrainz')) due.push('listenbrainz');
  if (snapshot.resonance.connected && snapshot.resonance.enabled && !counted.has('resonance')) {
    const own = resonanceThresholdSec(durationSec, snapshot.resonance.thresholdPercent);
    // Played to its end is a listen even when the clock missed some of it.
    if ((own !== null && heardSec >= own) || (ended && heardSec > 0)) due.push('resonance');
  }
  return due;
}

const anyConnected = (s: ScrobbleSnapshot | null) => !!s && (s.lastfm.connected || s.listenbrainz.connected || s.resonance.connected);

interface Play {
  videoId: string;
  track: ScrobbleTrack;
  /** When it started sounding, Unix milliseconds: the services' identity for the play. */
  startedAtMs: number;
  heardSec: number;
  counted: Set<ScrobbleService>;
  /** "Now playing" is sent when it starts and again on each resume. */
  announced: boolean;
}

const TICK_MS = 1_000;
/** A tick late by more than this (a sleeping laptop) adds only this much. */
const MAX_TICK_SEC = 2;

function currentTrack(): { videoId: string; track: ScrobbleTrack } | null {
  const { nowPlaying, queue, index } = usePlayer.getState();
  if (!nowPlaying || !nowPlaying.title || !nowPlaying.artist) return null;
  const audio = getAudio();
  const durationSec = audio && Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : nowPlaying.durationSec || 0;
  return {
    videoId: nowPlaying.videoId,
    track: {
      title: nowPlaying.title,
      artist: nowPlaying.artist,
      album: queue[index]?.track.album?.name ?? null,
      durationSec,
    },
  };
}

/** Runs for the app's lifetime (AppShell); does nothing outside the desktop app. */
export function startScrobbling(): () => void {
  const api = desktop?.scrobbling;
  if (!api) return () => {};
  let play: Play | null = null;
  let lastTick = performance.now();

  const report = (current: Play, ended = false) => {
    const snapshot = useScrobbling.getState().snapshot;
    if (!snapshot) return;
    const due = servicesDue(current.heardSec, current.track.durationSec, snapshot, current.counted, ended);
    if (due.length === 0) return;
    for (const service of due) current.counted.add(service);
    trackLog.i(`scrobble: "${current.track.title}" counted for ${due.join(', ')}`);
    api.listen({ track: current.track, startedAt: Math.floor(current.startedAtMs / 1000), startedAtMs: current.startedAtMs, endedAtMs: Date.now(), services: due });
  };

  const tick = () => {
    const now = performance.now();
    const elapsedSec = Math.min(MAX_TICK_SEC, Math.max(0, (now - lastTick) / 1000));
    lastTick = now;
    if (!anyConnected(useScrobbling.getState().snapshot) || isRemote()) {
      play = null;
      return;
    }
    const current = currentTrack();
    if (!current) {
      play = null;
      return;
    }
    const playing = usePlayer.getState().status === 'playing';
    if (!play || play.videoId !== current.videoId) {
      // A track only starts counting once it sounds: a restored, paused track isn't a play yet.
      if (!playing) return;
      play = {
        videoId: current.videoId,
        track: current.track,
        startedAtMs: Date.now(),
        heardSec: 0,
        counted: new Set(),
        announced: false,
      };
    }
    // The length firms up once the stream loads.
    if (current.track.durationSec > 0) play.track.durationSec = current.track.durationSec;
    if (!playing) {
      play.announced = false;
      return;
    }
    play.heardSec += elapsedSec;
    if (!play.announced) {
      play.announced = true;
      api.nowPlaying(play.track, getAudio()?.currentTime ?? 0);
    }
    report(play);
  };

  const timer = setInterval(tick, TICK_MS);
  // Played to its end, or crossfaded or blended into the next: counted if it earned it,
  // and a repeat of the same song is a new play.
  const ended = () => {
    if (play && !isRemote()) report(play, true);
    play = null;
  };
  const offEnded = onTrackEnded(ended);
  const offHandoff = onAutoHandoff(ended);
  // A new track or a resume: answered at once rather than on the next tick.
  const offPlayer = usePlayer.subscribe((state, before) => {
    if (state.nowPlaying?.videoId !== before.nowPlaying?.videoId || state.status !== before.status) tick();
  });
  return () => {
    clearInterval(timer);
    offEnded();
    offHandoff();
    offPlayer();
  };
}

/** Account & Integrations' row: which scrobblers are connected. */
export function useScrobblingSummary(): string | null {
  return useScrobbling((state) => {
    const s = state.snapshot;
    if (!s) return null;
    const names = [s.lastfm.connected && 'Last.fm', s.listenbrainz.connected && 'ListenBrainz', s.resonance.connected && 'Resonance'].filter(Boolean);
    return names.length === 0 ? 'Off' : names.join(', ');
  });
}
