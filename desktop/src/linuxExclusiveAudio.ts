import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ExclusiveOutputDevice, ExclusiveState } from './exclusiveAudio';

const execFileAsync = promisify(execFile);

interface PactlSink {
  name?: string;
  description?: string;
  sample_specification?: string;
  active_port?: string | null;
  properties?: Record<string, string | undefined>;
}

interface ProbeResult {
  sampleRateHz: number;
  bitDepth: number;
  channels: number;
  durationSec: number;
  sampleFmt: string;
}

interface ActiveSession {
  ffmpeg: ChildProcess;
  pwcat: ChildProcess;
  tempDir: string | null;
  deviceId: string;
  deviceName: string;
  sourceSampleRateHz: number;
  sourceBitDepth: number;
  sourceChannels: number;
  outputSampleRateHz: number;
  outputBitDepth: number;
  outputContainerBits: number;
  durationSec: number;
  baseOffsetSec: number;
  startedAtMs: number;
  pausedAtMs: number | null;
  paused: boolean;
  ended: boolean;
  deviceLost: boolean;
  error: string;
  sourceArg: string;
}

const REQUIRED_TOOLS = ['pw-cat', 'ffmpeg', 'ffprobe', 'pactl'] as const;
let toolsAvailableCache: { ok: boolean; missing: string[] } | null = null;
let devicesCache: { at: number; list: ExclusiveOutputDevice[] } | null = null;
const DEVICES_CACHE_TTL_MS = 3_000;
let session: ActiveSession | null = null;
let lastState: ExclusiveState | null = null;

