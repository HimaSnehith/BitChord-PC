import { app, net } from 'electron';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { notifyMonochromeUnauthorized, prepareMonochromeRequest } from './monochrome';
import {
  checkLinuxAudioTools,
  getLinuxPlaybackState,
  listLinuxDevices,
  pauseLinuxPlayback,
  resumeLinuxPlayback,
  seekLinuxPlayback,
  startLinuxPlayback,
  stopLinuxPlayback,
} from './linuxExclusiveAudio';

/** Compile-time baked exclusive audio backend (set by desktop/scripts/build.mjs). */
declare const __EXCLUSIVE_BACKEND__: ExclusiveBackend;

export type ExclusiveBackend = 'wasapi' | 'pipewire' | 'none';

export const BAKED_EXCLUSIVE_BACKEND: ExclusiveBackend =
  typeof __EXCLUSIVE_BACKEND__ !== 'undefined'
    ? __EXCLUSIVE_BACKEND__
    : process.platform === 'win32'
      ? 'wasapi'
      : process.platform === 'linux'
        ? 'pipewire'
        : 'none';

export interface ExclusiveCapabilities {
  platform: NodeJS.Platform;
  osName: string;
  backend: ExclusiveBackend;
  backendLabel: string;
  decoderLabel: string;
  supported: boolean;
  reason?: string;
}

export interface ExclusiveOutputDevice {
  id: string;
  name: string;
  kind: string;
  enumerator: string;
  isDefault: boolean;
  isExternal: boolean;
  isBluetooth?: boolean;
  defaultSampleRateHz: number;
  defaultChannels: number;
  defaultBitDepth: number;
}

export interface ExclusiveState {
  active: boolean;
  paused: boolean;
  ended: boolean;
  deviceLost: boolean;
  clockFlowing?: boolean;
  deviceId: string;
  deviceName: string;
  currentTimeSec: number;
  durationSec: number;
  sourceSampleRateHz: number;
  sourceBitDepth: number;
  sourceChannels: number;
  outputSampleRateHz: number;
  outputBitDepth: number;
  outputContainerBits: number;
  bufferFrames: number;
  latencyMs: number;
  error: string;
}

export interface ExclusiveStartOptions {
  path?: string;
  url?: string;
  bytes?: Uint8Array;
  deviceId?: string | null;
  autoExternalOnly?: boolean;
  startSec?: number;
  paused?: boolean;
}

export interface ExclusiveStartResult {
  ok: boolean;
  error: string;
  fallbackReason?: string;
  state: ExclusiveState;
}

interface NativeWasapiModule {
  listDevices(): ExclusiveOutputDevice[];
  start(options: {
    path?: string;
    bytes?: Uint8Array;
    deviceId?: string;
    startSec?: number;
    paused?: boolean;
  }): { ok: boolean; error: string; state: ExclusiveState };
  startAsync(options: {
    path?: string;
    bytes?: Uint8Array;
    deviceId?: string;
    startSec?: number;
    paused?: boolean;
  }): Promise<{ ok: boolean; error: string; state: ExclusiveState }>;
  pause(): void;
  resume(): void;
  seek(sec: number): void;
  stop(): void;
  stopAsync(): Promise<void>;
  getState(): ExclusiveState;
}

export const EMPTY_EXCLUSIVE_STATE: ExclusiveState = {
  active: false,
  paused: false,
  ended: false,
  deviceLost: false,
  clockFlowing: false,
  deviceId: '',
  deviceName: '',
  currentTimeSec: 0,
  durationSec: 0,
  sourceSampleRateHz: 0,
  sourceBitDepth: 0,
  sourceChannels: 0,
  outputSampleRateHz: 0,
  outputBitDepth: 0,
  outputContainerBits: 0,
  bufferFrames: 0,
  latencyMs: 0,
  error: '',
};

let nativeCache: NativeWasapiModule | null | undefined;
let capabilitiesCache: ExclusiveCapabilities | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let stateListener: ((state: ExclusiveState) => void) | null = null;
let activeStreamProxy: Server | null = null;
let opSeq = 0;

