import { app, ipcMain, net, safeStorage, type BrowserWindow } from 'electron';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openExternally } from './windows';
import {
  classifyLastfm,
  classifyListenBrainz,
  classifyResonance,
  clampListenedAt,
  fingerprint,
  LASTFM_ENDPOINT,
  lastfmAuthUrl,
  lastfmBody,
  lastfmScrobbleParams,
  lastfmStillWaiting,
  listenBrainzBody,
  LISTENBRAINZ_API,
  nextAttemptAt,
  normalizeResonanceServer,
  primaryArtist,
  resonanceListenBody,
  resonanceNowPlayingBody,
  resonanceUrl,
  scrobbleKey,
  SERVICES,
  TRANSPORT_FAILURE,
  type Delivery,
  type PendingScrobble,
  type ScrobbleService,
  type ScrobbleTrack,
} from './scrobbleCore';

/**
 * Scrobbling to Last.fm, ListenBrainz and Resonance, as the phone does
 * (data/scrobbling/*.kt). The page decides when a play counts
 * (app/src/playback/scrobbling.ts); this side holds the accounts, signs and
 * sends, and keeps every listen in a queue on disk until its service takes
 * it, so a dropped connection or a quit doesn't lose plays.
 *
 * Here and not in the page because Last.fm's calls are signed with the app's
 * shared secret, which has to stay out of the site, and because a
 * self-hosted Resonance server needn't allow the page's origin. Credentials
 * are sealed with the OS keychain (safeStorage) and never go back to the page.
 *
 * Last.fm signs in on the web, as on the phone: auth.getToken, the person
 * approves it on last.fm in their browser, and auth.getSession is asked until
 * it says yes. The key and secret are compiled in from BITCHORD_LASTFM_API_KEY
 * and BITCHORD_LASTFM_SECRET (app/.env.local, or the CI secrets).
 */

declare const __LASTFM_API_KEY__: string;
declare const __LASTFM_SECRET__: string;

const lastfmKey = () => (process.env.BITCHORD_LASTFM_API_KEY || (typeof __LASTFM_API_KEY__ === 'string' ? __LASTFM_API_KEY__ : '')).trim();
const lastfmSecret = () => (process.env.BITCHORD_LASTFM_SECRET || (typeof __LASTFM_SECRET__ === 'string' ? __LASTFM_SECRET__ : '')).trim();

const USER_AGENT = `BitChord/${app.getVersion()} (https://github.com/TeamBitChord/BitChord-PC)`;
const REQUEST_TIMEOUT_MS = 20_000;
const SIGN_IN_POLL_MS = 2_500;
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
/** Last.fm ignores scrobbles older than two weeks, and so does a queue that has waited that long. */
const MAX_QUEUE_AGE_MS = 14 * 24 * 60 * 60_000;
const MAX_QUEUE = 2_000;
const MAX_TEXT = 1_024;

export const DEFAULT_RESONANCE_THRESHOLD = 45;

type FromPage = (event: { sender: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null }) => boolean;

// ---- What's kept on disk ------------------------------------------------------------

interface Sealed {
  sealed: boolean;
  data: string;
}

interface Rules {
  /** A track this long or shorter is never scrobbled. */
  minDurationSec: number;
  /** How much of a track must play before it counts… */
  delayPercent: number;
  /** …or this many seconds, whichever comes first. */
  delaySeconds: number;
}

interface Stored {
  lastfm: { username: string | null; session: Sealed | null; scrobble: boolean; nowPlaying: boolean; primaryArtistOnly: boolean };
  listenbrainz: { username: string | null; token: Sealed | null; enabled: boolean; primaryArtistOnly: boolean };
  resonance: {
    server: string;
    username: string;
    apiKey: Sealed | null;
    enabled: boolean;
    nowPlaying: boolean;
    primaryArtistOnly: boolean;
    thresholdPercent: number;
  };
  rules: Rules;
  outbox: PendingScrobble[];
}

const DEFAULTS: Stored = {
  lastfm: { username: null, session: null, scrobble: true, nowPlaying: true, primaryArtistOnly: false },
  listenbrainz: { username: null, token: null, enabled: true, primaryArtistOnly: false },
  resonance: {
    server: '',
    username: '',
    apiKey: null,
    enabled: true,
    nowPlaying: true,
    primaryArtistOnly: false,
    thresholdPercent: DEFAULT_RESONANCE_THRESHOLD,
  },
  rules: { minDurationSec: 30, delayPercent: 0.5, delaySeconds: 180 },
  outbox: [],
};