function emptyState(): ExclusiveState {
  return {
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
}

export function checkLinuxAudioTools(): { ok: boolean; missing: string[] } {
  if (toolsAvailableCache) return toolsAvailableCache;
  const missing: string[] = [];
  for (const bin of REQUIRED_TOOLS) {
    try {
      execFileSync('which', [bin], { stdio: 'ignore' });
    } catch {
      missing.push(bin);
    }
  }
  toolsAvailableCache = { ok: missing.length === 0, missing };
  return toolsAvailableCache;
}

function parseSampleSpec(spec: string | undefined): { bitDepth: number; channels: number; rateHz: number } {
  const s = spec ?? '';
  const bitMatch = s.match(/\b[usf](16|24|32)/i);
  const chMatch = s.match(/(\d+)ch/i);
  const rateMatch = s.match(/(\d+)Hz/i);
  return {
    bitDepth: bitMatch ? Number(bitMatch[1]) : 24,
    channels: chMatch ? Number(chMatch[1]) : 2,
    rateHz: rateMatch ? Number(rateMatch[1]) : 48_000,
  };
}

function getDefaultSinkName(): string {
  try {
    return execFileSync('pactl', ['get-default-sink'], { encoding: 'utf8', timeout: 1500 }).trim();
  } catch {
    return '';
  }
}

export function listLinuxDevices(): ExclusiveOutputDevice[] {
  const tools = checkLinuxAudioTools();
  if (!tools.ok) return [];
  const now = Date.now();
  if (devicesCache && now - devicesCache.at < DEVICES_CACHE_TTL_MS) {
    return devicesCache.list;
  }
  try {
    const raw = execFileSync('pactl', ['-f', 'json', 'list', 'sinks'], { encoding: 'utf8', timeout: 2000 });
    const sinks = JSON.parse(raw) as PactlSink[];
    const defaultName = getDefaultSinkName();
    const list = sinks
      .filter((s) => typeof s.name === 'string' && s.name.length > 0)
      .map((s) => {
        const name = s.name!;
        const props = s.properties ?? {};
        const bus = (props['device.bus'] ?? '').toLowerCase();
        const port = (s.active_port ?? '').toLowerCase();
        const desc = s.description || props['node.nick'] || name;
        const spec = parseSampleSpec(s.sample_specification);
        const isBluetooth = bus === 'bluetooth' || name.startsWith('bluez_') || /\bbluetooth\b/i.test(desc);
        const isExternal =
          !isBluetooth &&
          (bus === 'usb' ||
            /headphone|headset|lineout|line-out|spdif|iec958|hdmi/i.test(port) ||
            /headphone|dac|usb/i.test(desc));
        const enumerator = bus || (props['device.api'] ?? 'pipewire');
        return {
          id: name,
          name: desc,
          kind: port || 'sink',
          enumerator,
          isDefault: name === defaultName,
          isExternal,
          isBluetooth,
          defaultSampleRateHz: spec.rateHz,
          defaultChannels: spec.channels,
          defaultBitDepth: spec.bitDepth,
        };
      });
    devicesCache = { at: now, list };
    return list;
  } catch (error) {
    console.warn('BitChord: listLinuxDevices failed:', error);
    return devicesCache?.list ?? [];
  }
}

function pcmFormatsForBitDepth(bitDepth: number): { ffmpegFmt: string; pwFmt: string; outBits: number; containerBits: number } {
  if (bitDepth <= 16) {
    return { ffmpegFmt: 's16le', pwFmt: 's16', outBits: 16, containerBits: 16 };
  }
  if (bitDepth <= 24) {
    return { ffmpegFmt: 's32le', pwFmt: 's32', outBits: 24, containerBits: 32 };
  }
  return { ffmpegFmt: 's32le', pwFmt: 's32', outBits: 32, containerBits: 32 };
}

/**
 * MUST be async! Calling ffprobe synchronously blocks the Electron main thread,
 * deadlocking our own loopback HTTP proxy (`127.0.0.1:<port>/audio`).
 */
async function probeSource(sourceArg: string): Promise<ProbeResult> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'a:0',
        '-show_entries', 'stream=sample_rate,channels,bits_per_raw_sample,bits_per_sample,sample_fmt:format=duration',
        '-of', 'json',
        sourceArg,
      ],
      { encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024 },
    );
    const data = JSON.parse(stdout) as {
      streams?: Array<{
        sample_rate?: string;
        channels?: number;
        bits_per_raw_sample?: string;
        bits_per_sample?: number;
        sample_fmt?: string;
      }>;
      format?: { duration?: string };
    };
    const stream = data.streams?.[0];
    const sampleRateHz = Math.max(8_000, Number(stream?.sample_rate) || 48_000);
    const channels = Math.max(1, Number(stream?.channels) || 2);
    const rawBits = Number(stream?.bits_per_raw_sample) || Number(stream?.bits_per_sample) || 0;
    const sampleFmt = stream?.sample_fmt ?? '';
    const bitDepth =
      rawBits > 0
        ? rawBits
        : /s16|u8/i.test(sampleFmt)
          ? 16
          : 24;
    const durationSec = Math.max(0, Number(data.format?.duration) || 0);
    return { sampleRateHz, bitDepth, channels, durationSec, sampleFmt };
  } catch (err) {
    console.warn('BitChord: ffprobe failed, falling back to 48kHz/24-bit:', err);
    return { sampleRateHz: 48_000, bitDepth: 24, channels: 2, durationSec: 0, sampleFmt: '' };
  }
}

function snapshotSession(s: ActiveSession): ExclusiveState {
  const now = performance.now();
  const elapsedSec = s.paused
    ? (s.pausedAtMs !== null ? Math.max(0, (s.pausedAtMs - s.startedAtMs) / 1000) : 0)
    : Math.max(0, (now - s.startedAtMs) / 1000);
  const currentTimeSec = s.durationSec > 0 ? Math.min(s.durationSec, s.baseOffsetSec + elapsedSec) : s.baseOffsetSec + elapsedSec;
  return {
    active: !s.ended && !s.deviceLost,
    paused: s.paused,
    ended: s.ended,
    deviceLost: s.deviceLost,
    clockFlowing: !s.paused && !s.ended && !s.deviceLost,
    deviceId: s.deviceId,
    deviceName: s.deviceName,
    currentTimeSec,
    durationSec: s.durationSec,
    sourceSampleRateHz: s.sourceSampleRateHz,
    sourceBitDepth: s.sourceBitDepth,
    sourceChannels: s.sourceChannels,
    outputSampleRateHz: s.outputSampleRateHz,
    outputBitDepth: s.outputBitDepth,
    outputContainerBits: s.outputContainerBits,
    bufferFrames: 1024,
    latencyMs: Math.round((1024 / Math.max(1, s.outputSampleRateHz)) * 1000),
    error: s.error,
  };
}