function nativeFilenameForPlatform(platform: NodeJS.Platform): string | null {
  return platform === 'win32' ? 'wasapi_exclusive.node' : null;
}

function loadNativeAddon(): NativeWasapiModule | null {
  if (nativeCache !== undefined) return nativeCache;
  const addonFile = nativeFilenameForPlatform(process.platform);
  if (!addonFile) {
    nativeCache = null;
    return null;
  }

  const candidates = [join(__dirname, addonFile), join(__dirname, '..', 'out', addonFile)].map((p) =>
    p.includes('app.asar') ? p.replace('app.asar', 'app.asar.unpacked') : p,
  );

  const target = candidates.find((p) => existsSync(p));
  if (!target) {
    nativeCache = null;
    return null;
  }

  try {
    const req = createRequire(typeof __filename !== 'undefined' ? __filename : import.meta.url);
    nativeCache = req(target) as NativeWasapiModule;
    return nativeCache;
  } catch (error) {
    console.warn(`BitChord: failed to load native audio addon at ${target}:`, error);
    nativeCache = null;
    return null;
  }
}

export function detectExclusiveCapabilities(
  platform: NodeJS.Platform = process.platform,
  nativeAvailable = platform === process.platform
    ? (platform === 'win32' ? loadNativeAddon() !== null : platform === 'linux' ? checkLinuxAudioTools().ok : false)
    : false,
): ExclusiveCapabilities {
  switch (platform) {
    case 'win32':
      return {
        platform,
        osName: 'Windows',
        backend: 'wasapi',
        backendLabel: 'WASAPI Exclusive',
        decoderLabel: 'Windows Media Foundation (Native)',
        supported: nativeAvailable,
        ...(nativeAvailable ? {} : { reason: 'Native WASAPI Exclusive module (wasapi_exclusive.node) is not built' }),
      };
    case 'linux': {
      const tools = platform === process.platform ? checkLinuxAudioTools() : { ok: nativeAvailable, missing: [] };
      return {
        platform,
        osName: 'Linux',
        backend: 'pipewire',
        backendLabel: 'PipeWire Direct',
        decoderLabel: 'ffmpeg + PipeWire Native',
        supported: tools.ok,
        ...(tools.ok ? {} : { reason: `Missing Linux audio tools: ${tools.missing.join(', ')}` }),
      };
    }
    default:
      return {
        platform,
        osName: platform,
        backend: 'none',
        backendLabel: 'Unsupported OS',
        decoderLabel: 'Unavailable',
        supported: false,
        reason: 'Bit-Perfect output is only available on Windows (WASAPI Exclusive) and Linux (PipeWire Direct)',
      };
  }
}

/** Returns the compile-time baked audio backend capabilities, cached in main-process memory. */
export function getExclusiveCapabilities(): ExclusiveCapabilities {
  if (!capabilitiesCache) {
    if (BAKED_EXCLUSIVE_BACKEND === 'wasapi') {
      capabilitiesCache = detectExclusiveCapabilities('win32', loadNativeAddon() !== null);
    } else if (BAKED_EXCLUSIVE_BACKEND === 'pipewire') {
      const tools = checkLinuxAudioTools();
      capabilitiesCache = detectExclusiveCapabilities('linux', tools.ok);
    } else {
      capabilitiesCache = detectExclusiveCapabilities(process.platform, false);
    }
  }
  return capabilitiesCache;
}

export function isExclusiveSupported(): boolean {
  return getExclusiveCapabilities().supported;
}

export function listExclusiveDevices(): ExclusiveOutputDevice[] {
  if (BAKED_EXCLUSIVE_BACKEND === 'pipewire') {
    return listLinuxDevices();
  }
  if (BAKED_EXCLUSIVE_BACKEND !== 'wasapi') return [];
  const mod = loadNativeAddon();
  if (!mod) return [];
  try {
    return mod.listDevices();
  } catch (error) {
    console.warn('BitChord: listExclusiveDevices failed:', error);
    return [];
  }
}

export function isBluetoothAudioDevice(
  device: Pick<ExclusiveOutputDevice, 'name' | 'enumerator' | 'isBluetooth'>,
): boolean {
  if (device.isBluetooth) return true;
  const enumerator = device.enumerator ?? '';
  const name = device.name ?? '';
  return /^bth/i.test(enumerator) || /bluetooth/i.test(enumerator) || /\bbluetooth\b/i.test(name) || /hands-free ag/i.test(name);
}