function seal(text: string): Sealed {
  if (safeStorage.isEncryptionAvailable()) return { sealed: true, data: safeStorage.encryptString(text).toString('base64') };
  return { sealed: false, data: text };
}

function unseal(value: Sealed | null | undefined): string | null {
  if (!value) return null;
  try {
    return value.sealed ? safeStorage.decryptString(Buffer.from(value.data, 'base64')) : value.data;
  } catch {
    return null;
  }
}

let stored: Stored | null = null;
const storeFile = () => join(app.getPath('userData'), 'bitchord-scrobbling.json');

function readStore(): Stored {
  if (stored) return stored;
  let raw: Partial<Stored> = {};
  try {
    raw = JSON.parse(readFileSync(storeFile(), 'utf8')) as Partial<Stored>;
  } catch {
    // First run, or unreadable: start empty.
  }
  stored = {
    lastfm: { ...DEFAULTS.lastfm, ...raw.lastfm },
    listenbrainz: { ...DEFAULTS.listenbrainz, ...raw.listenbrainz },
    resonance: { ...DEFAULTS.resonance, ...raw.resonance },
    rules: { ...DEFAULTS.rules, ...raw.rules },
    outbox: Array.isArray(raw.outbox) ? raw.outbox : [],
  };
  return stored;
}

function writeStore(): void {
  if (!stored) return;
  const file = storeFile();
  try {
    writeFileSync(`${file}.tmp`, JSON.stringify(stored));
    renameSync(`${file}.tmp`, file);
  } catch (error) {
    console.error('BitChord: failed saving scrobbling settings', error);
  }
}

// ---- Accounts ------------------------------------------------------------------------

function lastfmSession(): string | null {
  return unseal(readStore().lastfm.session);
}

function listenBrainzToken(): string | null {
  return unseal(readStore().listenbrainz.token);
}

function resonanceCredentials(): { server: string; username: string; apiKey: string } | null {
  const { server, username, apiKey } = readStore().resonance;
  const key = unseal(apiKey);
  const base = normalizeResonanceServer(server);
  if (!base || !username.trim() || !key) return null;
  return { server: base, username: username.trim(), apiKey: key };
}

/** The account a queued listen belongs to, or '' when that service isn't connected. */
function accountOf(service: ScrobbleService): string {
  const store = readStore();
  if (service === 'lastfm') {
    const session = lastfmSession();
    return session ? `lastfm:${store.lastfm.username || fingerprint(session)}` : '';
  }
  if (service === 'listenbrainz') {
    const token = listenBrainzToken();
    return token ? `listenbrainz:${fingerprint(token)}` : '';
  }
  // The server, username and key all name the destination: a listen queued for one server never goes to another.
  const resonance = resonanceCredentials();
  return resonance ? `resonance:${fingerprint(`${resonance.server}\u0000${resonance.username}\u0000${resonance.apiKey}`)}` : '';
}

function scrobbling(service: ScrobbleService): boolean {
  const store = readStore();
  const on = service === 'lastfm' ? store.lastfm.scrobble : service === 'listenbrainz' ? store.listenbrainz.enabled : store.resonance.enabled;
  return on && accountOf(service) !== '';
}

function artistFor(service: ScrobbleService, artist: string): string {
  const store = readStore();
  const primaryOnly =
    service === 'lastfm'
      ? store.lastfm.primaryArtistOnly
      : service === 'listenbrainz'
        ? store.listenbrainz.primaryArtistOnly
        : store.resonance.primaryArtistOnly;
  return primaryOnly ? primaryArtist(artist) : artist;
}

// ---- What the page sees ----------------------------------------------------------------

export interface ScrobbleSnapshot {
  lastfm: {
    /** Whether this build has Last.fm's API key at all. */
    available: boolean;
    username: string | null;
    connected: boolean;
    scrobble: boolean;
    nowPlaying: boolean;
    primaryArtistOnly: boolean;
    /** Waiting for the person to approve BitChord on last.fm. */
    signingIn: boolean;
    error: string | null;
  };
  listenbrainz: { connected: boolean; username: string | null; enabled: boolean; primaryArtistOnly: boolean };
  resonance: {
    connected: boolean;
    server: string;
    username: string;
    enabled: boolean;
    nowPlaying: boolean;
    primaryArtistOnly: boolean;
    thresholdPercent: number;
  };
  rules: Rules;
  /** Listens still waiting for their service. */
  pending: number;
}

