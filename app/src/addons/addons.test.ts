import { describe, expect, it, vi } from 'vitest';
import manifestFixture from '../../../fixtures/addon/manifest.json';
import searchFixture from '../../../fixtures/addon/search-let-down.json';
import streamFixture from '../../../fixtures/addon/stream-let-down.json';
import { extensionQueryKey } from '@/extension/useExtension';
import { queryClient } from '@/lib/queryClient';
import { ranked, sharesArtist, withinSeconds } from '@/data/match/trackMatcher';
import { endpoint, manifestUrl, normalizeBase, redact } from './client';
import { formatOf, isBetter, isLossless, qualityTier, summary, unplayable } from './format';
import { mimeTypeFor } from './media';
import { asFlag, parseManifest, parseSearch, parseStream, qualityOptions } from './models';
import {
  MonochromeClient,
  mergeMonochromeSearchTracks,
  parseFlacStreamInfo,
  parseHifiStream,
  parseInstancesDocument,
} from './monochrome';
import {
  isMonochromeInstancesUrl,
  isMonochromeStUrl,
  migrateLegacyMonochromeUrl,
} from './monochromeSession';
import { parseTrackKey, trackKey } from './resolve';

const TOKEN = 'eyJ2Ijo3.abc-DEF_123';

describe('addon URLs', () => {
  it('drops a pasted manifest.json and keeps the query, which configures the addon', () => {
    const base = normalizeBase(`https://addon.example/${TOKEN}/quality/manifest.json?sources=tidal`);
    expect(base).toBe(`https://addon.example/${TOKEN}/quality?sources=tidal`);
    expect(manifestUrl(base)).toBe(`https://addon.example/${TOKEN}/quality/manifest.json?sources=tidal`);
  });

  it('accepts the root, with or without a trailing slash', () => {
    expect(normalizeBase('https://addon.example/abc/')).toBe('https://addon.example/abc');
    expect(normalizeBase(' https://addon.example ')).toBe('https://addon.example');
    expect(normalizeBase('https://addon.example/x/addon.json')).toBe('https://addon.example/x');
  });

  it('puts an id in one path segment, so a / or ? in it cannot change the endpoint', () => {
    const url = endpoint('https://addon.example/t?sources=tidal', ['stream', 'tidal:1/../x?y'], { quality: 'LOSSLESS' });
    expect(url).toBe('https://addon.example/t/stream/tidal%3A1%2F..%2Fx%3Fy?sources=tidal&quality=LOSSLESS');
  });

  it('hides path and query (they hold the token) in logs', () => {
    expect(redact(`https://addon.example/${TOKEN}/quality?sources=tidal`)).toBe('https://addon.example/***');
  });
});

describe('addon answers (captured from a live addon)', () => {
  it('reads the manifest: settings defaults and no auth flag', () => {
    const manifest = parseManifest(manifestFixture);
    expect(manifest.id).toBe('com.unified.music.quality');
    expect(manifest.resources).toContain('search');
    expect(manifest.requiresBitChordAuth).toBe(false);
    expect(manifest.settings.find((s) => s.key === 'atmos_codec')?.defaultValue).toBe('off');
    // Its only select is Atmos, not quality: nothing to pick.
    expect(qualityOptions(manifest)).toEqual([]);
  });

  it('reads search rows', () => {
    const rows = parseSearch(searchFixture);
    expect(rows[0]).toMatchObject({ id: 'tidal:58990515', title: 'Let Down', artist: 'Radiohead', durationSec: 299, isDolbyAtmos: false });
    expect(qualityTier(`${rows[0]!.audioQuality} ${rows[0]!.format}`)).toBe('LOSSLESS');
  });

  it('matches the recording among the rows: same title, artist and runtime', () => {
    const target = { title: 'Let Down', artist: 'Radiohead', durationSec: 299, album: 'OK Computer' };
    const rows = parseSearch(searchFixture).map((r) => ({ title: r.title, artist: r.artist, durationSec: r.durationSec, album: r.album, id: r.id }));
    const matches = ranked(rows, target).filter((m) => sharesArtist(target.artist, m.artist) && withinSeconds(m, target, 5));
    expect(matches.map((m) => m.id)).toEqual(['tidal:58990515']);
  });

  it('reads a Tidal DASH stream as 16-bit FLAC in a manifest', () => {
    const stream = parseStream(streamFixture);
    expect(stream.transport).toBe('dash');
    expect(stream.isEncrypted).toBe(false);
    const format = formatOf(stream, stream.url);
    expect(format).toMatchObject({ codec: 'flac', bitDepth: 16 });
    expect(isLossless(format)).toBe(true);
    expect(unplayable(format)).toBeNull();
    expect(mimeTypeFor(stream.transport, format.codec)).toBe('application/dash+xml');
    expect(summary(format)).toBe('FLAC · 16-bit');
  });
});