export function isBitPerfectEligibleDevice(
  device: Pick<ExclusiveOutputDevice, 'name' | 'enumerator' | 'isExternal' | 'isBluetooth'>,
): boolean {
  return Boolean(device.isExternal) && !isBluetoothAudioDevice(device);
}

/**
 * Chooses the best active external audio output (USB DAC, SPDIF, line out, external headphones).
 * Excludes built-in/laptop speakers and Bluetooth endpoints.
 * Prefers the active default device if it is external, otherwise selects the first external DAC/USB device.
 */
export function pickAutoExternalDevice(devices: ExclusiveOutputDevice[]): ExclusiveOutputDevice | null {
  const eligible = devices.filter(isBitPerfectEligibleDevice);
  const defaultExt = eligible.find((d) => d.isDefault);
  if (defaultExt) return defaultExt;
  const usbExt = eligible.find((d) => /usb/i.test(d.enumerator));
  if (usbExt) return usbExt;
  return eligible[0] ?? null;
}

/** Resolves the WASAPI endpoint to open, honoring [requestedId], Auto-External gating, and built-in/Bluetooth exclusion. */
export function resolveExclusiveTargetDevice(
  devices: ExclusiveOutputDevice[],
  requestedId: string | null | undefined,
  autoExternalOnly: boolean,
): { device: ExclusiveOutputDevice | null; reason?: string } {
  if (devices.length === 0) return { device: null, reason: 'No active Windows audio output devices found' };
  const cleanId = typeof requestedId === 'string' && requestedId.trim() ? requestedId.trim() : null;
  if (cleanId) {
    const exact = devices.find((d) => d.id === cleanId);
    if (!exact) return { device: null, reason: 'Selected external DAC / audio device is disconnected' };
    if (isBluetoothAudioDevice(exact)) {
      return { device: null, reason: 'Bit-Perfect output is not available on Bluetooth devices' };
    }
    if (!exact.isExternal) {
      return { device: null, reason: 'Bit-Perfect output is not available on built-in speakers' };
    }
    return { device: exact };
  }
  const defaultDev = devices.find((d) => d.isDefault);
  if (autoExternalOnly) {
    const ext = pickAutoExternalDevice(devices);
    if (!ext) {
      return {
        device: null,
        reason: defaultDev && isBluetoothAudioDevice(defaultDev)
          ? 'Bit-Perfect output is not available on Bluetooth devices'
          : 'No external speaker or USB DAC connected',
      };
    }
    return { device: ext };
  }
  if (defaultDev) {
    if (isBluetoothAudioDevice(defaultDev)) {
      return { device: null, reason: 'Bit-Perfect output is not available on Bluetooth devices' };
    }
    if (!defaultDev.isExternal) {
      return { device: null, reason: 'Bit-Perfect output is not available on built-in speakers' };
    }
    return { device: defaultDev };
  }
  const candidate = pickAutoExternalDevice(devices);
  if (!candidate) {
    return { device: null, reason: 'Bit-Perfect output is not available on built-in speakers' };
  }
  return { device: candidate };
}

function stopPolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function closeStreamProxy(): void {
  if (!activeStreamProxy) return;
  const server = activeStreamProxy;
  activeStreamProxy = null;
  try {
    server.closeAllConnections?.();
    server.close();
  } catch {
    // Ignore close errors.
  }
}