let signIn: { cancelled: boolean } | null = null;
let signInError: string | null = null;
let push: (snapshot: ScrobbleSnapshot) => void = () => {};

function snapshot(): ScrobbleSnapshot {
  const store = readStore();
  return {
    lastfm: {
      available: !!lastfmKey() && !!lastfmSecret(),
      username: store.lastfm.username,
      connected: !!lastfmSession(),
      scrobble: store.lastfm.scrobble,
      nowPlaying: store.lastfm.nowPlaying,
      primaryArtistOnly: store.lastfm.primaryArtistOnly,
      signingIn: !!signIn,
      error: signInError,
    },
    listenbrainz: {
      connected: !!listenBrainzToken(),
      username: store.listenbrainz.username,
      enabled: store.listenbrainz.enabled,
      primaryArtistOnly: store.listenbrainz.primaryArtistOnly,
    },
    resonance: {
      connected: !!resonanceCredentials(),
      server: store.resonance.server,
      username: store.resonance.username,
      enabled: store.resonance.enabled,
      nowPlaying: store.resonance.nowPlaying,
      primaryArtistOnly: store.resonance.primaryArtistOnly,
      thresholdPercent: store.resonance.thresholdPercent,
    },
    rules: { ...store.rules },
    pending: store.outbox.length,
  };
}

const changed = () => push(snapshot());

// ---- HTTP ----------------------------------------------------------------------------------

async function request(url: string, init: RequestInit): Promise<{ status: number; text: string }> {
  try {
    const response = await net.fetch(url, {
      ...init,
      headers: { 'User-Agent': USER_AGENT, ...(init.headers as Record<string, string>) },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return { status: response.status, text: await response.text().catch(() => '') };
  } catch {
    return { status: TRANSPORT_FAILURE, text: '' };
  }
}

class LastfmError extends Error {
  constructor(
    readonly code: number | null,
    message: string,
  ) {
    super(message);
  }
}

/** One signed Last.fm call; its JSON, or a LastfmError with Last.fm's own code. */
async function lastfm(method: string, extra: Record<string, string> = {}, sessionKey?: string | null): Promise<Record<string, unknown>> {
  const apiKey = lastfmKey();
  const secret = lastfmSecret();
  if (!apiKey || !secret) throw new LastfmError(10, 'Last.fm isn’t set up in this build');
  const { status, text } = await request(LASTFM_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: lastfmBody(method, apiKey, secret, extra, sessionKey).toString(),
  });
  if (status === TRANSPORT_FAILURE) throw new LastfmError(null, 'no response');
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Not JSON: judged by the status below.
  }
  // Last.fm's own code first: a refusal is an HTTP 403 *and* a body saying why.
  if (json && typeof json.error === 'number') throw new LastfmError(json.error, String(json.message ?? `Last.fm error ${json.error}`));
  if (status < 200 || status > 299 || !json) throw new LastfmError(status, `HTTP ${status}`);
  return json;
}

// ---- Signing in ----------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function connectLastfm(): Promise<void> {
  if (signIn) return;
  const attempt = { cancelled: false };
  signIn = attempt;
  signInError = null;
  changed();
  try {
    const { token } = (await lastfm('auth.getToken')) as { token?: string };
    if (!token) throw new LastfmError(null, 'Last.fm didn’t issue a sign-in token');
    if (attempt.cancelled) return;
    openExternally(lastfmAuthUrl(lastfmKey(), token));
    const deadline = Date.now() + SIGN_IN_TIMEOUT_MS;
    for (;;) {
      await sleep(SIGN_IN_POLL_MS);
      if (attempt.cancelled) return;
      try {
        const answer = (await lastfm('auth.getSession', { token })) as { session?: { name?: string; key?: string } };
        if (attempt.cancelled) return;
        if (!answer.session?.key) throw new LastfmError(null, 'Last.fm sent no session');
        const store = readStore();
        store.lastfm.session = seal(answer.session.key);
        store.lastfm.username = answer.session.name ?? null;
        store.lastfm.scrobble = true;
        writeStore();
        return;
      } catch (error) {
        const code = error instanceof LastfmError ? error.code : null;
        if (!lastfmStillWaiting(code)) throw error;
        if (Date.now() > deadline) throw new LastfmError(15, 'Sign-in timed out. Try again.');
      }
    }
  } catch (error) {
    if (!attempt.cancelled) signInError = error instanceof Error ? error.message : String(error);
  } finally {
    if (signIn === attempt) signIn = null;
    changed();
  }
}

