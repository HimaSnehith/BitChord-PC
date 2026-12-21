import { session } from 'electron';
import type { BridgeRequest } from '@bitchord/shared/bridge';

/**
 * Signing out in the desktop app. In a browser, "Disconnect" leaves the
 * user signed in to Google, Spotify or Discord, because that session is the
 * browser's. Here the app's session is the only one, and keeping it made the
 * next "Sign In" land straight back in the old account. So disconnecting
 * also forgets the service's cookies and site storage, and the next sign-in
 * starts from Google's, Spotify's or Discord's own login form.
 */

type Service = 'youtube' | 'spotify' | 'discord';

const SITES: Record<Service, { cookieDomain: RegExp; origins: string[] }> = {
  youtube: {
    // Google signs in on google.com and, for some countries, its local domain too (google.co.in…).
    cookieDomain: /(^|\.)(google\.[a-z]{2,3}(\.[a-z]{2})?|youtube\.com)$/,
    origins: [
      'https://accounts.google.com',
      'https://myaccount.google.com',
      'https://www.google.com',
      'https://music.youtube.com',
      'https://www.youtube.com',
    ],
  },
  spotify: {
    cookieDomain: /(^|\.)spotify\.com$/,
    origins: ['https://accounts.spotify.com', 'https://open.spotify.com', 'https://www.spotify.com'],
  },
  discord: {
    // The token the presence uses is read from discord.com's localStorage.
    cookieDomain: /(^|\.)discord\.com$/,
    origins: ['https://discord.com', 'https://www.discord.com'],
  },
};

/** Which service a bridge call signs out of, or null when it isn't a sign-out. */
export function signOutOf(request: BridgeRequest): Service | null {
  const params = request.params as { connected?: unknown } | undefined;
  if (request.method === 'yt.setConnected' && params?.connected === false) return 'youtube';
  if (request.method === 'spotify.setConnected' && params?.connected === false) return 'spotify';
  if (request.method === 'discord.disconnect') return 'discord';
  return null;
}

/** Removes the service's cookies and site data from the app's session. */
export async function forgetSession(service: Service): Promise<void> {
  const { cookieDomain, origins } = SITES[service];
  const jar = session.defaultSession.cookies;
  const cookies = await jar.get({}).catch(() => []);
  await Promise.all(
    cookies
      .filter((cookie) => cookie.domain && cookieDomain.test(cookie.domain.replace(/^\./, '')))
      .map((cookie) => {
        const host = cookie.domain!.replace(/^\./, '');
        const url = `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path ?? '/'}`;
        return jar.remove(url, cookie.name).catch(() => undefined);
      }),
  );
  await Promise.all(
    origins.map((origin) =>
      session.defaultSession
        .clearStorageData({
          origin,
          storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage', 'filesystem'],
        })
        .catch(() => undefined),
    ),
  );
  await jar.flushStore().catch(() => undefined);
}