function killPipeline(s: ActiveSession | null, cleanupTemp: boolean): void {
  if (!s) return;
  // Stopped (SIGSTOP) processes ignore SIGTERM on Linux; SIGKILL reaps them immediately even when paused.
  try { s.ffmpeg.kill('SIGKILL'); } catch {}
  try { s.pwcat.kill('SIGKILL'); } catch {}
  if (cleanupTemp && s.tempDir) {
    try { rmSync(s.tempDir, { recursive: true, force: true }); } catch {}
    s.tempDir = null;
  }
}

function spawnPipeline(
  sourceArg: string,
  device: ExclusiveOutputDevice,
  probe: ProbeResult,
  startSec: number,
  paused: boolean,
  tempDir: string | null,
): ActiveSession {
  const fmt = pcmFormatsForBitDepth(probe.bitDepth);
  const ffmpegArgs = [
    '-hide_banner',
    '-loglevel', 'error',
    ...(startSec > 0 ? ['-ss', startSec.toFixed(3)] : []),
    '-i', sourceArg,
    '-vn',
    '-ac', String(probe.channels),
    '-ar', String(probe.sampleRateHz),
    '-f', fmt.ffmpegFmt,
    '-acodec', `pcm_${fmt.ffmpegFmt}`,
    'pipe:1',
  ];
  const pwcatArgs = [
    '--playback',
    '--raw',
    `--target=${device.id}`,
    `--rate=${probe.sampleRateHz}`,
    `--channels=${probe.channels}`,
    `--format=${fmt.pwFmt}`,
    '--media-role=Music',
    '-',
  ];

  const ffmpeg = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  const pwcat = spawn('pw-cat', pwcatArgs, { stdio: ['pipe', 'ignore', 'pipe'] });

  const active: ActiveSession = {
    ffmpeg,
    pwcat,
    tempDir,
    deviceId: device.id,
    deviceName: device.name,
    sourceSampleRateHz: probe.sampleRateHz,
    sourceBitDepth: probe.bitDepth,
    sourceChannels: probe.channels,
    outputSampleRateHz: probe.sampleRateHz,
    outputBitDepth: fmt.outBits,
    outputContainerBits: fmt.containerBits,
    durationSec: probe.durationSec,
    baseOffsetSec: startSec,
    startedAtMs: performance.now(),
    pausedAtMs: paused ? performance.now() : null,
    paused,
    ended: false,
    deviceLost: false,
    error: '',
    sourceArg,
  };

  ffmpeg.stdout.pipe(pwcat.stdin);
  ffmpeg.stdout.on('error', () => {});
  pwcat.stdin.on('error', () => {});
  // Always drain stderr so child pipes never fill up and stall.
  ffmpeg.stderr.on('data', (chunk) => {
    const msg = String(chunk).trim();
    if (msg && session === active) active.error = msg;
  });
  pwcat.stderr.on('data', (chunk) => {
    const msg = String(chunk).trim();
    if (msg && session === active) active.error = msg;
  });

  if (paused) {
    try { ffmpeg.kill('SIGSTOP'); } catch {}
    try { pwcat.kill('SIGSTOP'); } catch {}
  }

  pwcat.on('exit', (code) => {
    try { ffmpeg.kill('SIGKILL'); } catch {}
    if (session !== active) return;
    if (code === 0) {
      active.ended = true;
    } else if (!active.ended) {
      active.deviceLost = true;
      if (!active.error) active.error = `pw-cat exited with code ${code ?? 'signal'}`;
    }
    lastState = snapshotSession(active);
  });

  ffmpeg.on('error', (err) => {
    if (session !== active) return;
    active.error = String(err);
    active.ended = true;
    lastState = snapshotSession(active);
  });

  pwcat.on('error', (err) => {
    if (session !== active) return;
    active.error = String(err);
    active.deviceLost = true;
    lastState = snapshotSession(active);
  });

  return active;
}