async function connectListenBrainz(rawToken: unknown): Promise<{ ok: boolean; error?: string }> {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!token || token.length > 200) return { ok: false, error: 'Paste your user token from listenbrainz.org/settings.' };
  const { status, text } = await request(`${LISTENBRAINZ_API}/validate-token`, { headers: { Authorization: `Token ${token}` } });
  if (status === TRANSPORT_FAILURE) return { ok: false, error: 'Couldn’t reach ListenBrainz. Check your connection.' };
  let answer: { valid?: boolean; user_name?: string } = {};
  try {
    answer = JSON.parse(text) as typeof answer;
  } catch {
    // Judged below.
  }
  if (!answer.valid) return { ok: false, error: 'ListenBrainz didn’t accept that token.' };
  const store = readStore();
  store.listenbrainz.token = seal(token);
  store.listenbrainz.username = answer.user_name ?? null;
  store.listenbrainz.enabled = true;
  writeStore();
  changed();
  return { ok: true };
}

async function connectResonance(raw: unknown): Promise<{ ok: boolean; error?: string }> {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const server = normalizeResonanceServer(typeof input.server === 'string' ? input.server : '');
  const username = typeof input.username === 'string' ? input.username.trim() : '';
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (!server) return { ok: false, error: 'Enter your server’s address, like https://resonance.example.com.' };
  if (!username || !apiKey) return { ok: false, error: 'Enter your username and API key.' };
  const { status } = await request(resonanceUrl(server, username, 'profile'), { headers: { Authorization: `Bearer ${apiKey}` } });
  if (status === TRANSPORT_FAILURE) return { ok: false, error: 'Couldn’t reach that server.' };
  if (status < 200 || status > 299) return { ok: false, error: `The server didn’t accept those details (HTTP ${status}).` };
  const store = readStore();
  store.resonance.server = server;
  store.resonance.username = username;
  store.resonance.apiKey = seal(apiKey);
  store.resonance.enabled = true;
  writeStore();
  changed();
  return { ok: true };
}

function disconnect(service: unknown): void {
  if (typeof service !== 'string' || !SERVICES.includes(service as ScrobbleService)) return;
  const store = readStore();
  if (service === 'lastfm') {
    if (signIn) signIn.cancelled = true;
    signIn = null;
    signInError = null;
    store.lastfm.session = null;
    store.lastfm.username = null;
  } else if (service === 'listenbrainz') {
    store.listenbrainz.token = null;
    store.listenbrainz.username = null;
  } else {
    store.resonance.apiKey = null;
  }
  // The queued listens belong to the account that just left.
  store.outbox = store.outbox.filter((item) => item.service !== service);
  writeStore();
  changed();
}

/** Toggles and rules from Settings; anything else is ignored. */
function applySettings(raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const change = raw as Record<string, Record<string, unknown> | undefined>;
  const store = readStore();
  const bools = <T extends object>(target: T, source: Record<string, unknown> | undefined, keys: (keyof T & string)[]) => {
    for (const key of keys) if (typeof source?.[key] === 'boolean') (target as Record<string, unknown>)[key] = source[key];
  };
  bools(store.lastfm, change.lastfm, ['scrobble', 'nowPlaying', 'primaryArtistOnly']);
  bools(store.listenbrainz, change.listenbrainz, ['enabled', 'primaryArtistOnly']);
  bools(store.resonance, change.resonance, ['enabled', 'nowPlaying', 'primaryArtistOnly']);
  const threshold = change.resonance?.thresholdPercent;
  if (typeof threshold === 'number' && Number.isFinite(threshold)) store.resonance.thresholdPercent = Math.round(Math.min(100, Math.max(10, threshold)));
  const rules = change.rules;
  if (typeof rules?.minDurationSec === 'number' && Number.isFinite(rules.minDurationSec))
    store.rules.minDurationSec = Math.round(Math.min(600, Math.max(0, rules.minDurationSec)));
  if (typeof rules?.delayPercent === 'number' && Number.isFinite(rules.delayPercent))
    store.rules.delayPercent = Math.min(1, Math.max(0.1, rules.delayPercent));
  if (typeof rules?.delaySeconds === 'number' && Number.isFinite(rules.delaySeconds))
    store.rules.delaySeconds = Math.round(Math.min(1_200, Math.max(30, rules.delaySeconds)));
  writeStore();
  changed();
}

