// Bundles the desktop app's main process and preload (src/) into out/, with
// the extension's lib code they share. With --with-app it first builds the
// site (app) and copies it to renderer/, which is what the app serves.
//
//   node scripts/build.mjs              main + preload only
//   node scripts/build.mjs --with-app   the site too (needs VITE_PARTY_SERVER_URL, as app's build does)

import { cpSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { buildNativeAudio } from './build-native.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const appDir = fileURLToPath(new URL('../../app/', import.meta.url));
const extensionPackage = JSON.parse(readFileSync(new URL('../../extension/package.json', import.meta.url), 'utf8'));

// Build-time settings for the main process, from app's env files (.env,
// .env.local) and the environment, the environment winning (CI sets secrets there).
const vitePath = createRequire(`${appDir}package.json`).resolve('vite');
const { loadEnv } = await import(pathToFileURL(vitePath).href);
const appEnv = { ...loadEnv('production', appDir, 'BITCHORD_'), ...process.env };
const addonAuthUrl = (appEnv.BITCHORD_ADDON_AUTH_URL ?? '').trim();
if (!addonAuthUrl) console.warn('BITCHORD_ADDON_AUTH_URL is not set (app/.env.local): addons that ask for BitChord auth won’t work in this build.');
// Last.fm's API key and shared secret (the phone's LASTFM_API_KEY/LASTFM_SECRET), for
// scrobbling (src/scrobble.ts). Only the main process signs with them; the site never sees them.
const lastfmApiKey = (appEnv.BITCHORD_LASTFM_API_KEY ?? '').trim();
const lastfmSecret = (appEnv.BITCHORD_LASTFM_SECRET ?? '').trim();
if (!lastfmApiKey || !lastfmSecret) console.warn('BITCHORD_LASTFM_API_KEY / BITCHORD_LASTFM_SECRET are not set (app/.env.local): Last.fm scrobbling won’t be offered in this build.');

if (process.argv.includes('--with-app')) {
  // app's own Vite, with its own config (and its check for the party server).
  const vite = await import(pathToFileURL(vitePath).href);
  await vite.build({ root: appDir, configFile: `${appDir}vite.config.ts`, mode: 'production' });

  const renderer = `${root}renderer`;
  rmSync(renderer, { recursive: true, force: true });
  cpSync(`${appDir}dist`, renderer, { recursive: true });
  // The extension's zips are for browsers; the desktop app is its own bridge.
  rmSync(`${renderer}/downloads`, { recursive: true, force: true });
  // Automix's and Karaoke's models are fetched on first use from the BitChord (Android)
  // release, as on the phone, rather than shipped in every installer (src/models.ts).
  rmSync(`${renderer}/models`, { recursive: true, force: true });
  console.log('renderer/ ← app/dist');
}

// Compile-time baked exclusive audio backend: avoids runtime OS guessing/probing.
const targetPlatform = (process.env.BITCHORD_TARGET_PLATFORM || process.platform).trim();
const exclusiveBackend =
  targetPlatform === 'win32' ? 'wasapi'
    : targetPlatform === 'linux' ? 'pipewire'
      : 'none';

const common = {
  bundle: true,
  sourcemap: true,
  external: ['electron'],
  logLevel: 'info',
  define: {
    __BRIDGE_VERSION__: JSON.stringify(extensionPackage.version),
    // The extension's lib code, as its Chromium build compiles it.
    'import.meta.env.FIREFOX': 'false',
    __DISCORD_PRESENCE__: 'true',
    __ADDON_AUTH_URL__: JSON.stringify(addonAuthUrl),
    __LASTFM_API_KEY__: JSON.stringify(lastfmApiKey),
    __LASTFM_SECRET__: JSON.stringify(lastfmSecret),
    __EXCLUSIVE_BACKEND__: JSON.stringify(exclusiveBackend),
  },
};

await build({
  ...common,
  entryPoints: [`${root}src/main.ts`],
  outfile: `${root}out/main.cjs`,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
});

await build({
  ...common,
  entryPoints: [`${root}src/preload.ts`],
  outfile: `${root}out/preload.cjs`,
  // A sandboxed preload: browser APIs plus `require('electron')`.
  platform: 'browser',
  target: 'chrome130',
  format: 'cjs',
});

await build({
  ...common,
  entryPoints: [`${root}src/trayPreload.ts`],
  outfile: `${root}out/trayPreload.cjs`,
  platform: 'browser',
  target: 'chrome130',
  format: 'cjs',
});

await build({
  ...common,
  entryPoints: [`${root}src/monochromePreload.ts`],
  outfile: `${root}out/monochromePreload.cjs`,
  platform: 'browser',
  target: 'chrome130',
  format: 'cjs',
});

cpSync(`${root}src/tray.html`, `${root}out/tray.html`);

buildNativeAudio();

if (!existsSync(`${root}renderer/index.html`)) {
  console.warn('\nrenderer/ is empty: run with --with-app to build the site into it, or use `pnpm dev` against the Vite server.');
}
