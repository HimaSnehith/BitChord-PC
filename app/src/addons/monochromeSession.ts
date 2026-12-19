import { create } from 'zustand';
import type { MonochromeSessionState } from '@bitchord/shared/bridge';
import { config } from '@/config';
import { getBridge } from '@/extension/bridge';
import { trackLog } from '@/playback/trackLog';
import type { AddonConfig } from './store';

export const DEFAULT_MONOCHROME_API = 'https://apiv2.monochrome.st';
export const FALLBACK_MONOCHROME_API = 'https://apiv2n2.monochrome.st';
const LEGACY_SEARCH_API = 'https://search-api.monochrome.st';
const INSTANCES_FILE_RE = /(?:^|\/)instances\.json$/i;

const DEFAULT_SESSION_STATE: MonochromeSessionState = {
  status: 'unverified',
  expiresAt: null,
  apiEndpoint: DEFAULT_MONOCHROME_API,
  challengeUrl: 'https://monochrome.st/challenge',
  endpoints: [DEFAULT_MONOCHROME_API, FALLBACK_MONOCHROME_API],
  lastError: null,
};

interface MonochromeSessionStore {
  state: MonochromeSessionState;
  loaded: boolean;
  verifying: boolean;
  setSessionState: (state: MonochromeSessionState) => void;
  verify: (interactive?: boolean) => Promise<MonochromeSessionState | null>;
  clear: () => Promise<void>;
  refreshEndpoints: () => Promise<MonochromeSessionState | null>;
}

export const useMonochromeSession = create<MonochromeSessionStore>()((set, get) => ({
  state: DEFAULT_SESSION_STATE,
  loaded: false,
  verifying: false,
  setSessionState: (state) => set({ state, loaded: true, verifying: state.status === 'verifying' }),
  async verify(interactive = true) {
    const bridge = getBridge();
    if (!bridge) return null;
    if (interactive && get().verifying) return get().state;
    if (interactive) set({ verifying: true });
    try {
      const next = await bridge.call('monochrome.verify', { interactive }, { timeoutMs: 130_000 });
      set({ state: next, loaded: true, verifying: next.status === 'verifying' });
      return next;
    } catch (error) {
      trackLog.w(`monochrome verify failed: ${error instanceof Error ? error.message : String(error)}`);
      return get().state;
    } finally {
      set((cur) => ({ ...cur, verifying: cur.state.status === 'verifying' ? false : cur.verifying }));
    }
  },
  async clear() {
    const bridge = getBridge();
    if (!bridge) return;
    try {
      const next = await bridge.call('monochrome.clearSession', {});
      set({ state: next, loaded: true, verifying: false });
    } catch (error) {
      trackLog.w(`monochrome clear failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  },
  async refreshEndpoints() {
    const bridge = getBridge();
    if (!bridge) return null;
    try {
      const next = await bridge.call('monochrome.refreshEndpoints', {}, { timeoutMs: 20_000 });
      set({ state: next, loaded: true });
      return next;
    } catch {
      return get().state;
    }
  },
}));

let subscriptionStarted = false;

/** Subscribes once to Electron's main-process session events and loads initial status. */
export async function initMonochromeSessionSync(): Promise<MonochromeSessionState | null> {
  if (!config.desktop) return null;
  const bridge = getBridge();
  if (!bridge) return null;
  if (!subscriptionStarted) {
    subscriptionStarted = true;
    bridge.subscribe((event) => {
      if (event.event === 'monochrome.sessionState') {
        useMonochromeSession.getState().setSessionState(event.data);
      }
    });
  }
  try {
    const state = await bridge.call('monochrome.sessionState', {});
    useMonochromeSession.getState().setSessionState(state);
    return state;
  } catch {
    return null;
  }
}

export function isMonochromeStUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    const host = u.hostname.toLowerCase();
    return host === 'monochrome.st' || host.endsWith('.monochrome.st');
  } catch {
    return false;
  }
}

export function isMonochromeInstancesUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return INSTANCES_FILE_RE.test(u.pathname);
  } catch {
    return INSTANCES_FILE_RE.test(raw.trim());
  }
}

export function isMonochromeUrl(raw: string): boolean {
  return isMonochromeStUrl(raw) || isMonochromeInstancesUrl(raw);
}

/** Upgrades stored legacy `search-api.monochrome.st` URLs to `apiv2.monochrome.st`. */
export function migrateLegacyMonochromeUrl(raw: string): string {
  try {
    const u = new URL(raw.trim());
    if (`${u.protocol}//${u.host}`.toLowerCase() === LEGACY_SEARCH_API) {
      return DEFAULT_MONOCHROME_API;
    }
    return raw.trim();
  } catch {
    return raw.trim();
  }
}

export function hasEnabledMonochromeStSource(sources: AddonConfig[]): boolean {
  return sources.some((s) => s.enabled && isMonochromeStUrl(s.baseUrl));
}

let launchCheckStarted = false;

/** Prompts for Monochrome Cloudflare verification once at startup when an enabled monochrome.st addon needs a token. */
export async function checkMonochromeAtLaunch(ensureLoaded: () => Promise<void>, sourcesGetter: () => AddonConfig[]): Promise<void> {
  if (!config.desktop || launchCheckStarted) return;
  launchCheckStarted = true;
  await ensureLoaded();
  if (!hasEnabledMonochromeStSource(sourcesGetter())) return;
  const state = await initMonochromeSessionSync();
  if (state && state.status !== 'verified') {
    await useMonochromeSession.getState().verify(true);
  }
}