// ---- Plays from the page ---------------------------------------------------------------------

function readTrack(raw: unknown): ScrobbleTrack | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, MAX_TEXT) : '');
  const title = text(t.title);
  const artist = text(t.artist);
  if (!title || !artist) return null;
  const durationSec = typeof t.durationSec === 'number' && Number.isFinite(t.durationSec) && t.durationSec > 0 ? t.durationSec : 0;
  return { title, artist, album: text(t.album) || null, durationSec };
}

/** "Now playing" on every service that has it on. Best effort: nothing is queued. */
function nowPlaying(rawTrack: unknown, rawPosition: unknown): void {
  const track = readTrack(rawTrack);
  if (!track) return;
  const positionSec = typeof rawPosition === 'number' && Number.isFinite(rawPosition) ? rawPosition : 0;
  const store = readStore();
  if (scrobbling('lastfm') && store.lastfm.nowPlaying) {
    const extra: Record<string, string> = { artist: artistFor('lastfm', track.artist), track: track.title };
    if (track.album) extra.album = track.album;
    if (track.durationSec > 0) extra.duration = String(Math.round(track.durationSec));
    void lastfm('track.updateNowPlaying', extra, lastfmSession()).catch(() => undefined);
  }
  const token = listenBrainzToken();
  // ListenBrainz has no switch for it on the phone: on whenever submitting is.
  if (token && scrobbling('listenbrainz')) {
    const body = listenBrainzBody(
      'playing_now',
      { artist: artistFor('listenbrainz', track.artist), track: track.title, album: track.album, durationSec: track.durationSec },
      { positionMs: positionSec * 1000 },
    );
    void request(`${LISTENBRAINZ_API}/submit-listens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Token ${token}` },
      body,
    });
  }
  const resonance = resonanceCredentials();
  if (resonance && scrobbling('resonance') && store.resonance.nowPlaying) {
    void request(resonanceUrl(resonance.server, resonance.username, 'nowplaying'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${resonance.apiKey}` },
      body: resonanceNowPlayingBody(track, artistFor('resonance', track.artist), positionSec),
    });
  }
}

/** A play that counted, for [services]: queued on disk first, then sent. */
function listen(raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const input = raw as Record<string, unknown>;
  const track = readTrack(input.track);
  const startedAtRaw = typeof input.startedAt === 'number' && Number.isFinite(input.startedAt) ? input.startedAt : 0;
  const services = Array.isArray(input.services) ? input.services.filter((s): s is ScrobbleService => SERVICES.includes(s)) : [];
  if (!track || services.length === 0) return;
  const store = readStore();
  const startedAt = clampListenedAt(startedAtRaw);
  const ms = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined);
  const startMs = ms(input.startedAtMs);
  const endMs = ms(input.endedAtMs);
  const now = Date.now();
  const keys = new Set(store.outbox.map(scrobbleKey));
  let added = false;
  for (const service of services) {
    if (!scrobbling(service)) continue;
    const item: PendingScrobble = {
      service,
      account: accountOf(service),
      artist: artistFor(service, track.artist),
      track: track.title,
      album: track.album,
      durationSec: track.durationSec,
      startedAt,
      ...(service === 'listenbrainz' && { startMs: startMs ?? startedAt * 1000, endMs: endMs ?? Date.now() }),
      attempts: 0,
      nextAttemptAt: 0,
      queuedAt: now,
      lastError: null,
    };
    const key = scrobbleKey(item);
    if (keys.has(key)) continue;
    keys.add(key);
    store.outbox.push(item);
    added = true;
  }
  if (!added) return;
  if (store.outbox.length > MAX_QUEUE) store.outbox.splice(0, store.outbox.length - MAX_QUEUE);
  writeStore();
  changed();
  void flush();
}

// ---- Delivery ----------------------------------------------------------------------------------

async function deliver(item: PendingScrobble): Promise<Delivery> {
  if (item.service === 'lastfm') {
    const session = lastfmSession();
    if (!session) return { kind: 'permanent', reason: 'signed out' };
    try {
      await lastfm('track.scrobble', lastfmScrobbleParams(item), session);
      return { kind: 'sent' };
    } catch (error) {
      return classifyLastfm(error instanceof LastfmError ? error.code : null, error instanceof Error ? error.message : String(error));
    }
  }
  if (item.service === 'listenbrainz') {
    const token = listenBrainzToken();
    if (!token) return { kind: 'permanent', reason: 'signed out' };
    const { status } = await request(`${LISTENBRAINZ_API}/submit-listens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Token ${token}` },
      body: listenBrainzBody(
        'single',
        { artist: item.artist, track: item.track, album: item.album, durationSec: item.durationSec },
        { listenedAt: item.startedAt, startMs: item.startMs, endMs: item.endMs },
      ),
    });
    return classifyListenBrainz(status);
  }
  const resonance = resonanceCredentials();
  if (!resonance) return { kind: 'permanent', reason: 'signed out' };
  const { status } = await request(resonanceUrl(resonance.server, resonance.username, 'listens'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${resonance.apiKey}` },
    body: resonanceListenBody(item),
  });
  return classifyResonance(status);
}

