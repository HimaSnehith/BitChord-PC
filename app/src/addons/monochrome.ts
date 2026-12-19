import { BridgeCallError } from '@bitchord/shared/bridge';
import { getBridge } from '@/extension/bridge';
import { trackLog } from '@/playback/trackLog';
import {
  AddonNotFound,
  AddonRejected,
  AddonUnavailable,
  SharedCalls,
  normalizeBase,
  redact,
  type AddonSourceClient,
} from './client';
import type { AddonManifest, AddonQualityOption, AddonStream, AddonTrack } from './models';
import {
  DEFAULT_MONOCHROME_API,
  isMonochromeInstancesUrl,
  isMonochromeStUrl,
  useMonochromeSession,
} from './monochromeSession';

const INSTANCES_TTL_MS = 30 * 60_000;
const SEARCH_TTL_MS = 3 * 60_000;
const STREAM_TTL_MS = 2 * 60_000;
const PROBE_QUERY = 'music';
const SEARCH_LIMIT = 40;
const SEARCH_MERGE_GRACE_MS = 1200;
const PROBE_BYTES = 512;
const CALL_TIMEOUT_MS = 50_000;
const COOLDOWN_THRESHOLD = 3;
const COOLDOWN_MS = 60_000;
const MAX_TRANSIENT_RETRIES = 2;
const RETRY_BASE_MS = 500;
const RETRY_CAP_MS = 4000;

const QUALITY_HI_RES = 'HI_RES_LOSSLESS';
const QUALITY_LOSSLESS = 'LOSSLESS';
const QUALITY_HIGH = 'HIGH';
const QUALITY_LOW = 'LOW';

const HI_RES_HINT = /hi[-_ ]?res|24[-_ ]?bit/i;
const ATMOS_HINT = /atmos|dolby|eac3[_-]?joc|ec-?3/i;

class ListenUnavailable extends AddonUnavailable {
  constructor(
    message: string,
    readonly source: string | null = null,
  ) {
    super(message);
  }
}

const keyOf = (...parts: string[]) => parts.map((p) => `${p.length}:${p}`).join('|');

interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  bodyEncoding: 'text' | 'base64';
  url: string;
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function decodeBase64Text(encoded: string): string {
  const normalized = encoded.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const bytes = decodeBase64Bytes(padded);
  return new TextDecoder('utf-8').decode(bytes);
}

function encodeBase64Text(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin);
}

function isAudioContentType(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return ct.startsWith('audio/') || ct.includes('application/octet-stream');
}

function isAudioMagic(head: Uint8Array): boolean {
  const at = (offset: number, ascii: string) =>
    head.length >= offset + ascii.length && [...ascii].every((ch, i) => head[offset + i] === ch.charCodeAt(0));
  return (
    at(0, 'fLaC') ||
    at(0, 'OggS') ||
    at(0, 'ID3') ||
    at(4, 'ftyp') ||
    (at(0, 'RIFF') && at(8, 'WAVE')) ||
    (head.length >= 2 && head[0] === 0xff && (head[1]! & 0xe0) === 0xe0)
  );
}

export function formatCoverUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return value;
  const hex = value.replaceAll('-', '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) return null;
  return `https://resources.tidal.com/images/${hex.slice(0, 8)}/${hex.slice(8, 12)}/${hex.slice(12, 16)}/${hex.slice(16, 20)}/${hex.slice(20, 32)}/1280x1280.jpg`;
}

function header(headers: Record<string, string>, name: string): string | null {
  const wanted = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === wanted) return v;
  }
  return null;
}