describe('formats', () => {
  it('reads quality from labels when the fields are missing', () => {
    const stream = parseStream({ url: 'https://cdn.example/a.flac', quality: 'Hi-Res FLAC 24-bit 96kHz' });
    expect(formatOf(stream, stream.url)).toMatchObject({ codec: 'flac', bitDepth: 24, sampleRateHz: 96000 });
  });

  it('treats a bitrate over 3000 as bits per second', () => {
    expect(parseStream({ url: 'x', bitrate: 320000 }).kbps).toBe(320);
    expect(parseStream({ url: 'x', bitrate: 1411 }).kbps).toBe(1411);
  });

  it('ranks lossless over lossy, then depth and rate', () => {
    const flac16 = { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 };
    const flac24 = { codec: 'flac', kbps: null, sampleRateHz: 96000, bitDepth: 24 };
    const mp3 = { codec: 'mp3', kbps: 320, sampleRateHz: 44100, bitDepth: null };
    expect(isBetter(flac16, mp3)).toBe(true);
    expect(isBetter(mp3, flac16)).toBe(false);
    expect(isBetter(flac24, flac16)).toBe(true);
  });

  it('refuses what Chromium can’t decode', () => {
    expect(unplayable({ codec: 'eac3-joc', kbps: null, sampleRateHz: null, bitDepth: null })).not.toBeNull();
    expect(unplayable({ codec: 'alac', kbps: null, sampleRateHz: null, bitDepth: null })).not.toBeNull();
  });

  it('refuses an encrypted rendition, however the addon spells it', () => {
    expect(parseStream({ url: 'x', encrypted: 'widevine' }).isEncrypted).toBe(true);
    expect(parseStream({ url: 'x', encrypted: 'none' }).isEncrypted).toBe(false);
    expect(parseStream({ url: 'x', encrypted: false }).isEncrypted).toBe(false);
  });
});

describe('manifest switches and keys', () => {
  it('reads flags however they are written, and nothing else', () => {
    expect([asFlag(1), asFlag('true'), asFlag('1'), asFlag(true)]).toEqual([true, true, true, true]);
    expect([asFlag(0), asFlag('false'), asFlag('off')]).toEqual([false, false, false]);
    expect([asFlag(null), asFlag('maybe'), asFlag({})]).toEqual([null, null, null]);
    expect(parseManifest({ id: 'a', bitchordAuth: '1' }).requiresBitChordAuth).toBe(true);
  });

  it('round-trips an addon row key, ids with separators included', () => {
    const key = trackKey('cfg-1', 'tidal:58990515::x');
    expect(parseTrackKey(key)).toEqual({ configId: 'cfg-1', trackId: 'tidal:58990515::x' });
    expect(parseTrackKey('dQw4w9WgXcQ')).toBeNull();
  });
});

