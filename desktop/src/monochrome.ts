import { app, BrowserWindow, ipcMain, net, protocol, session, type CustomScheme } from 'electron';
import { join } from 'node:path';
import {
  errorResponse,
  okResponse,
  type BridgeEvent,
  type BridgeRequest,
  type BridgeResponse,
  type MonochromeSessionState,
} from '@bitchord/shared/bridge';
import { readMonochromeData, writeMonochromeData } from './addons';

export const DEFAULT_MONOCHROME_API = 'https://apiv2.monochrome.st';
export const DEFAULT_MONOCHROME_MIRRORS = [
  'https://apiv2.monochrome.st',
  'https://apiv2n2.monochrome.st',
];
export const DEFAULT_CHALLENGE_URL = 'https://monochrome.st/challenge';

const CHALLENGE_PARTITION = 'persist:monochrome-challenge';
export const TAURI_SCHEME = 'tauri';
const WRAPPER_ORIGIN = `${TAURI_SCHEME}://localhost`;
const WRAPPER_URL = `${WRAPPER_ORIGIN}/challenge-wrapper`;

/**
 * Registers `tauri://localhost` as a standard secure scheme so the embedded
 * `monochrome.st/challenge` frame sees an allowed parent origin without
 * intercepting `https://` requests through custom protocol handlers.
 */
export const monochromeScheme: CustomScheme = {
  scheme: TAURI_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
};

const CHALLENGE_TIMEOUT_MS = 120_000;
const DEFAULT_TOKEN_TTL_MS = 3 * 60 * 60 * 1000;
const MONOCHROME_UA = 'BitChord/1.0';
const SOURCE_PICKER_RAW_URL = 'https://raw.githubusercontent.com/monochrome-music/monochrome/main/js/source-picker.js';
const PLAYBACK_SESSION_RAW_URL = 'https://raw.githubusercontent.com/monochrome-music/monochrome/main/js/playback-session.js';
const INSTANCES_MD_RAW_URL = 'https://raw.githubusercontent.com/monochrome-music/monochrome/main/INSTANCES.md';

interface PersistedMonochrome {
  token?: string;
  expiresAt?: number;
  apiEndpoint?: string;
  endpoints?: string[];
  challengeUrl?: string;
}

type Broadcaster = (event: BridgeEvent) => void;

let broadcastFn: Broadcaster | null = null;
let loaded = false;
let currentToken: string | null = null;
let tokenExpiresAt: number | null = null;
let hadExpiredToken = false;
let apiEndpoint = DEFAULT_MONOCHROME_API;
let challengeUrl = DEFAULT_CHALLENGE_URL;
let endpoints = [...DEFAULT_MONOCHROME_MIRRORS];
let lastError: string | null = null;

let activeVerifyPromise: Promise<MonochromeSessionState> | null = null;
let activeVerifyWindow: BrowserWindow | null = null;
let activeVerifyWebContentsId: number | null = null;
let activeFinish: ((err: string | null) => void) | null = null;
let exchangingToken = false;
let challengeProtocolRegistered = false;
let ipcRegistered = false;

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  const raw = readMonochromeData();
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as PersistedMonochrome;
    if (Array.isArray(parsed.endpoints) && parsed.endpoints.length > 0) {
      endpoints = dedupeUrls(parsed.endpoints);
    }
    if (typeof parsed.apiEndpoint === 'string' && isHttpUrl(parsed.apiEndpoint)) {
      apiEndpoint = normalizeOrigin(parsed.apiEndpoint);
    }
    if (typeof parsed.challengeUrl === 'string' && isHttpUrl(parsed.challengeUrl)) {
      challengeUrl = parsed.challengeUrl;
    }
    if (typeof parsed.token === 'string' && parsed.token.trim()) {
      const exp = typeof parsed.expiresAt === 'number' ? parsed.expiresAt : Date.now() + DEFAULT_TOKEN_TTL_MS;
      if (exp > Date.now()) {
        currentToken = parsed.token.trim();
        tokenExpiresAt = exp;
        hadExpiredToken = false;
      } else {
        hadExpiredToken = true;
      }
    }
  } catch {
    // Ignore corrupt persisted blob.
  }
}

function persist(): void {
  const payload: PersistedMonochrome = {
    ...(currentToken && tokenExpiresAt ? { token: currentToken, expiresAt: tokenExpiresAt } : {}),
    apiEndpoint,
    endpoints,
    challengeUrl,
  };
  writeMonochromeData(JSON.stringify(payload));
}

function isHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function normalizeOrigin(raw: string): string {
  const u = new URL(raw);
  return `${u.protocol}//${u.host}`;
}

function dedupeUrls(urls: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    if (!isHttpUrl(raw)) continue;
    const norm = normalizeOrigin(raw);
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  for (const fallback of DEFAULT_MONOCHROME_MIRRORS) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      out.push(fallback);
    }
  }
  return out;
}

/** Whether [url] belongs to monochrome.st or one of its discovered API/edge hosts. */
export function isMonochromeProtectedHost(url: URL | string): boolean {
  try {
    const parsed = typeof url === 'string' ? new URL(url) : url;
    const host = parsed.hostname.toLowerCase();
    if (host === 'monochrome.st' || host.endsWith('.monochrome.st')) return true;
    const knownHosts = [apiEndpoint, challengeUrl, ...endpoints];
    return knownHosts.some((entry) => {
      try {
        return new URL(entry).hostname.toLowerCase() === host;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/** Extracts JWT `exp` claim in ms when present, falling back to a conservative 3-hour TTL. */
export function inferTokenExpiryMs(token: string, nowMs = Date.now()): number {
  const parts = token.split('.');
  if (parts.length >= 2 && parts[1]) {
    try {
      const json = Buffer.from(parts[1], 'base64url').toString('utf8');
      const claims = JSON.parse(json) as { exp?: unknown };
      if (typeof claims.exp === 'number' && Number.isFinite(claims.exp) && claims.exp > 1_000_000_000) {
        return Math.round(claims.exp * 1000);
      }
    } catch {
      // Not a JSON JWT payload; fall back to default TTL.
    }
  }
  return nowMs + DEFAULT_TOKEN_TTL_MS;
}

/** Returns current session snapshot without blocking or opening UI. */
export function getMonochromeSessionState(): MonochromeSessionState {
  ensureLoaded();
  const now = Date.now();
  if (currentToken && tokenExpiresAt !== null && tokenExpiresAt <= now) {
    currentToken = null;
    tokenExpiresAt = null;
    hadExpiredToken = true;
    persist();
  }
  const status = activeVerifyPromise
    ? 'verifying'
    : currentToken
      ? 'verified'
      : hadExpiredToken
        ? 'expired'
        : 'unverified';
  return {
    status,
    expiresAt: tokenExpiresAt,
    apiEndpoint,
    challengeUrl,
    endpoints: [...endpoints],
    lastError,
  };
}

function emitState(): MonochromeSessionState {
  const state = getMonochromeSessionState();
  broadcastFn?.({ event: 'monochrome.sessionState', data: state });
  return state;
}

/** Initializes the broadcaster so main-process token updates reach the renderer immediately. */
export function initMonochrome(broadcast: Broadcaster): void {
  ensureLoaded();
  broadcastFn = broadcast;
}

/**
 * Rewrites `monochrome.st` API/playback URLs to include `?s=<token>` and
 * applies `User-Agent: BitChord/1.0` inside Electron's main-process network calls.
 * Non-monochrome hosts (including redirected Tidal CDN URLs) are untouched.
 */
export function prepareMonochromeRequest(
  rawUrl: string,
  headers: Record<string, string>,
): { url: string; protectedHost: boolean } {
  ensureLoaded();
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { url: rawUrl, protectedHost: false };
  }
  if (!isMonochromeProtectedHost(parsed)) {
    return { url: rawUrl, protectedHost: false };
  }
  headers['User-Agent'] = MONOCHROME_UA;
  if (currentToken && tokenExpiresAt !== null && tokenExpiresAt > Date.now()) {
    parsed.searchParams.set('s', currentToken);
  }
  return { url: parsed.toString(), protectedHost: true };
}

/**
 * Marks the cached Turnstile token expired after an HTTP 401 on the active
 * Monochrome API host (or when no valid token is held). A 401 on a secondary
 * failover mirror does not destroy an active primary token.
 */
export function notifyMonochromeUnauthorized(rawUrl: string): void {
  if (!isMonochromeProtectedHost(rawUrl)) return;
  ensureLoaded();
  let reqOrigin = '';
  try {
    reqOrigin = new URL(rawUrl).origin;
  } catch {
    reqOrigin = '';
  }
  const hasValidToken = Boolean(currentToken && tokenExpiresAt !== null && tokenExpiresAt > Date.now());
  if (hasValidToken && reqOrigin && reqOrigin !== apiEndpoint) {
    return;
  }
  if (!currentToken && hadExpiredToken) return;
  currentToken = null;
  tokenExpiresAt = null;
  hadExpiredToken = true;
  lastError = 'Monochrome verification expired (HTTP 401)';
  persist();
  emitState();
}

export function clearMonochromeSession(): MonochromeSessionState {
  ensureLoaded();
  currentToken = null;
  tokenExpiresAt = null;
  hadExpiredToken = false;
  lastError = null;
  persist();
  return emitState();
}

/**
 * Exchanges a completed Turnstile challenge token from `monochrome.st/challenge`
 * for a Monochrome playback session (`?s=`) via `POST /session`.
 */
export async function exchangeTurnstileToken(turnstileToken: string): Promise<{ session: string; expiresAtMs: number }> {
  ensureLoaded();
  const candidates = dedupeUrls([apiEndpoint, ...endpoints]);
  let lastFailure: Error = new Error('Could not reach Monochrome session endpoint');

  for (const base of candidates) {
    try {
      const response = await net.fetch(`${base}/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': MONOCHROME_UA,
        },
        body: JSON.stringify({ token: turnstileToken }),
        credentials: 'omit',
        signal: AbortSignal.timeout(15_000),
        bypassCustomProtocolHandlers: true,
      });
      const raw = await response.text();
      if (!response.ok) {
        let detail = `HTTP ${response.status}`;
        try {
          const errObj = JSON.parse(raw) as { error?: unknown; detail?: unknown };
          if (typeof errObj.error === 'string' && errObj.error.trim()) detail = errObj.error.trim();
          else if (typeof errObj.detail === 'string' && errObj.detail.trim()) detail = errObj.detail.trim();
        } catch {
          // Keep HTTP status text.
        }
        const err = new Error(`Session verification failed (${detail})`);
        // 4xx from `/session` means the Turnstile token itself was rejected; don't retry other mirrors with it.
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          throw err;
        }
        lastFailure = err;
        continue;
      }

      const obj = JSON.parse(raw) as { session?: unknown; expires?: unknown };
      const sessionToken = typeof obj.session === 'string' ? obj.session.trim() : '';
      const rawExpires = typeof obj.expires === 'number' ? obj.expires : Number(obj.expires);
      const expiresAtMs =
        Number.isFinite(rawExpires) && rawExpires > 1_000_000_000
          ? rawExpires > 1_000_000_000_000
            ? Math.round(rawExpires)
            : Math.round(rawExpires * 1000)
          : inferTokenExpiryMs(sessionToken || turnstileToken);

      apiEndpoint = base;
      currentToken = sessionToken;
      tokenExpiresAt = expiresAtMs;
      hadExpiredToken = false;
      lastError = null;
      persist();
      emitState();
      return { session: sessionToken, expiresAtMs };
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Session verification failed')) {
        throw error;
      }
      lastFailure = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw lastFailure;
}

async function fetchGitHubText(url: string): Promise<string | null> {
  try {
    const res = await net.fetch(url, {
      headers: { 'User-Agent': MONOCHROME_UA },
      credentials: 'omit',
      signal: AbortSignal.timeout(6_000),
      bypassCustomProtocolHandlers: true,
    });
    if (!res.ok) return null;
    const text = await res.text();
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

/**
 * Discovers upstream Monochrome endpoints from GitHub (`source-picker.js`,
 * `playback-session.js`, `INSTANCES.md`) and probes known mirrors. Keeps
 * `apiEndpoint` on the canonical `API_ROOT` when healthy instead of flipping
 * between mirrors on small probe latency differences.
 */
export async function refreshMonochromeEndpoints(): Promise<MonochromeSessionState> {
  ensureLoaded();
  let canonicalPrimary = DEFAULT_MONOCHROME_API;
  const discovered: string[] = [];

  const [sourcePickerJs, playbackSessionJs, instancesMd] = await Promise.all([
    fetchGitHubText(SOURCE_PICKER_RAW_URL),
    fetchGitHubText(PLAYBACK_SESSION_RAW_URL),
    fetchGitHubText(INSTANCES_MD_RAW_URL),
  ]);

  if (sourcePickerJs) {
    const apiRootMatch = /export\s+const\s+API_ROOT\s*=\s*['"](https?:\/\/[^'"]+)['"]/.exec(sourcePickerJs);
    if (apiRootMatch?.[1] && isHttpUrl(apiRootMatch[1])) {
      canonicalPrimary = normalizeOrigin(apiRootMatch[1]);
      discovered.push(canonicalPrimary);
    }
  }
  if (playbackSessionJs) {
    const challengeMatch = /CHALLENGE_URL\s*=\s*['"](https?:\/\/[^'"]+)['"]/.exec(playbackSessionJs);
    const sessionMatch = /SESSION_ENDPOINT\s*=\s*['"](https?:\/\/[^'"]+)['"]/.exec(playbackSessionJs);
    if (sessionMatch?.[1] && isHttpUrl(sessionMatch[1])) {
      discovered.push(normalizeOrigin(sessionMatch[1]));
    }
    if (challengeMatch?.[1] && isHttpUrl(challengeMatch[1])) {
      challengeUrl = challengeMatch[1];
    }
    const hostsSetMatch = /PROTECTED_HOSTS\s*=\s*new\s+Set\(\[([^\]]+)\]\)/.exec(playbackSessionJs);
    if (hostsSetMatch?.[1]) {
      for (const m of hostsSetMatch[1].matchAll(/['"]([a-z0-9.-]+)['"]/gi)) {
        const host = m[1]!.toLowerCase();
        if (host.startsWith('apiv2') || host.includes('api')) discovered.push(`https://${host}`);
      }
    }
  } else if (instancesMd) {
    const mdMatch = /\((https?:\/\/monochrome\.[^)\s]+)\)/.exec(instancesMd);
    if (mdMatch?.[1] && isHttpUrl(mdMatch[1])) {
      challengeUrl = `${normalizeOrigin(mdMatch[1])}/challenge`;
    }
  }

  const candidates = dedupeUrls([canonicalPrimary, ...discovered, ...endpoints]);
  const probes = await Promise.all(
    candidates.map(async (base) => {
      const started = Date.now();
      try {
        const res = await net.fetch(`${base}/default/search/tracks?q=test&limit=1`, {
          headers: { 'User-Agent': MONOCHROME_UA },
          credentials: 'omit',
          signal: AbortSignal.timeout(4_500),
          bypassCustomProtocolHandlers: true,
        });
        await res.body?.cancel().catch(() => {});
        const healthy = res.status === 200 || res.status === 401 || res.status === 403;
        return { base, healthy, ms: Date.now() - started };
      } catch {
        return { base, healthy: false, ms: Number.POSITIVE_INFINITY };
      }
    }),
  );

  const healthy = probes.filter((p) => p.healthy).sort((a, b) => a.ms - b.ms);
  const canonicalHealthy = probes.find((p) => p.base === canonicalPrimary && p.healthy);
  endpoints = candidates;
  if (canonicalHealthy) apiEndpoint = canonicalHealthy.base;
  else if (healthy[0]) apiEndpoint = healthy[0].base;
  persist();
  return emitState();
}

function wrapperHtml(targetChallengeUrl: string): string {
  const escaped = targetChallengeUrl.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Monochrome Verification — BitChord</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0; height: 100%; background: #0c0d10; color: #f1f3f5;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      display: flex; flex-direction: column; overflow: hidden;
    }
    header {
      padding: 12px 16px; border-bottom: 1px solid rgba(255,255,255,0.08);
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      background: #12141a;
    }
    .title { font-size: 13px; font-weight: 600; }
    .sub { font-size: 12px; color: #9ca3af; margin-top: 2px; }
    button.reload {
      background: rgba(255,255,255,0.08); color: #e5e7eb; border: 1px solid rgba(255,255,255,0.12);
      border-radius: 6px; padding: 6px 10px; font-size: 12px; cursor: pointer;
    }
    button.reload:hover { background: rgba(255,255,255,0.14); }
    main {
      flex: 1; display: flex; align-items: center; justify-content: center;
      padding: 20px; background: #0c0d10;
    }
    iframe { width: 100%; max-width: 340px; height: 140px; border: 0; background: transparent; }
  </style>
</head>
<body>
  <header>
    <div>
      <div class="title">Verify Monochrome Access</div>
      <div class="sub" id="status">Loading security check...</div>
    </div>
    <button class="reload" id="reload-btn" type="button">Reload</button>
  </header>
  <main>
    <iframe
      id="challenge-frame"
      src="${escaped}"
      allow="clipboard-read; clipboard-write"
    ></iframe>
  </main>
  <script>
    const statusEl = document.getElementById('status');
    const frameEl = document.getElementById('challenge-frame');
    const reloadBtn = document.getElementById('reload-btn');
    function reloadChallenge() {
      if (statusEl) statusEl.textContent = 'Reloading verification check...';
      if (frameEl) frameEl.src = '${escaped}';
    }
    if (reloadBtn) reloadBtn.addEventListener('click', reloadChallenge);
    if (window.MonochromeBridge && typeof window.MonochromeBridge.onStatus === 'function') {
      window.MonochromeBridge.onStatus((info) => {
        if (info && info.text && statusEl) statusEl.textContent = info.text;
        if (info && info.reset) setTimeout(reloadChallenge, 800);
      });
    }
    window.addEventListener('message', (event) => {
      const data = event.data;
      if (!data || typeof data !== 'object' || data.type !== 'monochrome-challenge') return;
      if (data.state === 'interactive' && statusEl) {
        statusEl.textContent = 'Complete the human verification checkbox below.';
      } else if (data.state === 'idle' && statusEl) {
        statusEl.textContent = 'Checking verification...';
      } else if (data.state === 'done' && data.token && statusEl) {
        statusEl.textContent = 'Exchanging session token...';
      } else if (data.state === 'error' && statusEl) {
        statusEl.textContent = 'Turnstile challenge failed. Click Reload to try again.';
      }
      if (window.MonochromeBridge && typeof window.MonochromeBridge.onChallenge === 'function') {
        window.MonochromeBridge.onChallenge(data);
      }
    });
  </script>
</body>
</html>`;
}

/**
 * Allows Turnstile challenge and Cloudflare subframes while preventing
 * subframes from navigating into the main `monochrome.st` web player.
 */
export function isAllowedSubframeUrl(rawUrl: string): boolean {
  if (rawUrl === 'about:blank' || rawUrl === 'about:srcdoc' || rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) {
    return true;
  }
  try {
    const u = new URL(rawUrl);
    if (u.origin === WRAPPER_ORIGIN) return true;
    const host = u.hostname.toLowerCase();
    if (host === 'monochrome.st' || host.endsWith('.monochrome.st')) {
      return (
        u.pathname === '/challenge' ||
        u.pathname.startsWith('/challenge/') ||
        u.pathname.startsWith('/assets/') ||
        u.pathname.startsWith('/js/') ||
        u.pathname.startsWith('/cdn-cgi/')
      );
    }
    return u.protocol === 'https:';
  } catch {
    return false;
  }
}

function ensureChallengeSessionSetup(): Electron.Session {
  const challengeSession = session.fromPartition(CHALLENGE_PARTITION);
  if (!challengeProtocolRegistered) {
    challengeProtocolRegistered = true;
    // Handle only `tauri://` so all `https://` requests (monochrome.st/challenge & Cloudflare Turnstile)
    // flow straight through Chromium's unmodified native network stack.
    challengeSession.protocol.handle(TAURI_SCHEME, (request) => {
      const u = new URL(request.url);
      if (u.hostname === 'localhost') {
        return new Response(wrapperHtml(challengeUrl), {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      return new Response(null, { status: 404 });
    });
  }
  return challengeSession;
}

/**
 * Opens (or focuses) the locked Electron Turnstile verification window until
 * the Turnstile token exchanges via `/session`, the user closes it, or it times out.
 */
export async function verifyMonochromeInteractive(parentWindow: BrowserWindow | null): Promise<MonochromeSessionState> {
  ensureLoaded();
  const current = getMonochromeSessionState();
  if (current.status === 'verified') return current;
  if (activeVerifyPromise) {
    if (activeVerifyWindow && !activeVerifyWindow.isDestroyed()) {
      activeVerifyWindow.focus();
    }
    return activeVerifyPromise;
  }

  activeVerifyPromise = new Promise<MonochromeSessionState>((resolve) => {
    const challengeSession = ensureChallengeSessionSetup();
    const preloadPath = join(__dirname, 'monochromePreload.cjs');
    const win = new BrowserWindow({
      width: 440,
      height: 300,
      resizable: true,
      minimizable: false,
      maximizable: false,
      modal: Boolean(parentWindow && !parentWindow.isDestroyed()),
      parent: parentWindow && !parentWindow.isDestroyed() ? parentWindow : undefined,
      backgroundColor: '#0c0d10',
      title: 'Verify Monochrome Access',
      autoHideMenuBar: true,
      webPreferences: {
        session: challengeSession,
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    if (app?.userAgentFallback) {
      win.webContents.setUserAgent(app.userAgentFallback);
    }
    activeVerifyWindow = win;
    activeVerifyWebContentsId = win.webContents.id;

    let finished = false;
    const finish = (err: string | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      activeVerifyPromise = null;
      activeVerifyWindow = null;
      activeVerifyWebContentsId = null;
      activeFinish = null;
      exchangingToken = false;
      if (err) lastError = err;
      if (!win.isDestroyed()) win.close();
      resolve(emitState());
    };

    const timer = setTimeout(() => {
      finish('Monochrome verification timed out');
    }, CHALLENGE_TIMEOUT_MS);

    if (!ipcRegistered) {
      ipcRegistered = true;
      ipcMain.on('bitchord-monochrome:challenge', (event, payload: unknown) => {
        if (!activeVerifyWebContentsId || event.sender.id !== activeVerifyWebContentsId) return;
        if (!payload || typeof payload !== 'object') return;
        const msg = payload as { type?: unknown; state?: unknown; token?: unknown; error?: unknown };
        if (msg.type !== 'monochrome-challenge') return;
        if (msg.state === 'done' && typeof msg.token === 'string' && msg.token.trim() && !exchangingToken) {
          exchangingToken = true;
          const turnstileToken = msg.token.trim();
          void exchangeTurnstileToken(turnstileToken)
            .then(() => {
              activeFinish?.(null);
            })
            .catch((err: unknown) => {
              exchangingToken = false;
              const message = err instanceof Error ? err.message : 'Session exchange failed';
              lastError = message;
              if (activeVerifyWindow && !activeVerifyWindow.isDestroyed()) {
                activeVerifyWindow.webContents.send('bitchord-monochrome:status', {
                  text: `${message}. Retrying check...`,
                  reset: true,
                });
              }
            });
        } else if (msg.state === 'error') {
          lastError = typeof msg.error === 'string' ? msg.error : 'Turnstile verification failed';
        }
      });
    }
    activeFinish = finish;

    // Never allow top-level or subframe redirects to open the full monochrome.st web player.
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => {
      if (url !== WRAPPER_URL) event.preventDefault();
    });
    win.webContents.on('will-frame-navigate', (event) => {
      if (!isAllowedSubframeUrl(event.url)) event.preventDefault();
    });
    win.webContents.on('did-fail-load', (_event, code, desc, url, isMainFrame) => {
      if (isMainFrame && code !== -3) {
        finish(`Failed to load challenge (${desc || url})`);
      }
    });
    win.on('closed', () => {
      if (!finished) finish(currentToken ? null : 'Verification cancelled');
    });

    emitState();
    void win.loadURL(WRAPPER_URL).catch((err: unknown) => {
      finish(`Could not open verification window: ${String(err)}`);
    });
  });

  return activeVerifyPromise;
}

export function isMonochromeRequest(request: BridgeRequest): boolean {
  return request.method.startsWith('monochrome.');
}

export async function handleMonochromeRequest(
  request: BridgeRequest,
  getParentWindow: () => BrowserWindow | null,
): Promise<BridgeResponse> {
  try {
    switch (request.method) {
      case 'monochrome.sessionState':
        return okResponse<'monochrome.sessionState'>(request.id, getMonochromeSessionState());
      case 'monochrome.verify': {
        const { interactive } = (request as BridgeRequest<'monochrome.verify'>).params;
        if (interactive === false) {
          return okResponse<'monochrome.verify'>(request.id, getMonochromeSessionState());
        }
        return okResponse<'monochrome.verify'>(request.id, await verifyMonochromeInteractive(getParentWindow()));
      }
      case 'monochrome.clearSession':
        return okResponse<'monochrome.clearSession'>(request.id, clearMonochromeSession());
      case 'monochrome.refreshEndpoints':
        return okResponse<'monochrome.refreshEndpoints'>(request.id, await refreshMonochromeEndpoints());
      default:
        return errorResponse(request.id, 'unsupported', `${request.method} isn't available in this version of the app.`);
    }
  } catch (error) {
    return errorResponse(request.id, 'internal', error instanceof Error ? error.message : String(error));
  }
}

export function resetMonochromeForTest(): void {
  loaded = false;
  currentToken = null;
  tokenExpiresAt = null;
  hadExpiredToken = false;
  apiEndpoint = DEFAULT_MONOCHROME_API;
  challengeUrl = DEFAULT_CHALLENGE_URL;
  endpoints = [...DEFAULT_MONOCHROME_MIRRORS];
  lastError = null;
  broadcastFn = null;
  exchangingToken = false;
}