let flushing: Promise<void> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

/** Sends everything due, then wakes up for whatever is left. One pass at a time. */
function flush(): Promise<void> {
  if (flushing) return flushing.then(() => flush());
  flushing = (async () => {
    clearTimeout(retryTimer);
    const store = readStore();
    const now = Date.now();
    // Only listens for an account that is still here and still scrobbling; nothing older than Last.fm keeps.
    const live = new Set(SERVICES.filter(scrobbling).map(accountOf));
    store.outbox = store.outbox.filter((item) => live.has(item.account) && now - item.queuedAt < MAX_QUEUE_AGE_MS);
    for (const item of [...store.outbox]) {
      if (item.nextAttemptAt > Date.now()) continue;
      const result = await deliver(item);
      if (result.kind === 'transient') {
        item.attempts += 1;
        item.lastError = result.reason;
        item.nextAttemptAt = nextAttemptAt(item.attempts, Date.now(), result.retryAfterMs);
        // One service down shouldn't hold the others; a rate limit holds the rest of its own queue too.
        if (result.retryAfterMs) for (const other of store.outbox) if (other.service === item.service) other.nextAttemptAt = Math.max(other.nextAttemptAt, item.nextAttemptAt);
      } else {
        if (result.kind === 'permanent') console.warn(`BitChord: dropped a ${item.service} scrobble (${result.reason})`);
        store.outbox = store.outbox.filter((other) => other !== item);
      }
      writeStore();
    }
    writeStore();
    changed();
    const next = Math.min(...store.outbox.map((item) => item.nextAttemptAt));
    if (Number.isFinite(next)) retryTimer = setTimeout(() => void flush(), Math.max(5_000, next - Date.now()));
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

// ---- IPC ----------------------------------------------------------------------------------------

/** The page's Settings › Scrobbling and its play reports (app/src/playback/scrobbling.ts, through preload.ts). */
export function serveScrobbling(getWindow: () => BrowserWindow | null, fromPage: FromPage): void {
  push = (value) => getWindow()?.webContents.send('bitchord-scrobble:event', value);
  ipcMain.handle('bitchord-scrobble:snapshot', (event) => (fromPage(event) ? snapshot() : null));
  ipcMain.handle('bitchord-scrobble:set', (event, change: unknown) => {
    if (!fromPage(event)) return null;
    applySettings(change);
    void flush();
    return snapshot();
  });
  ipcMain.handle('bitchord-scrobble:lastfm-connect', (event) => {
    if (!fromPage(event)) return null;
    void connectLastfm();
    return snapshot();
  });
  ipcMain.handle('bitchord-scrobble:lastfm-cancel', (event) => {
    if (!fromPage(event)) return null;
    if (signIn) signIn.cancelled = true;
    signIn = null;
    changed();
    return snapshot();
  });
  ipcMain.handle('bitchord-scrobble:listenbrainz-connect', (event, token: unknown) =>
    fromPage(event) ? connectListenBrainz(token) : { ok: false },
  );
  ipcMain.handle('bitchord-scrobble:resonance-connect', (event, details: unknown) =>
    fromPage(event) ? connectResonance(details) : { ok: false },
  );
  ipcMain.handle('bitchord-scrobble:disconnect', (event, service: unknown) => {
    if (!fromPage(event)) return null;
    disconnect(service);
    return snapshot();
  });
  ipcMain.on('bitchord-scrobble:now-playing', (event, track: unknown, positionSec: unknown) => {
    if (fromPage(event)) nowPlaying(track, positionSec);
  });
  ipcMain.on('bitchord-scrobble:listen', (event, play: unknown) => {
    if (fromPage(event)) listen(play);
  });
  // Whatever the last session couldn't send.
  setTimeout(() => void flush(), 10_000);
}
