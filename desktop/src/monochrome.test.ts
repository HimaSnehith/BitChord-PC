import { beforeEach, describe, expect, it, vi } from 'vitest';

let storedBlob: string | null = null;
const broadcastEvents: unknown[] = [];
const netFetchMock = vi.fn();

vi.mock('electron', () => ({
  app: { userAgentFallback: 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36' },
  BrowserWindow: class {},
  ipcMain: { on: vi.fn() },
  net: { fetch: (...args: unknown[]) => netFetchMock(...args) },
  protocol: {},
  session: { fromPartition: vi.fn() },
}));

vi.mock('./addons', () => ({
  readMonochromeData: () => storedBlob,
  writeMonochromeData: (text: string) => {
    storedBlob = text;
  },
}));

const {
  clearMonochromeSession,
  exchangeTurnstileToken,
  getMonochromeSessionState,
  inferTokenExpiryMs,
  initMonochrome,
  isAllowedSubframeUrl,
  isMonochromeProtectedHost,
  notifyMonochromeUnauthorized,
  prepareMonochromeRequest,
  refreshMonochromeEndpoints,
  resetMonochromeForTest,
} = await import('./monochrome');

describe('desktop monochrome session & host guard', () => {
  beforeEach(() => {
    storedBlob = null;
    broadcastEvents.length = 0;
    netFetchMock.mockReset();
    resetMonochromeForTest();
    initMonochrome((evt) => broadcastEvents.push(evt));
  });

  it('recognizes monochrome.st protected hosts and excludes external CDNs', () => {
    expect(isMonochromeProtectedHost('https://apiv2.monochrome.st/listen/123')).toBe(true);
    expect(isMonochromeProtectedHost('https://apiv2n2.monochrome.st/default/search/tracks')).toBe(true);
    expect(isMonochromeProtectedHost('https://sp-pr-fa.audio.tidal.com/123.flac?token=abc')).toBe(false);
  });

  it('injects session token only on monochrome hosts and preserves CDN URLs verbatim', () => {
    const expSec = Math.floor((Date.now() + 60 * 60 * 1000) / 1000);
    const payload = Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url');
    const fakeJwt = `header.${payload}.sig`;
    storedBlob = JSON.stringify({
      token: fakeJwt,
      expiresAt: expSec * 1000,
      apiEndpoint: 'https://apiv2.monochrome.st',
    });
    resetMonochromeForTest();
    initMonochrome((evt) => broadcastEvents.push(evt));

    const monoHeaders: Record<string, string> = {};
    const monoPrep = prepareMonochromeRequest('https://apiv2.monochrome.st/listen/42?q=lossless', monoHeaders);
    expect(monoPrep.protectedHost).toBe(true);
    expect(new URL(monoPrep.url).searchParams.get('s')).toBe(fakeJwt);
    expect(monoHeaders['User-Agent']).toBe('BitChord/1.0');

    const cdnHeaders: Record<string, string> = {};
    const cdnPrep = prepareMonochromeRequest('https://sp-pr-fa.audio.tidal.com/track.flac?sig=1', cdnHeaders);
    expect(cdnPrep.protectedHost).toBe(false);
    expect(cdnPrep.url).toBe('https://sp-pr-fa.audio.tidal.com/track.flac?sig=1');
    expect(cdnHeaders['User-Agent']).toBeUndefined();
  });

  it('marks session expired on 401 from monochrome host and clears cleanly', () => {
    storedBlob = JSON.stringify({
      token: 'tok-123',
      expiresAt: Date.now() + 60_000,
    });
    resetMonochromeForTest();
    initMonochrome((evt) => broadcastEvents.push(evt));

    expect(getMonochromeSessionState().status).toBe('verified');
    notifyMonochromeUnauthorized('https://apiv2.monochrome.st/listen/42');
    expect(getMonochromeSessionState().status).toBe('expired');
    expect(broadcastEvents.length).toBeGreaterThan(0);

    const cleared = clearMonochromeSession();
    expect(cleared.status).toBe('unverified');
    expect(cleared.expiresAt).toBeNull();
  });

  it('infers JWT expiry claim or falls back cleanly', () => {
    const now = 1_700_000_000_000;
    const payload = Buffer.from(JSON.stringify({ exp: 1_700_003_600 })).toString('base64url');
    expect(inferTokenExpiryMs(`a.${payload}.c`, now)).toBe(1_700_003_600 * 1000);
    expect(inferTokenExpiryMs('opaque-token', now)).toBeGreaterThan(now);
  });

  it('exchanges Turnstile token via POST /session for real playback session & expiry', async () => {
    const futureSec = Math.floor(Date.now() / 1000) + 7200;
    netFetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ session: 'real-s-token', expires: futureSec }),
    });

    const exchanged = await exchangeTurnstileToken('cf-turnstile-response-123');
    expect(exchanged.session).toBe('real-s-token');
    expect(exchanged.expiresAtMs).toBe(futureSec * 1000);
    expect(netFetchMock).toHaveBeenCalledWith(
      'https://apiv2.monochrome.st/session',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ token: 'cf-turnstile-response-123' }),
      }),
    );

    const reqHeaders: Record<string, string> = {};
    const prep = prepareMonochromeRequest('https://apiv2.monochrome.st/listen/99?q=lossless', reqHeaders);
    expect(new URL(prep.url).searchParams.get('s')).toBe('real-s-token');
  });

  it('fails cleanly when /session rejects Turnstile token', async () => {
    netFetchMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ error: 'CHALLENGE_FAILED' }),
    });
    await expect(exchangeTurnstileToken('bad-token')).rejects.toThrow('CHALLENGE_FAILED');
  });

  it('locks monochrome.st subframes to /challenge while allowing Turnstile frames', () => {
    expect(isAllowedSubframeUrl('https://monochrome.st/challenge')).toBe(true);
    expect(isAllowedSubframeUrl('https://challenges.cloudflare.com/turnstile/v0/api.js')).toBe(true);
    expect(isAllowedSubframeUrl('https://monochrome.st/')).toBe(false);
    expect(isAllowedSubframeUrl('https://monochrome.st/album/123')).toBe(false);
  });

  it('ignores 401 from secondary failover mirror while active primary token is valid', () => {
    storedBlob = JSON.stringify({
      token: 'primary-tok',
      expiresAt: Date.now() + 60_000,
      apiEndpoint: 'https://apiv2.monochrome.st',
    });
    resetMonochromeForTest();
    initMonochrome((evt) => broadcastEvents.push(evt));

    notifyMonochromeUnauthorized('https://apiv2n2.monochrome.st/listen/42');
    expect(getMonochromeSessionState().status).toBe('verified');

    const prep = prepareMonochromeRequest('https://apiv2.monochrome.st/listen/42?s=old-tok', {});
    expect(new URL(prep.url).searchParams.get('s')).toBe('primary-tok');
  });

  it('discovers endpoints from GitHub config and keeps canonical API_ROOT as primary when healthy', async () => {
    netFetchMock.mockImplementation(async (url: string) => {
      if (url.includes('source-picker.js')) {
        return { ok: true, status: 200, text: async () => "export const API_ROOT = 'https://apiv2.monochrome.st';" };
      }
      if (url.includes('playback-session.js')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            "const CHALLENGE_URL = 'https://monochrome.st/challenge'; const PROTECTED_HOSTS = new Set(['apiv2.monochrome.st', 'apiv2n2.monochrome.st']);",
        };
      }
      if (url.includes('INSTANCES.md')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      if (url.startsWith('https://apiv2.monochrome.st')) {
        await new Promise((r) => setTimeout(r, 20));
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      }
      return { ok: true, status: 200, body: { cancel: async () => {} } };
    });

    const refreshed = await refreshMonochromeEndpoints();
    expect(refreshed.apiEndpoint).toBe('https://apiv2.monochrome.st');
    expect(refreshed.endpoints).toContain('https://apiv2n2.monochrome.st');
  });
});
