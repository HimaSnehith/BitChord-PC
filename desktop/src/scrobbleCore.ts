import { createHash } from 'node:crypto';

/**
 * The pure half of scrobbling (scrobble.ts holds the Electron half): signing a
 * Last.fm call, shaping ListenBrainz and Resonance bodies, and deciding what a
 * failed delivery means. These follow the phone's LastFM.kt,
 * ListenBrainzManager.kt, ResonanceManager.kt and ScrobbleRetry.kt, so a
 * listen reads the same wherever it was played.
 */

export type ScrobbleService = 'lastfm' | 'listenbrainz' | 'resonance';

export const SERVICES: ScrobbleService[] = ['lastfm', 'listenbrainz', 'resonance'];

/** One play, as the page reports it. */
export interface ScrobbleTrack {
  title: string;
  artist: string;
  album: string | null;
  /** 0 when unknown. */
  durationSec: number;
}

/** A listen accepted by the player and not yet by its service. */
export interface PendingScrobble {
  service: ScrobbleService;
  /** Which account it belongs to: a fingerprint, never the credential. */
  account: string;
  artist: string;
  track: string;
  album: string | null;
  durationSec: number;
  /** When the play started (Unix seconds): Last.fm's identity for it, ListenBrainz's listened_at. */
  startedAt: number;
  /** ListenBrainz's start_ms and end_ms, as the phone sends them (wall-clock milliseconds). */
  startMs?: number;
  endMs?: number;
  attempts: number;
  nextAttemptAt: number;
  queuedAt: number;
  lastError: string | null;
}

export type Delivery = { kind: 'sent' } | { kind: 'transient'; reason: string; retryAfterMs?: number } | { kind: 'permanent'; reason: string };

/** No HTTP answer at all: refused, timed out, no DNS. */
export const TRANSPORT_FAILURE = -1;

export const LASTFM_ENDPOINT = 'https://ws.audioscrobbler.com/2.0/';
export const LISTENBRAINZ_API = 'https://api.listenbrainz.org/1';

/** Nothing before 2002 is a real listen; a clock reading 1970 hasn't synced yet. */
const MIN_LISTEN_TIMESTAMP = 1_033_430_400;
const RATE_LIMIT_RETRY_MS = 15 * 60_000;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 6 * 60 * 60_000;

export const clampListenedAt = (sec: number, nowSec = Math.floor(Date.now() / 1000)) =>
  sec >= MIN_LISTEN_TIMESTAMP ? Math.floor(sec) : nowSec;

/**
 * The first credited artist, for services that read "A, B & C" as one name.
 * A name with no separator stays whole, so "AC/DC" is still AC/DC.
 */
export function primaryArtist(artist: string): string {
  const first = artist.split(/\s*,\s*|\s+&\s+|\s+＆\s+/, 1)[0]?.trim();
  return first || artist;
}