function tracksUrl(base: string, segments: string[], params: Record<string, string>): string {
  const u = new URL(base);
  const pathPrefix = u.pathname.replace(/\/+$/, '');
  u.pathname = `${pathPrefix}/${segments.map((s) => encodeURIComponent(s)).join('/')}`;
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

function hifiUrl(base: string, segment: string, params: Record<string, string>): string {
  const u = new URL(base);
  const pathPrefix = u.pathname.replace(/\/+$/, '');
  u.pathname = `${pathPrefix}/${encodeURIComponent(segment)}/`;
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

function parseV2SearchTracks(root: unknown): AddonTrack[] {
  if (!root || typeof root !== 'object') return [];
  const obj = root as Record<string, unknown>;
  const rawTracks = Array.isArray(obj.tracks) ? obj.tracks : [];
  const rawTop = Array.isArray(obj.topResults)
    ? obj.topResults.filter((el) => {
        if (!el || typeof el !== 'object') return false;
        const t = (el as Record<string, unknown>).entityType;
        return t == null || (typeof t === 'string' && t.toLowerCase() === 'track');
      })
    : [];

  const seen = new Set<string>();
  const out: AddonTrack[] = [];
  for (const el of [...rawTracks, ...rawTop]) {
    if (!el || typeof el !== 'object') continue;
    const item = el as Record<string, unknown>;
    if (item.playable === false) continue;

    const rawId = item.trackId ?? item.id ?? item.recordingId;
    const id = rawId != null ? String(rawId).trim() : '';
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);

    const artistNames = Array.isArray(item.artistNames)
      ? item.artistNames.map((a) => (typeof a === 'string' ? a.trim() : '')).filter(Boolean)
      : [];
    const artistObjs = Array.isArray(item.artists)
      ? item.artists
          .map((a) => {
            if (!a || typeof a !== 'object') return '';
            const rec = a as Record<string, unknown>;
            return String(rec.name ?? rec.displayName ?? '').trim();
          })
          .filter(Boolean)
      : [];
    const artist = artistNames.length ? artistNames.join(', ') : artistObjs.join(', ');

    const releaseTitle =
      item.release && typeof item.release === 'object' ? (item.release as Record<string, unknown>).title : undefined;
    const album = String(item.albumTitle ?? item.releaseTitle ?? releaseTitle ?? '').trim();
    const artwork = formatCoverUrl(item.artwork ?? item.cover);
    const rawDuration = typeof item.duration === 'number' ? item.duration : Number(item.duration);
    const durationSec =
      Number.isFinite(rawDuration) && rawDuration > 0
        ? rawDuration > 1000
          ? Math.round(rawDuration / 1000)
          : Math.round(rawDuration)
        : null;

    out.push({
      id,
      title,
      artist,
      album,
      durationSec,
      artwork,
      audioQuality: QUALITY_LOSSLESS,
      format: 'FLAC',
      isHiRes: false,
      isDolbyAtmos: false,
      streamURL: null,
      explicit: typeof item.explicit === 'boolean' ? item.explicit : null,
    });
  }
  return out;
}

export function mergeMonochromeSearchTracks(primary: AddonTrack[], secondary: AddonTrack[]): AddonTrack[] {
  const combined = new Map<string, AddonTrack>();
  for (const t of primary) if (!combined.has(t.id)) combined.set(t.id, t);
  for (const t of secondary) if (!combined.has(t.id)) combined.set(t.id, t);
  const all = [...combined.values()];
  const native = all.filter((t) => !t.id.includes(':'));
  const external = all.filter((t) => t.id.includes(':'));
  return [...native, ...external];
}

export function parseInstancesDocument(root: unknown): string[] {
  if (!root || typeof root !== 'object') return [];
  const obj = root as Record<string, unknown>;
  const urls = new Set<string>();
  const collect = (arr: unknown) => {
    if (!Array.isArray(arr)) return;
    for (const entry of arr) {
      const candidate =
        typeof entry === 'string'
          ? entry
          : entry && typeof entry === 'object'
            ? (entry as Record<string, unknown>).url
            : null;
      if (typeof candidate !== 'string') continue;
      const norm = normalizeBase(candidate);
      if (/^https?:\/\//i.test(norm)) urls.add(norm);
    }
  };
  collect(obj.apis);
  collect(obj.streaming);
  collect(obj.api);
  return [...urls];
}

function looksLikeHifiSearch(root: unknown): boolean {
  if (!root || typeof root !== 'object') return false;
  const obj = root as Record<string, unknown>;
  const data = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : null;
  const tracks = data?.tracks && typeof data.tracks === 'object' ? (data.tracks as Record<string, unknown>) : null;
  return Array.isArray(data?.items) || Array.isArray(tracks?.items) || Array.isArray(obj.items);
}

function parseHifiSearch(root: unknown): AddonTrack[] {
  if (!root || typeof root !== 'object') return [];
  const obj = root as Record<string, unknown>;
  const data = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : null;
  const tracks = data?.tracks && typeof data.tracks === 'object' ? (data.tracks as Record<string, unknown>) : null;
  const items =
    (Array.isArray(data?.items) && data.items) ||
    (Array.isArray(tracks?.items) && tracks.items) ||
    (Array.isArray(obj.items) && obj.items) ||
    [];

  const out: AddonTrack[] = [];
  for (const el of items) {
    if (!el || typeof el !== 'object') continue;
    const item = el as Record<string, unknown>;
    if (item.allowStreaming === false || item.streamReady === false) continue;
    const id = item.id != null ? String(item.id).trim() : '';
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    if (!id || !title) continue;

    const artistsList = Array.isArray(item.artists)
      ? item.artists
          .map((a) => (a && typeof a === 'object' ? String((a as Record<string, unknown>).name ?? '').trim() : ''))
          .filter(Boolean)
      : [];
    const singleArtist =
      item.artist && typeof item.artist === 'object' ? String((item.artist as Record<string, unknown>).name ?? '').trim() : '';
    const artist = artistsList.length ? artistsList.join(', ') : singleArtist;

    const albumObj = item.album && typeof item.album === 'object' ? (item.album as Record<string, unknown>) : null;
    const album = typeof albumObj?.title === 'string' ? albumObj.title.trim() : '';
    const artwork = formatCoverUrl(albumObj?.cover ?? item.cover);
    const rawDuration = typeof item.duration === 'number' ? item.duration : Number(item.duration);
    const durationSec = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration) : null;

    const mediaTags =
      item.mediaMetadata && typeof item.mediaMetadata === 'object' && Array.isArray((item.mediaMetadata as Record<string, unknown>).tags)
        ? ((item.mediaMetadata as Record<string, unknown>).tags as unknown[]).filter((t): t is string => typeof t === 'string')
        : [];
    const audioQuality = (typeof item.audioQuality === 'string' && item.audioQuality.trim()) || mediaTags[0] || '';
    const audioModes = [
      ...(Array.isArray(item.audioModes) ? item.audioModes.filter((m): m is string => typeof m === 'string') : []),
      ...(typeof item.audioMode === 'string' && item.audioMode.trim() ? [item.audioMode.trim()] : []),
    ];

    out.push({
      id,
      title,
      artist,
      album,
      durationSec,
      artwork,
      audioQuality,
      format: audioQuality,
      isHiRes: HI_RES_HINT.test(audioQuality),
      isDolbyAtmos: ATMOS_HINT.test(`${audioQuality} ${audioModes.join(' ')}`),
      streamURL: null,
    });
  }
  return out;
}

export interface FlacStreamInfo {
  sampleRateHz: number;
  channels: number;
  bitDepth: number;
  totalSamples: number;
  kbps: number | null;
}

/** Parses sample rate, channel count, bit depth, and optional average bitrate from a FLAC `fLaC` + `STREAMINFO` header. */
export function parseFlacStreamInfo(head: Uint8Array, totalBytes: number | null = null): FlacStreamInfo | null {
  if (head.length < 42) return null;
  if (head[0] !== 0x66 || head[1] !== 0x4c || head[2] !== 0x61 || head[3] !== 0x43) return null;
  if ((head[4]! & 0x7f) !== 0) return null; // First metadata block must be STREAMINFO (type 0).

  const sampleRateHz = ((head[18]! << 12) | (head[19]! << 4) | (head[20]! >> 4)) >>> 0;
  const channels = ((head[20]! >> 1) & 0x07) + 1;
  const bitDepth = (((head[20]! & 0x01) << 4) | (head[21]! >> 4)) + 1;
  const highSamples = head[21]! & 0x0f;
  const lowSamples = (((head[22]! << 24) >>> 0) + (head[23]! << 16) + (head[24]! << 8) + head[25]!) >>> 0;
  const totalSamples = highSamples * 4_294_967_296 + lowSamples;

  if (sampleRateHz <= 0 || bitDepth <= 0 || channels <= 0) return null;
  const durationSec = totalSamples > 0 ? totalSamples / sampleRateHz : 0;
  const kbps =
    totalBytes != null && totalBytes > 0 && durationSec > 0
      ? Math.round((totalBytes * 8) / durationSec / 1000)
      : null;

  return { sampleRateHz, channels, bitDepth, totalSamples, kbps };
}

function parseTotalBytesFromHeaders(status: number, headers: Record<string, string>): number | null {
  const cr = header(headers, 'content-range');
  if (cr) {
    const m = /\/(\d+)\s*$/.exec(cr);
    if (m?.[1]) {
      const total = Number(m[1]);
      if (Number.isFinite(total) && total > 0) return total;
    }
  }
  if (status === 200) {
    const cl = header(headers, 'content-length');
    if (cl) {
      const total = Number(cl);
      if (Number.isFinite(total) && total > 0) return total;
    }
  }
  return null;
}

function buildDirectAddonStream(
  url: string,
  contentType: string,
  xLossless: string | null,
  xBitrate: string | null,
  head: Uint8Array,
  requestedQ: string,
  totalBytes: number | null = null,
): AddonStream {
  const flacInfo = parseFlacStreamInfo(head, totalBytes);
  const lossless =
    xLossless?.toLowerCase() === 'true'
      ? true
      : xLossless?.toLowerCase() === 'false'
        ? false
        : flacInfo != null || contentType.includes('flac')
          ? true
          : requestedQ === 'lossless';

  const headerBitrate = xBitrate && Number.isFinite(Number(xBitrate)) && Number(xBitrate) > 0 ? Math.round(Number(xBitrate)) : null;
  let codec: string | null = null;
  if (flacInfo || contentType.includes('flac')) codec = 'flac';
  else if (contentType.includes('mpeg') || (head.length >= 3 && head[0] === 0x49 && head[1] === 0x44)) codec = 'mp3';
  else if (contentType.includes('mp4') || contentType.includes('aac')) codec = 'aac';
  else if (contentType.includes('ogg')) codec = 'opus';
  else if (lossless) codec = 'flac';

  const mimeType = contentType.split(';')[0]?.trim().startsWith('audio/')
    ? contentType.split(';')[0]!.trim()
    : lossless
      ? 'audio/flac'
      : null;

  const isHiRes = flacInfo ? flacInfo.bitDepth > 16 || flacInfo.sampleRateHz > 48_000 : false;
  const qualityLabel = !lossless ? QUALITY_HIGH : isHiRes ? QUALITY_HI_RES : QUALITY_LOSSLESS;

  return {
    url,
    format: qualityLabel,
    qualityText: qualityLabel,
    statedCodec: codec,
    statedContainer: codec,
    mimeType,
    transport: null,
    isEncrypted: false,
    sampleRateHz: flacInfo?.sampleRateHz ?? null,
    bits: flacInfo?.bitDepth ?? null,
    kbps: flacInfo?.kbps ?? headerBitrate,
    channels: flacInfo?.channels ?? null,
    isDolbyAtmos: false,
    error: null,
  };
}

function parseV2PlayJson(base: string, root: Record<string, unknown>, requestedQ: string): AddonStream {
  const rawPath = typeof root.url === 'string' ? root.url.trim() : '';
  if (!rawPath) throw new AddonUnavailable('Monochrome returned no stream URL');
  const resolvedUrl = new URL(rawPath, base).toString();
  const rawFormat = typeof root.format === 'string' ? root.format.trim().toLowerCase() : null;
  const lossless = typeof root.lossless === 'boolean' ? root.lossless : requestedQ === 'lossless';
  const bitrate = typeof root.bitrate === 'number' && root.bitrate > 0 ? Math.round(root.bitrate) : null;
  const codec =
    rawFormat === 'flac'
      ? 'flac'
      : rawFormat === 'mp3'
        ? 'mp3'
        : rawFormat === 'm4a'
          ? 'aac'
          : rawFormat === 'ogg'
            ? 'opus'
            : lossless
              ? 'flac'
              : null;
  const mimeType =
    rawFormat === 'flac'
      ? 'audio/flac'
      : rawFormat === 'mp3'
        ? 'audio/mpeg'
        : rawFormat === 'm4a'
          ? 'audio/mp4'
          : rawFormat === 'ogg'
            ? 'audio/ogg'
            : lossless
              ? 'audio/flac'
              : null;

  return {
    url: resolvedUrl,
    format: lossless ? QUALITY_LOSSLESS : QUALITY_HIGH,
    qualityText: lossless ? QUALITY_LOSSLESS : QUALITY_HIGH,
    statedCodec: codec,
    statedContainer: rawFormat ?? codec,
    mimeType,
    transport: null,
    isEncrypted: false,
    sampleRateHz: null,
    bits: null,
    kbps: lossless ? null : bitrate,
    isDolbyAtmos: false,
    error: null,
  };
}

function normalizeCodec(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const c = raw.trim().toLowerCase();
  if (!c) return null;
  if (c.startsWith('flac')) return 'flac';
  if (c.startsWith('alac')) return 'alac';
  if (c.startsWith('mp4a') || c === 'aac') return 'aac';
  if (c === 'mp3' || c === 'mpeg') return 'mp3';
  if (c === 'opus' || c === 'ogg') return 'opus';
  return c;
}

export function parseHifiStream(root: unknown): AddonStream {
  if (!root || typeof root !== 'object') throw new AddonUnavailable('Unreadable hifi-api stream response');
  const obj = root as Record<string, unknown>;
  const data = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : obj;
  const audioQuality = typeof data.audioQuality === 'string' ? data.audioQuality.trim() : '';
  const audioMode = typeof data.audioMode === 'string' ? data.audioMode.trim() : null;
  const bitDepth = typeof data.bitDepth === 'number' && data.bitDepth > 0 ? Math.round(data.bitDepth) : null;
  const rawRate = typeof data.sampleRate === 'number' && data.sampleRate > 0 ? Math.round(data.sampleRate) : null;
  const sampleRateHz = rawRate ? (rawRate < 1000 ? rawRate * 1000 : rawRate) : null;
  const directUrl = String(data.OriginalTrackUrl ?? data.originalTrackUrl ?? data.url ?? '').trim();
  const manifestMime = typeof data.manifestMimeType === 'string' ? data.manifestMimeType.trim().toLowerCase() : null;
  const encodedManifest = typeof data.manifest === 'string' ? data.manifest.trim() : '';

  if (!encodedManifest) {
    if (!directUrl) throw new AddonUnavailable(String(data.detail ?? obj.detail ?? data.error ?? obj.error ?? 'No stream manifest'));
    return {
      url: directUrl,
      format: audioQuality,
      qualityText: audioQuality,
      statedCodec: audioQuality.includes('LOSSLESS') ? 'flac' : null,
      statedContainer: null,
      mimeType: null,
      transport: null,
      isEncrypted: false,
      sampleRateHz,
      bits: bitDepth,
      kbps: null,
      isDolbyAtmos: ATMOS_HINT.test(`${audioQuality} ${audioMode ?? ''}`),
      error: null,
    };
  }

  const decoded = decodeBase64Text(encodedManifest);
  if (manifestMime === 'application/dash+xml' || decoded.trimStart().startsWith('<')) {
    const isEncrypted = /<ContentProtection/i.test(decoded);
    const flacMpd = /codecs=["']?[^"']*flac/i.test(decoded);
    const aacMpd = /codecs=["']?[^"']*mp4a/i.test(decoded);
    const codec = flacMpd ? 'flac' : aacMpd ? 'aac' : audioQuality.includes('LOSSLESS') ? 'flac' : null;
    return {
      url: `data:application/dash+xml;base64,${encodeBase64Text(decoded)}`,
      format: audioQuality,
      qualityText: audioQuality,
      statedCodec: codec,
      statedContainer: 'mpd',
      mimeType: 'application/dash+xml',
      transport: 'dash',
      isEncrypted,
      sampleRateHz,
      bits: bitDepth,
      kbps: null,
      isDolbyAtmos: ATMOS_HINT.test(`${audioQuality} ${audioMode ?? ''}`),
      error: null,
    };
  }

  if (manifestMime === 'application/vnd.tidal.bts' || decoded.trimStart().startsWith('{')) {
    const bts = JSON.parse(decoded) as {
      mimeType?: string;
      codecs?: string;
      encryptionType?: string;
      urls?: string[];
    };
    const enc = (bts.encryptionType ?? '').trim().toUpperCase();
    const isEncrypted = enc.length > 0 && enc !== 'NONE';
    const url = (bts.urls ?? []).find((u) => /^https?:\/\//i.test(u)) ?? '';
    if (!url) throw new AddonUnavailable('BTS manifest contained no playable URL');
    const codec = normalizeCodec(bts.codecs) ?? normalizeCodec(bts.mimeType?.split('/').pop()?.split(';')[0]) ?? null;
    return {
      url,
      format: audioQuality,
      qualityText: audioQuality,
      statedCodec: codec,
      statedContainer: codec,
      mimeType: bts.mimeType ?? null,
      transport: null,
      isEncrypted,
      sampleRateHz,
      bits: bitDepth,
      kbps: null,
      isDolbyAtmos: ATMOS_HINT.test(`${audioQuality} ${audioMode ?? ''}`),
      error: null,
    };
  }

  throw new AddonUnavailable(`Unsupported manifest type: ${manifestMime ?? 'unknown'}`);
}

/**
 * Monochrome source client supporting both `monochrome.st` v2 API (`apiv2` +
 * `apiv2n2` mirror failover, dual `/default` + `/catalog` search merge,
 * `/listen` -> `/play` audio/JSON stream negotiation) and classic `hifi-api` /
 * `instances.json` clusters.
 */
export class MonochromeClient implements AddonSourceClient {
  readonly baseUrl: string;
  readonly isStMode: boolean;
  private readonly isInstancesDoc: boolean;
  private readonly instancesCache = new SharedCalls<string[]>(INSTANCES_TTL_MS);
  private readonly searches = new SharedCalls<AddonTrack[]>(SEARCH_TTL_MS);
  private readonly streams = new SharedCalls<AddonStream>(STREAM_TTL_MS);
  private lastWorkingInstance: string | null = null;
  private quietUntilMs = 0;
  private cooldownUntilMs = 0;
  private consecutiveFailures = 0;

  constructor(
    rawBaseUrl: string,
    private readonly pickedQuality: string | null = null,
  ) {
    this.baseUrl = normalizeBase(rawBaseUrl);
    this.isStMode = isMonochromeStUrl(this.baseUrl);
    this.isInstancesDoc = !this.isStMode && isMonochromeInstancesUrl(rawBaseUrl);
  }

  private isCoolingDown(): boolean {
    return this.isStMode && this.cooldownUntilMs > Date.now();
  }

  private resetFailures(): void {
    this.consecutiveFailures = 0;
    this.cooldownUntilMs = 0;
  }

  private recordFailure(err: unknown): void {
    if (!this.isStMode) return;
    if (err instanceof AddonRejected || err instanceof AddonNotFound) return;
    if (++this.consecutiveFailures >= COOLDOWN_THRESHOLD) {
      this.cooldownUntilMs = Date.now() + COOLDOWN_MS;
    }
  }

  private activeStEndpoint(): string {
    return this.isStMode ? useMonochromeSession.getState().state.apiEndpoint || DEFAULT_MONOCHROME_API : this.baseUrl;
  }

  async manifest(): Promise<AddonManifest> {
    const qualities: AddonQualityOption[] = this.isStMode
      ? [
          { value: QUALITY_LOSSLESS, label: 'Lossless FLAC' },
          { value: QUALITY_HIGH, label: 'High' },
          { value: QUALITY_LOW, label: 'Low' },
        ]
      : [
          { value: QUALITY_HI_RES, label: 'Hi-Res Lossless' },
          { value: QUALITY_LOSSLESS, label: 'Lossless FLAC' },
          { value: QUALITY_HIGH, label: 'High (320k AAC)' },
          { value: QUALITY_LOW, label: 'Low (96k AAC)' },
        ];
    return {
      id: 'monochrome',
      name: this.isStMode ? 'Monochrome' : 'Monochrome (hifi-api)',
      version: this.isStMode ? 'v2' : 'hifi-api',
      resources: ['search', 'stream'],
      settings: [{ key: 'quality', options: qualities, defaultValue: qualities[0]!.value }],
      downloadsAllowed: true,
      requiresBitChordAuth: false,
    };
  }

  async checkAuth(): Promise<void> {
    // Monochrome uses Turnstile session tokens on monochrome.st (checked in checkHealth / MonochromeSession).
  }

  async probeSearch(): Promise<number> {
    this.resetFailures();
    if (this.isStMode) {
      const payload = await this.withStFailover(async (base) => {
        const res = await this.fetchRawWithRetry(tracksUrl(base, ['default', 'search', 'tracks'], { q: PROBE_QUERY, limit: '1' }));
        if (res.status === 401) return { tracks: [] };
        if (res.status >= 400) throw new AddonUnavailable(`HTTP ${res.status}`);
        return JSON.parse(res.body) as unknown;
      });
      return parseV2SearchTracks(payload).length;
    }
    const instances = await this.resolveInstances();
    const { result } = await this.callAcrossInstances(instances, async (instance) => {
      const json = await this.fetchJson(hifiUrl(instance, 'search', { s: PROBE_QUERY }));
      if (!looksLikeHifiSearch(json)) throw new AddonRejected('That server did not answer with hifi-api search JSON');
      return parseHifiSearch(json).length;
    });
    return result;
  }

  async search(query: string): Promise<AddonTrack[]> {
    const q = query.trim();
    if (!q) return [];
    if (this.isCoolingDown()) throw new AddonUnavailable('Monochrome is cooling down after a failure');
    return this.searches.get(keyOf(q), async () => {
      trackLog.d(`monochrome search (${redact(this.activeStEndpoint())}) q="${q}"`);
      if (this.isStMode) {
        try {
          const tracks = await this.withStFailover((base) => this.searchV2(base, q));
          this.resetFailures();
          return tracks;
        } catch (err) {
          this.recordFailure(err);
          throw err;
        }
      }
      const instances = await this.resolveInstances();
      const { result } = await this.callAcrossInstances(instances, async (instance) =>
        parseHifiSearch(await this.fetchJson(hifiUrl(instance, 'search', { s: q }))),
      );
      return result;
    });
  }

  async stream(trackId: string): Promise<AddonStream> {
    const cleanId = trackId.trim();
    if (!cleanId) throw new AddonRejected('Missing track id');
    if (this.isCoolingDown()) throw new AddonUnavailable('Monochrome is cooling down after a failure');
    const quality = this.pickedQuality || (this.isStMode ? QUALITY_LOSSLESS : QUALITY_HI_RES);
    const sessionTag = this.isStMode ? String(useMonochromeSession.getState().state.expiresAt ?? '') : '';
    return this.streams.get(keyOf(cleanId, quality, sessionTag), async () => {
      if (this.isStMode) {
        try {
          const stream = await this.withStFailover((base) => this.streamV2(base, cleanId, quality));
          this.resetFailures();
          return stream;
        } catch (err) {
          this.recordFailure(err);
          throw err;
        }
      }
      const instances = await this.resolveInstances();
      const { result } = await this.callAcrossInstances(instances, async (instance) =>
        parseHifiStream(await this.fetchJson(hifiUrl(instance, 'track', { id: cleanId, quality }))),
      );
      return result;
    });
  }

  clearCompletedTrackCalls(): void {
    this.searches.clearCompleted();
    this.streams.clearCompleted();
  }

  clear(): void {
    this.instancesCache.clear();
    this.searches.clear();
    this.streams.clear();
    this.lastWorkingInstance = null;
    this.quietUntilMs = 0;
    this.resetFailures();
  }

  private async searchV2(base: string, q: string): Promise<AddonTrack[]> {
    const params = { q, limit: String(SEARCH_LIMIT) };
    const fetchBranch = async (segment: 'default' | 'catalog'): Promise<AddonTrack[]> => {
      const json = await this.fetchJson(tracksUrl(base, [segment, 'search', 'tracks'], params));
      return parseV2SearchTracks(json);
    };

    const defaultP = fetchBranch('default').then(
      (tracks) => ({ ok: true as const, tracks }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const catalogP = fetchBranch('catalog').then(
      (tracks) => ({ ok: true as const, tracks }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    const first = await Promise.race([
      defaultP.then((r) => ({ which: 'default' as const, r })),
      catalogP.then((r) => ({ which: 'catalog' as const, r })),
    ]);

    const otherP = first.which === 'default' ? catalogP : defaultP;
    const other =
      first.r.ok && first.r.tracks.length > 0
        ? await Promise.race([
            otherP,
            new Promise<{ ok: false; error: Error }>((resolve) =>
              setTimeout(() => resolve({ ok: false, error: new Error('grace timeout') }), SEARCH_MERGE_GRACE_MS),
            ),
          ])
        : await otherP;

    const defaultRes = first.which === 'default' ? first.r : other;
    const catalogRes = first.which === 'catalog' ? first.r : other;

    if (!defaultRes.ok && !catalogRes.ok) throw defaultRes.error;
    return mergeMonochromeSearchTracks(defaultRes.ok ? defaultRes.tracks : [], catalogRes.ok ? catalogRes.tracks : []);
  }

  private async streamV2(base: string, trackId: string, requestedQuality: string): Promise<AddonStream> {
    const q =
      requestedQuality === QUALITY_LOW
        ? 'low'
        : requestedQuality === QUALITY_HIGH
          ? 'high'
          : 'lossless';

    const playUrl = tracksUrl(base, ['play', trackId], { q });

    let firstError: unknown;
    let failedSource: string | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const params: Record<string, string> = { q };
      if (attempt > 0) params.n = String(attempt);
      if (failedSource) params.failed = failedSource;
      const listenUrl = tracksUrl(base, ['listen', trackId], params);
      try {
        return await this.probeV2AudioOrJson(listenUrl, base, q);
      } catch (err) {
        if (err instanceof AddonRejected) throw err;
        firstError ??= err;
        if (err instanceof AddonNotFound) break;
        if (err instanceof ListenUnavailable && err.source) failedSource = err.source;
      }
    }

    try {
      return await this.probeV2AudioOrJson(playUrl, base, q);
    } catch (secondError) {
      if (secondError instanceof AddonRejected) throw secondError;
      throw firstError ?? secondError;
    }
  }

  private async probeV2AudioOrJson(url: string, base: string, q: string): Promise<AddonStream> {
    const res = await this.fetchRawWithRetry(url, {
      headers: {
        Range: `bytes=0-${PROBE_BYTES - 1}`,
        Accept: 'audio/*, application/json;q=0.8',
      },
      responseEncoding: 'base64',
    });

    const sourceHeader = header(res.headers, 'x-source')?.trim() || null;
    if (res.status === 401) {
      throw new AddonRejected('Monochrome verification required — verify Monochrome in Addons');
    }
    if (res.status === 404) throw new AddonNotFound();
    if (res.status === 403 || res.status === 429 || res.status >= 500) {
      throw new ListenUnavailable(`HTTP ${res.status}`, sourceHeader);
    }
    if (res.status < 200 || res.status >= 300) throw new AddonRejected(`HTTP ${res.status}`);

    const ct = header(res.headers, 'content-type') ?? '';
    const head = res.body ? decodeBase64Bytes(res.body) : new Uint8Array(0);
    const resolvedUrl = /^https?:\/\//i.test(res.url) ? res.url : url;

    if (isAudioContentType(ct) || isAudioMagic(head)) {
      return buildDirectAddonStream(
        resolvedUrl,
        ct.toLowerCase(),
        header(res.headers, 'x-lossless'),
        header(res.headers, 'x-bitrate'),
        head,
        q,
        parseTotalBytesFromHeaders(res.status, res.headers),
      );
    }

    const text = new TextDecoder('utf-8').decode(head).trim();
    if (!text.startsWith('{')) {
      throw new ListenUnavailable('Monochrome did not answer with audio or JSON', sourceHeader);
    }
    return parseV2PlayJson(base, JSON.parse(text) as Record<string, unknown>, q);
  }

  private async withStFailover<T>(fn: (base: string) => Promise<T>): Promise<T> {
    const currentBase = this.activeStEndpoint();
    try {
      return await fn(currentBase);
    } catch (firstError) {
      if (firstError instanceof AddonRejected || firstError instanceof AddonNotFound) throw firstError;
      const mirrors = useMonochromeSession.getState().state.endpoints;
      for (const fallback of mirrors) {
        if (fallback === currentBase) continue;
        try {
          return await fn(fallback);
        } catch (mirrorErr) {
          if (mirrorErr instanceof AddonRejected || mirrorErr instanceof AddonNotFound) throw mirrorErr;
        }
      }
      const refreshed = await useMonochromeSession.getState().refreshEndpoints();
      if (refreshed && refreshed.apiEndpoint !== currentBase) {
        return fn(refreshed.apiEndpoint);
      }
      throw firstError;
    }
  }

  private async resolveInstances(): Promise<string[]> {
    if (!this.isInstancesDoc) return [this.baseUrl];
    return this.instancesCache.get(this.baseUrl, async () => {
      const payload = await this.fetchJson(this.baseUrl);
      const parsed = parseInstancesDocument(payload);
      if (!parsed.length) throw new AddonRejected('No usable hifi-api instances found in instances.json');
      return parsed;
    });
  }

  private async callAcrossInstances<T>(
    instances: string[],
    fn: (instance: string) => Promise<T>,
  ): Promise<{ result: T; instance: string }> {
    const ordered = this.lastWorkingInstance && instances.includes(this.lastWorkingInstance)
      ? [this.lastWorkingInstance, ...instances.filter((i) => i !== this.lastWorkingInstance)]
      : instances;
    let lastError: unknown;
    for (const instance of ordered) {
      try {
        const result = await fn(instance);
        this.lastWorkingInstance = instance;
        return { result, instance };
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new AddonUnavailable('No Monochrome instance answered');
  }

  private async fetchRaw(
    url: string,
    opts: { headers?: Record<string, string>; responseEncoding?: 'text' | 'base64' } = {},
  ): Promise<RawResponse> {
    const bridge = getBridge();
    if (!bridge) throw new AddonUnavailable('Addons need the BitChord desktop app');
    try {
      return await bridge.call(
        'addon.fetch',
        {
          url,
          ...(opts.headers ? { headers: opts.headers } : {}),
          ...(opts.responseEncoding ? { responseEncoding: opts.responseEncoding } : {}),
        },
        { timeoutMs: CALL_TIMEOUT_MS },
      );
    } catch (error) {
      if (error instanceof BridgeCallError) {
        if (error.code === 'unauthenticated' || error.code === 'forbidden') throw new AddonRejected(error.message);
        throw new AddonUnavailable(error.message);
      }
      throw error;
    }
  }

  private async fetchRawWithRetry(
    url: string,
    opts: { headers?: Record<string, string>; responseEncoding?: 'text' | 'base64' } = {},
  ): Promise<RawResponse> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
      const waitMs = this.quietUntilMs - Date.now();
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      try {
        const res = await this.fetchRaw(url, opts);
        if (res.status === 429 && attempt < MAX_TRANSIENT_RETRIES) {
          const retryAfter = Number(header(res.headers, 'retry-after'));
          const delayMs =
            Number.isFinite(retryAfter) && retryAfter > 0
              ? Math.min(Math.round(retryAfter * 1000), RETRY_CAP_MS)
              : Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS);
          this.quietUntilMs = Math.max(this.quietUntilMs, Date.now() + delayMs);
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        return res;
      } catch (err) {
        if (err instanceof AddonRejected || err instanceof AddonNotFound || attempt >= MAX_TRANSIENT_RETRIES) {
          throw err;
        }
        lastError = err;
        await new Promise((r) => setTimeout(r, Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS)));
      }
    }
    throw lastError instanceof Error ? lastError : new AddonUnavailable('Monochrome request failed');
  }

  private async fetchJson(url: string): Promise<unknown> {
    const res = await this.fetchRawWithRetry(url);
    if (res.status === 401) {
      throw new AddonRejected('Monochrome verification required — verify Monochrome in Addons');
    }
    if (res.status === 404) throw new AddonNotFound();
    if (res.status === 403 || res.status >= 500 || res.status === 429) throw new AddonUnavailable(`HTTP ${res.status}`);
    if (res.status < 200 || res.status >= 300) throw new AddonRejected(`HTTP ${res.status}`);
    if (!res.body.trim()) throw new AddonUnavailable('Empty response');
    try {
      return JSON.parse(res.body) as unknown;
    } catch {
      throw new AddonUnavailable('Expected JSON from Monochrome');
    }
  }
}