async function openLoopbackHttpProxy(remoteUrl: string): Promise<string> {
  closeStreamProxy();
  const userAgent = `BitChord/v${app.getVersion()} (desktop; ${process.platform})`;
  const parsed = new URL(remoteUrl);
  const targetUrl = parsed.protocol === 'bitchord-addon:' ? `https://${parsed.host}${parsed.pathname}${parsed.search}` : remoteUrl;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const abort = new AbortController();
    let upstreamStream: Readable | null = null;
    res.on('close', () => {
      abort.abort();
      upstreamStream?.destroy();
    });
    try {
      const headers: Record<string, string> = { 'User-Agent': userAgent };
      if (typeof req.headers.range === 'string') headers.Range = req.headers.range;
      const prepared = prepareMonochromeRequest(targetUrl, headers);
      const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
      const upstream = await net.fetch(prepared.url, {
        method,
        headers,
        credentials: 'omit',
        signal: abort.signal,
        bypassCustomProtocolHandlers: true,
        ...(headers.Range && { cache: 'no-store' }),
      });
      if (upstream.status === 401 && prepared.protectedHost) {
        notifyMonochromeUnauthorized(prepared.url);
      }
      const outHeaders: Record<string, string> = {};
      for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        const v = upstream.headers.get(name);
        if (v) outHeaders[name] = v;
      }
      res.writeHead(upstream.status, outHeaders);
      if (method === 'HEAD' || !upstream.body) {
        res.end();
        return;
      }
      upstreamStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
      upstreamStream.on('error', () => {
        if (!res.destroyed) res.destroy();
      });
      upstreamStream.pipe(res);
    } catch {
      if (!res.headersSent) res.writeHead(502);
      if (!res.destroyed) res.end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  activeStreamProxy = server;
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    closeStreamProxy();
    throw new Error('Failed starting local exclusive media proxy');
  }
  return `http://127.0.0.1:${addr.port}/audio`;
}

function startPolling(getState: () => ExclusiveState, stopBackend: () => void): void {
  stopPolling();
  pollTimer = setInterval(() => {
    try {
      const state = getState();
      stateListener?.(state);
      if (!state.active || state.ended || state.deviceLost) {
        if (state.ended || state.deviceLost) {
          stopBackend();
          closeStreamProxy();
        }
        stopPolling();
      }
    } catch {
      stopPolling();
    }
  }, 200);
}

export function onExclusiveState(listener: (state: ExclusiveState) => void): void {
  stateListener = listener;
}

export async function startExclusivePlayback(options: ExclusiveStartOptions): Promise<ExclusiveStartResult> {
  const mySeq = ++opSeq;
  const caps = getExclusiveCapabilities();
  if (!caps.supported) {
    return {
      ok: false,
      error: caps.reason ?? `Bit-Perfect output is unavailable on ${caps.osName}`,
      state: { ...EMPTY_EXCLUSIVE_STATE },
    };
  }

  const devices = listExclusiveDevices();
  const target = resolveExclusiveTargetDevice(devices, options.deviceId, options.autoExternalOnly !== false);
  if (!target.device) {
    if (BAKED_EXCLUSIVE_BACKEND === 'pipewire') stopLinuxPlayback();
    else {
      const mod = loadNativeAddon();
      if (mod) await mod.stopAsync().catch(() => mod.stop());
    }
    closeStreamProxy();
    stopPolling();
    const empty = { ...EMPTY_EXCLUSIVE_STATE };
    stateListener?.(empty);
    return {
      ok: false,
      error: target.reason ?? 'Target audio output unavailable',
      fallbackReason: target.reason,
      state: empty,
    };
  }

  let bytes: Uint8Array | undefined;
  if (options.bytes instanceof Uint8Array) bytes = options.bytes;
  else if (ArrayBuffer.isView(options.bytes)) {
    const view = options.bytes as ArrayBufferView;
    bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }

  if (BAKED_EXCLUSIVE_BACKEND === 'pipewire') {
    stopLinuxPlayback();
  } else {
    const mod = loadNativeAddon();
    if (!mod) {
      return { ok: false, error: caps.reason ?? 'Native audio backend unavailable', state: { ...EMPTY_EXCLUSIVE_STATE } };
    }
    await mod.stopAsync().catch(() => mod.stop());
  }
  closeStreamProxy();
  if (mySeq !== opSeq) {
    return { ok: false, error: 'Cancelled by newer playback request', state: { ...EMPTY_EXCLUSIVE_STATE } };
  }

  let sourcePath = typeof options.path === 'string' ? options.path : undefined;
  if (!sourcePath && !bytes && typeof options.url === 'string' && /^(https?|bitchord-addon):\/\//i.test(options.url)) {
    sourcePath = await openLoopbackHttpProxy(options.url);
    if (mySeq !== opSeq) {
      closeStreamProxy();
      return { ok: false, error: 'Cancelled by newer playback request', state: { ...EMPTY_EXCLUSIVE_STATE } };
    }
  }

  if (BAKED_EXCLUSIVE_BACKEND === 'pipewire') {
    const res = await startLinuxPlayback({
      path: sourcePath,
      bytes,
      device: target.device,
      startSec: typeof options.startSec === 'number' && Number.isFinite(options.startSec) ? options.startSec : 0,
      paused: Boolean(options.paused),
    });
    if (mySeq !== opSeq) {
      stopLinuxPlayback();
      closeStreamProxy();
      stopPolling();
      return { ok: false, error: 'Cancelled by newer playback request', state: { ...EMPTY_EXCLUSIVE_STATE } };
    }
    if (!res.ok) closeStreamProxy();
    stateListener?.(res.state);
    if (res.ok) startPolling(getLinuxPlaybackState, stopLinuxPlayback);
    else stopPolling();
    return res;
  }

  const mod = loadNativeAddon()!;
  const res = await mod.startAsync({
    path: sourcePath,
    bytes,
    deviceId: target.device.id,
    startSec: typeof options.startSec === 'number' && Number.isFinite(options.startSec) ? options.startSec : 0,
    paused: Boolean(options.paused),
  });

  if (mySeq !== opSeq) {
    await mod.stopAsync().catch(() => mod.stop());
    closeStreamProxy();
    stopPolling();
    return { ok: false, error: 'Cancelled by newer playback request', state: { ...EMPTY_EXCLUSIVE_STATE } };
  }

  if (!res.ok) closeStreamProxy();
  stateListener?.(res.state);
  if (res.ok) startPolling(() => mod.getState(), () => mod.stop());
  else stopPolling();
  return res;
}