/** A short SHA-256 of a credential, to tell accounts apart without keeping the secret twice. */
export function fingerprint(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

// ---- Last.fm --------------------------------------------------------------------------

/** Last.fm's api_sig: every parameter but format, sorted by name, then the secret, MD5'd. */
export function lastfmSignature(params: Record<string, string>, secret: string): string {
  const text =
    Object.keys(params)
      .filter((key) => key !== 'format' && key !== 'callback')
      .sort()
      .map((key) => key + params[key])
      .join('') + secret;
  return createHash('md5').update(text, 'utf8').digest('hex');
}

/** The signed form body for one Last.fm method. */
export function lastfmBody(
  method: string,
  apiKey: string,
  secret: string,
  extra: Record<string, string> = {},
  sessionKey?: string | null,
): URLSearchParams {
  const params: Record<string, string> = { method, api_key: apiKey, ...extra };
  if (sessionKey) params.sk = sessionKey;
  const body = new URLSearchParams(params);
  body.set('api_sig', lastfmSignature(params, secret));
  body.set('format', 'json');
  return body;
}

export function lastfmAuthUrl(apiKey: string, token: string): string {
  return `https://www.last.fm/api/auth/?api_key=${encodeURIComponent(apiKey)}&token=${encodeURIComponent(token)}`;
}

/** auth.getSession before the person has approved the token. */
export const LASTFM_TOKEN_UNAUTHORIZED = 14;

/** Whether a getSession failure means "not approved yet" (or a blip) rather than an outcome. */
export function lastfmStillWaiting(code: number | null): boolean {
  return code === null || code === LASTFM_TOKEN_UNAUTHORIZED || code === 8 || code === 11 || code === 16 || (code >= 500 && code <= 599);
}

export function lastfmScrobbleParams(item: PendingScrobble): Record<string, string> {
  const params: Record<string, string> = {
    'artist[0]': item.artist,
    'track[0]': item.track,
    'timestamp[0]': String(item.startedAt),
  };
  if (item.album) params['album[0]'] = item.album;
  if (item.durationSec > 0) params['duration[0]'] = String(Math.round(item.durationSec));
  return params;
}

/**
 * A Last.fm failure as a retry decision. The codes are Last.fm's own (or the
 * HTTP status when there is no body): waiting can't fix a bad session or a
 * suspended key, but it can fix an outage or a rate limit.
 */
export function classifyLastfm(code: number | null, reason: string): Delivery {
  if (code === null) return { kind: 'transient', reason };
  if (code === 29 || code === 429) return { kind: 'transient', reason: 'rate limited', retryAfterMs: RATE_LIMIT_RETRY_MS };
  if (code === 408 || (code >= 500 && code <= 599)) return { kind: 'transient', reason };
  if (code === 8 || code === 11 || code === 16) return { kind: 'transient', reason };
  return { kind: 'permanent', reason };
}

// ---- ListenBrainz -----------------------------------------------------------------------

/**
 * A ListenBrainz submission, shaped as the phone's ListenBrainzManager sends it: a
 * finished listen carries listened_at and the play's start_ms/end_ms, "playing now" the
 * position it was sent at.
 */
export function listenBrainzBody(
  type: 'single' | 'playing_now',
  track: { artist: string; track: string; album: string | null; durationSec: number },
  timing: { listenedAt?: number; startMs?: number; endMs?: number; positionMs?: number } = {},
): string {
  const additional: Record<string, unknown> = {};
  // The API refuses a zero duration, and it is optional: sent only when known. Whole
  // seconds, as the phone's queue keeps it.
  if (track.durationSec > 0) additional.duration_ms = (type === 'single' ? Math.floor(track.durationSec) * 1000 : Math.round(track.durationSec * 1000));
  if (type === 'single') {
    additional.start_ms = Math.round(timing.startMs ?? (timing.listenedAt ?? 0) * 1000);
    additional.end_ms = Math.round(timing.endMs ?? timing.startMs ?? (timing.listenedAt ?? 0) * 1000);
  } else {
    additional.position_ms = Math.max(0, Math.round(timing.positionMs ?? 0));
  }
  additional.submission_client = 'BitChord';
  const metadata: Record<string, unknown> = { artist_name: track.artist, track_name: track.track };
  if (track.album) metadata.release_name = track.album;
  metadata.additional_info = additional;
  const listen: Record<string, unknown> = { track_metadata: metadata };
  if (type === 'single') listen.listened_at = clampListenedAt(timing.listenedAt ?? 0);
  return JSON.stringify({ listen_type: type, payload: [listen] });
}

export function classifyListenBrainz(status: number): Delivery {
  if (status >= 200 && status <= 299) return { kind: 'sent' };
  if (status === TRANSPORT_FAILURE) return { kind: 'transient', reason: 'no response' };
  if (status === 429) return { kind: 'transient', reason: 'rate limited', retryAfterMs: RATE_LIMIT_RETRY_MS };
  if (status === 401 || status === 403) return { kind: 'permanent', reason: 'token rejected' };
  if (status === 408 || (status >= 500 && status <= 599)) return { kind: 'transient', reason: `HTTP ${status}` };
  if (status >= 400 && status <= 499) return { kind: 'permanent', reason: `HTTP ${status}` };
  return { kind: 'transient', reason: `HTTP ${status}` };
}

// ---- Resonance ---------------------------------------------------------------------------

/**
 * A typed server address as a bare scheme://host[:port], or '' when there is
 * nothing usable. No default: scrobbling somewhere the listener never chose
 * would send their history to a stranger.
 */
export function normalizeResonanceServer(raw: string | null | undefined): string {
  let candidate = (raw ?? '').trim().replace(/\/+$/, '');
  if (!candidate) return '';
  if (!candidate.includes('://')) candidate = `https://${candidate}`;
  const at = candidate.indexOf('://');
  const scheme = candidate.slice(0, at).toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') return '';
  const rest = candidate.slice(at + 3);
  if (!rest || /[\s/]/.test(rest)) return '';
  return `${scheme}://${rest}`.slice(0, 500);
}

export function resonanceUrl(server: string, username: string, path: 'listens' | 'nowplaying' | 'profile'): string {
  return `${normalizeResonanceServer(server)}/api/v1/users/${encodeURIComponent(username.trim())}/${path}`;
}

export function resonanceListenBody(item: { artist: string; track: string; album: string | null; durationSec: number; startedAt: number }): string {
  const body: Record<string, unknown> = { artist: item.artist, track: item.track };
  if (item.album) body.album = item.album;
  if (item.durationSec > 0) body.duration_ms = Math.round(item.durationSec * 1000);
  body.listened_at = new Date(clampListenedAt(item.startedAt) * 1000).toISOString().replace('.000Z', 'Z');
  return JSON.stringify(body);
}

export function resonanceNowPlayingBody(track: ScrobbleTrack, artist: string, positionSec: number): string {
  // How long the state lives: the rest of the track, or a minute when its length isn't known.
  const expiresIn = track.durationSec > 0 ? Math.min(86_400, Math.max(1, Math.round(track.durationSec - Math.max(0, positionSec)))) : 60;
  const body: Record<string, unknown> = { artist, track: track.title };
  if (track.album) body.album = track.album;
  body.expires_in = expiresIn;
  return JSON.stringify(body);
}

/** 401/403/404: the server, username or key is wrong, and the same request won't get better. */
export function classifyResonance(status: number): Delivery {
  if (status >= 200 && status <= 299) return { kind: 'sent' };
  if (status === TRANSPORT_FAILURE) return { kind: 'transient', reason: 'no response' };
  if (status === 429) return { kind: 'transient', reason: 'rate limited', retryAfterMs: RATE_LIMIT_RETRY_MS };
  if (status === 401 || status === 403 || status === 404) return { kind: 'permanent', reason: 'credential rejected' };
  if (status === 408 || (status >= 500 && status <= 599)) return { kind: 'transient', reason: `HTTP ${status}` };
  if (status >= 400 && status <= 499) return { kind: 'permanent', reason: `HTTP ${status}` };
  return { kind: 'transient', reason: `HTTP ${status}` };
}

// ---- The queue ------------------------------------------------------------------------------

/** When a listen that failed [attempts] times is next worth trying. */
export function nextAttemptAt(attempts: number, now: number, retryAfterMs?: number): number {
  const backoff = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1));
  return now + Math.max(backoff, retryAfterMs ?? 0);
}

/** Two rows for one play (a doubled report) are one listen; the same song an hour later is not. */
export const scrobbleKey = (item: Pick<PendingScrobble, 'service' | 'account' | 'artist' | 'track' | 'startedAt'>) =>
  [item.service, item.account, item.artist, item.track, item.startedAt].join('\u0000');