export async function startLinuxPlayback(options: {
  path?: string;
  bytes?: Uint8Array;
  device: ExclusiveOutputDevice;
  startSec?: number;
  paused?: boolean;
}): Promise<{ ok: boolean; error: string; state: ExclusiveState }> {
  const tools = checkLinuxAudioTools();
  if (!tools.ok) {
    return {
      ok: false,
      error: `Missing Linux audio tools: ${tools.missing.join(', ')}`,
      state: emptyState(),
    };
  }

  stopLinuxPlayback();

  let tempDir: string | null = null;
  let sourceArg = options.path;
  if (!sourceArg && options.bytes && options.bytes.byteLength > 0) {
    tempDir = mkdtempSync(join(tmpdir(), 'bitchord-pw-'));
    const tempPath = join(tempDir, 'track.audio');
    writeFileSync(tempPath, options.bytes);
    sourceArg = tempPath;
  }
  if (!sourceArg) {
    return { ok: false, error: 'No audio source provided', state: emptyState() };
  }

  const probe = await probeSource(sourceArg);
  const startSec = typeof options.startSec === 'number' && Number.isFinite(options.startSec) ? Math.max(0, options.startSec) : 0;
  const paused = Boolean(options.paused);

  session = spawnPipeline(sourceArg, options.device, probe, startSec, paused, tempDir);
  lastState = snapshotSession(session);
  return { ok: true, error: '', state: lastState };
}

export function pauseLinuxPlayback(): void {
  if (!session || session.paused || session.ended) return;
  session.paused = true;
  session.pausedAtMs = performance.now();
  try { session.ffmpeg.kill('SIGSTOP'); } catch {}
  try { session.pwcat.kill('SIGSTOP'); } catch {}
  lastState = snapshotSession(session);
}

export function resumeLinuxPlayback(): void {
  if (!session || !session.paused || session.ended) return;
  const now = performance.now();
  if (session.pausedAtMs !== null) {
    session.startedAtMs += now - session.pausedAtMs;
  }
  session.paused = false;
  session.pausedAtMs = null;
  try { session.ffmpeg.kill('SIGCONT'); } catch {}
  try { session.pwcat.kill('SIGCONT'); } catch {}
  lastState = snapshotSession(session);
}

export function seekLinuxPlayback(sec: number): void {
  if (!session) return;
  const clamped = Number.isFinite(sec) ? Math.max(0, sec) : 0;
  const prev = session;
  const target = prev.durationSec > 0 ? Math.min(prev.durationSec, clamped) : clamped;
  const probe: ProbeResult = {
    sampleRateHz: prev.sourceSampleRateHz,
    bitDepth: prev.sourceBitDepth,
    channels: prev.sourceChannels,
    durationSec: prev.durationSec,
    sampleFmt: '',
  };
  const device: ExclusiveOutputDevice = {
    id: prev.deviceId,
    name: prev.deviceName,
    kind: 'sink',
    enumerator: 'pipewire',
    isDefault: false,
    isExternal: true,
    defaultSampleRateHz: prev.outputSampleRateHz,
    defaultChannels: prev.sourceChannels,
    defaultBitDepth: prev.outputBitDepth,
  };
  const tempDir = prev.tempDir;
  prev.tempDir = null;
  killPipeline(prev, false);
  session = spawnPipeline(prev.sourceArg, device, probe, target, prev.paused, tempDir);
  lastState = snapshotSession(session);
}

export function stopLinuxPlayback(): void {
  const prev = session;
  session = null;
  killPipeline(prev, true);
  lastState = emptyState();
}

export function getLinuxPlaybackState(): ExclusiveState {
  if (session) {
    lastState = snapshotSession(session);
    return lastState;
  }
  return lastState ?? emptyState();
}