export function pauseExclusivePlayback(): void {
  if (BAKED_EXCLUSIVE_BACKEND === 'pipewire') {
    pauseLinuxPlayback();
    stateListener?.(getLinuxPlaybackState());
    return;
  }
  const mod = loadNativeAddon();
  if (!mod) return;
  mod.pause();
  stateListener?.(mod.getState());
}

export function resumeExclusivePlayback(): void {
  if (BAKED_EXCLUSIVE_BACKEND === 'pipewire') {
    resumeLinuxPlayback();
    stateListener?.(getLinuxPlaybackState());
    return;
  }
  const mod = loadNativeAddon();
  if (!mod) return;
  mod.resume();
  stateListener?.(mod.getState());
}

export function seekExclusivePlayback(sec: number): void {
  const safe = Number.isFinite(sec) ? Math.max(0, sec) : 0;
  if (BAKED_EXCLUSIVE_BACKEND === 'pipewire') {
    seekLinuxPlayback(safe);
    stateListener?.(getLinuxPlaybackState());
    return;
  }
  const mod = loadNativeAddon();
  if (!mod) return;
  mod.seek(safe);
  stateListener?.(mod.getState());
}

export async function stopExclusivePlayback(): Promise<void> {
  opSeq++;
  stopPolling();
  if (BAKED_EXCLUSIVE_BACKEND === 'pipewire') {
    stopLinuxPlayback();
  } else {
    const mod = loadNativeAddon();
    if (mod) await mod.stopAsync().catch(() => mod.stop());
  }
  closeStreamProxy();
  stateListener?.({ ...EMPTY_EXCLUSIVE_STATE });
}

export function disposeExclusiveSync(): void {
  opSeq++;
  stopPolling();
  if (BAKED_EXCLUSIVE_BACKEND === 'pipewire') {
    stopLinuxPlayback();
  } else {
    const mod = loadNativeAddon();
    if (mod) mod.stop();
  }
  closeStreamProxy();
}

export function getExclusivePlaybackState(): ExclusiveState {
  if (BAKED_EXCLUSIVE_BACKEND === 'pipewire') {
    return getLinuxPlaybackState();
  }
  const mod = loadNativeAddon();
  if (!mod) return { ...EMPTY_EXCLUSIVE_STATE };
  return mod.getState();
}