describe('Monochrome URL helpers and parsers', () => {
  it('recognizes monochrome.st, legacy search-api, and instances.json URLs', () => {
    expect(isMonochromeStUrl('https://monochrome.st')).toBe(true);
    expect(isMonochromeStUrl('https://apiv2.monochrome.st/')).toBe(true);
    expect(isMonochromeInstancesUrl('https://raw.githubusercontent.com/monochrome-music/monochrome/main/public/instances.json')).toBe(true);
    expect(migrateLegacyMonochromeUrl('https://search-api.monochrome.st')).toBe('https://apiv2.monochrome.st');
    expect(migrateLegacyMonochromeUrl('https://apiv2n2.monochrome.st')).toBe('https://apiv2n2.monochrome.st');
  });

  it('merges /default and /catalog tracks with native numeric IDs ordered first', () => {
    const merged = mergeMonochromeSearchTracks(
      [
        {
          id: 'src:ext:1',
          title: 'Song A',
          artist: 'Artist A',
          album: 'Album',
          durationSec: 200,
          artwork: null,
          audioQuality: 'LOSSLESS',
          format: 'FLAC',
          isHiRes: false,
          isDolbyAtmos: false,
          streamURL: null,
        },
      ],
      [
        {
          id: '123456',
          title: 'Song A',
          artist: 'Artist A',
          album: 'Album',
          durationSec: 200,
          artwork: null,
          audioQuality: 'LOSSLESS',
          format: 'FLAC',
          isHiRes: false,
          isDolbyAtmos: false,
          streamURL: null,
        },
        {
          id: 'src:ext:1',
          title: 'Song A',
          artist: 'Artist A',
          album: 'Album',
          durationSec: 200,
          artwork: null,
          audioQuality: 'LOSSLESS',
          format: 'FLAC',
          isHiRes: false,
          isDolbyAtmos: false,
          streamURL: null,
        },
      ],
    );
    expect(merged.map((t) => t.id)).toEqual(['123456', 'src:ext:1']);
  });

  it('parses instances.json variants and BTS/DASH hifi-api stream manifests', () => {
    expect(
      parseInstancesDocument({
        apis: [{ url: 'https://hifi1.example/' }],
        streaming: ['https://hifi2.example'],
      }),
    ).toEqual(['https://hifi1.example', 'https://hifi2.example']);

    const btsEncoded = btoa(
      JSON.stringify({
        mimeType: 'audio/flac',
        codecs: 'flac',
        encryptionType: 'NONE',
        urls: ['https://cdn.example/track.flac'],
      }),
    );
    const stream = parseHifiStream({
      data: {
        audioQuality: 'LOSSLESS',
        bitDepth: 16,
        sampleRate: 44100,
        manifestMimeType: 'application/vnd.tidal.bts',
        manifest: btsEncoded,
      },
    });
    expect(stream.url).toBe('https://cdn.example/track.flac');
    expect(stream.statedCodec).toBe('flac');
    expect(stream.bits).toBe(16);
  });

  it('extracts sample rate, bit depth, channels, and average bitrate from FLAC STREAMINFO header', () => {
    const buf = new Uint8Array(42);
    buf.set([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00, 0x00, 0x22], 0);
    // 96000 Hz (0x17700), 2 ch ((1 << 1) = 0x02), 24-bit ((23 & 0x10) >> 4 = 1 -> byte20 low bit 1, high nibble 0x70)
    buf[18] = 0x17;
    buf[19] = 0x70;
    buf[20] = 0x03; // low nibble 0 + ch=2 ((1<<1)=2) + bit24 msb (1)
    buf[21] = 0x70; // 23 & 0x0F = 7 in high nibble; 0 in low 4 bits of totalSamples
    // totalSamples = 200 * 96000 = 19,200,000 = 0x0124F800
    buf[22] = 0x01;
    buf[23] = 0x24;
    buf[24] = 0xf8;
    buf[25] = 0x00;

    const info = parseFlacStreamInfo(buf, 70_000_000);
    expect(info).not.toBeNull();
    expect(info!.sampleRateHz).toBe(96_000);
    expect(info!.channels).toBe(2);
    expect(info!.bitDepth).toBe(24);
    expect(info!.totalSamples).toBe(19_200_000);
    expect(info!.kbps).toBe(2800);
  });

  it('fails over from HTTP 403 on /listen to /play instead of treating 403 as permanent rejection', async () => {
    const calls: string[] = [];
    const callMock = vi.fn(async (_method: string, params: { url: string }) => {
      calls.push(params.url);
      if (params.url.includes('/listen/')) {
        return {
          status: 403,
          headers: {},
          body: '',
          bodyEncoding: 'base64',
          url: params.url,
        };
      }
      if (params.url.includes('/play/')) {
        const jsonB64 = btoa(JSON.stringify({ url: 'https://cdn.example/track.flac', format: 'flac', lossless: true }));
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: jsonB64,
          bodyEncoding: 'base64',
          url: params.url,
        };
      }
      throw new Error(`Unexpected URL ${params.url}`);
    });
    queryClient.setQueryData(extensionQueryKey, { bridge: { call: callMock } });
    try {
      const client = new MonochromeClient('https://monochrome.st', 'LOSSLESS');
      const stream = await client.stream('123456');
      expect(stream.url).toBe('https://cdn.example/track.flac');
      expect(stream.statedCodec).toBe('flac');
      expect(calls.some((u) => u.includes('/listen/123456'))).toBe(true);
      expect(calls.some((u) => u.includes('/listen/123456?q=lossless&n=1'))).toBe(true);
      expect(calls.some((u) => u.includes('/play/123456'))).toBe(true);
    } finally {
      queryClient.setQueryData(extensionQueryKey, null);
    }
  });

  it('retries /listen with n=1 and failed=X-Source when the first upstream fails', async () => {
    const calls: string[] = [];
    let attempt = 0;
    const callMock = vi.fn(async (_method: string, params: { url: string }) => {
      calls.push(params.url);
      if (params.url.includes('/listen/98765')) {
        attempt++;
        if (attempt === 1) {
          return {
            status: 503,
            headers: { 'x-source': 'provider-a' },
            body: '',
            bodyEncoding: 'base64',
            url: params.url,
          };
        }
        return {
          status: 206,
          headers: { 'content-type': 'audio/flac', 'x-lossless': 'true' },
          body: btoa('fLaCmockaudio'),
          bodyEncoding: 'base64',
          url: params.url,
        };
      }
      throw new Error(`Unexpected URL ${params.url}`);
    });
    queryClient.setQueryData(extensionQueryKey, { bridge: { call: callMock } });
    try {
      const client = new MonochromeClient('https://monochrome.st', 'LOSSLESS');
      const stream = await client.stream('98765');
      expect(stream.statedCodec).toBe('flac');
      expect(calls).toHaveLength(2);
      const secondUrl = new URL(calls[1]!);
      expect(secondUrl.searchParams.get('n')).toBe('1');
      expect(secondUrl.searchParams.get('failed')).toBe('provider-a');
    } finally {
      queryClient.setQueryData(extensionQueryKey, null);
    }
  });
});
