import { app, ipcMain, net, type BrowserWindow } from 'electron';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';

/**
 * Automix's two ONNX models (Beat This! and the open-unmix vocal mask, which Karaoke's cut
 * also runs on), fetched once from the BitChord (Android) release instead of riding in every
 * installer, as the phone's AutomixModels.kt does.
 *
 * They are 32 MB between them and most installs never turn either feature on. Each is
 * fetched the first time its feature asks for it (or from Settings), kept in the app's
 * user-data folder, and only kept if it matches the size and SHA-256 below, so new weights
 * need a new app version, not just new release assets. The page reads them at
 * bitchord-model://local/<file>.
 */

export const MODEL_SCHEME = 'bitchord-model';

export interface ModelFile {
  file: string;
  bytes: number;
  sha256: string;
}

/** The same files, sizes and hashes as the phone's (AutomixModels.BEAT, VOCALS). */
export const MODELS: ModelFile[] = [
  { file: 'beat_this_final0_q8.onnx', bytes: 23_138_816, sha256: '7801f9c1adfd5ff193f37ececa3320bf1fda1ddee2bf7de341cea4c25ffd0acd' },
  { file: 'vocals_umxhq_int8.onnx', bytes: 9_054_206, sha256: 'a2be987b55a29bc149d3a6ae99b08175d81f85ee292a8ea21f96c3a473bc94cb' },
];

/**
 * The phone's releases attach each model as `model_<file>`. The repo is moving to the
 * TeamBitChord organization, so both are asked, the new one first (as the phone's update
 * checker does); the hash check makes either as good as the other.
 */
const SOURCES = [
  'https://github.com/TeamBitChord/BitChord/releases/latest/download/model_',
  'https://github.com/kushagrasinghx/BitChord/releases/latest/download/model_',
];

const PROGRESS_INTERVAL_MS = 250;

export interface ModelsSnapshot {
  files: { file: string; bytes: number; present: boolean }[];
  /** What is being fetched now, 0–1 over everything asked for; null when nothing is. */
  downloading: number | null;
  /** Why the last fetch failed, until the next one starts. */
  failed: string | null;
}

type FromPage = (event: { sender: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null }) => boolean;

let push: (snapshot: ModelsSnapshot) => void = () => {};
let downloading: number | null = null;
let failed: string | null = null;
/** The fetch under way, which a later ask joins. */
let running: Promise<boolean> | null = null;
let queued = new Set<string>();

function modelsDir(): string {
  return join(app.getPath('userData'), 'models');
}

function isPresent(model: ModelFile): boolean {
  const path = join(modelsDir(), model.file);
  try {
    return existsSync(path) && statSync(path).size === model.bytes;
  } catch {
    return false;
  }
}

function snapshot(): ModelsSnapshot {
  return {
    files: MODELS.map((m) => ({ file: m.file, bytes: m.bytes, present: isPresent(m) })),
    downloading,
    failed,
  };
}

const changed = () => push(snapshot());

async function fetchOne(model: ModelFile, onBytes: (n: number) => void): Promise<void> {
  const target = join(modelsDir(), model.file);
  const partial = `${target}.part`;
  let lastError: unknown = null;
  for (const source of SOURCES) {
    const out = createWriteStream(partial);
    let written = 0;
    try {
      const response = await net.fetch(`${source}${model.file}`, { cache: 'no-store' });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      const hash = createHash('sha256');
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        hash.update(value);
        written += value.byteLength;
        onBytes(value.byteLength);
        if (!out.write(value)) await once(out, 'drain');
      }
      await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
      if (written !== model.bytes || hash.digest('hex') !== model.sha256) throw new Error('the download did not match');
      await rm(target, { force: true });
      await rename(partial, target);
      return;
    } catch (error) {
      out.destroy();
      onBytes(-written);
      await rm(partial, { force: true }).catch(() => {});
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Download failed');
}

/** Fetches whichever of [files] are missing; true once all of them are on disk. */
function download(files: string[]): Promise<boolean> {
  for (const f of files) if (MODELS.some((m) => m.file === f)) queued.add(f);
  if (running) return running.then(() => files.every((f) => MODELS.some((m) => m.file === f && isPresent(m))));
  running = (async () => {
    mkdirSync(modelsDir(), { recursive: true });
    failed = null;
    let ok = true;
    while (queued.size > 0) {
      const wanted = MODELS.filter((m) => queued.has(m.file) && !isPresent(m));
      queued = new Set();
      if (wanted.length === 0) break;
      const total = wanted.reduce((sum, m) => sum + m.bytes, 0);
      let done = 0;
      let lastReport = 0;
      downloading = 0;
      changed();
      for (const model of wanted) {
        try {
          await fetchOne(model, (n) => {
            done += n;
            const now = Date.now();
            if (now - lastReport >= PROGRESS_INTERVAL_MS) {
              lastReport = now;
              downloading = Math.min(1, Math.max(0, done / total));
              changed();
            }
          });
        } catch (error) {
          ok = false;
          failed = error instanceof Error ? error.message : 'Download failed';
          console.warn('[models] could not fetch', model.file, error);
        }
      }
    }
    downloading = null;
    running = null;
    changed();
    return ok;
  })();
  return running.then(() => files.every((f) => MODELS.some((m) => m.file === f && isPresent(m))));
}

async function removeAll(): Promise<void> {
  await running?.catch(() => {});
  for (const m of MODELS) await rm(join(modelsDir(), m.file), { force: true }).catch(() => {});
  failed = null;
  changed();
}

/** bitchord-model://local/<file>: a model on disk, for the page and its workers. */
export function handleModelRequest(request: Request): Response {
  const name = decodeURIComponent(new URL(request.url).pathname.replace(/^\/+/, ''));
  const model = MODELS.find((m) => m.file === name);
  const cors = { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' };
  if (!model || !isPresent(model)) return new Response('not downloaded', { status: 404, headers: cors });
  const body = Readable.toWeb(createReadStream(join(modelsDir(), model.file))) as ReadableStream;
  return new Response(body, {
    status: 200,
    headers: { ...cors, 'Content-Type': 'application/octet-stream', 'Content-Length': String(model.bytes) },
  });
}

/** Lets go of any file this version doesn't use: an older model, or a fetch cut off midway. */
function removeStrays(): void {
  const dir = modelsDir();
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (MODELS.some((m) => m.file === name)) continue;
    try {
      rmSync(join(dir, name), { force: true, recursive: true });
    } catch {
      // in use or locked: tried again at the next launch
    }
  }
}

export function serveModels(window: () => BrowserWindow | null, fromPage: FromPage): void {
  removeStrays();
  push = (value) => {
    const contents = window()?.webContents;
    if (contents && !contents.isDestroyed()) contents.send('bitchord-models:event', value);
  };
  ipcMain.handle('bitchord-models:snapshot', (event) => (fromPage(event) ? snapshot() : null));
  ipcMain.handle('bitchord-models:download', (event, files: unknown) =>
    fromPage(event) && Array.isArray(files) ? download(files.filter((f): f is string => typeof f === 'string')) : false,
  );
  ipcMain.handle('bitchord-models:remove', async (event) => {
    if (fromPage(event)) await removeAll();
    return snapshot();
  });
}
