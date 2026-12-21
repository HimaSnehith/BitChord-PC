import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  classifyLastfm,
  classifyListenBrainz,
  classifyResonance,
  lastfmBody,
  lastfmSignature,
  lastfmStillWaiting,
  listenBrainzBody,
  nextAttemptAt,
  normalizeResonanceServer,
  primaryArtist,
  resonanceListenBody,
  resonanceUrl,
} from './scrobbleCore';

describe('Last.fm signing', () => {
  it('signs the sorted parameters, without format, with the secret last', () => {
    const sig = lastfmSignature({ method: 'auth.getSession', api_key: 'KEY', token: 'TOK', format: 'json' }, 'SECRET');
    const expected = createHash('md5').update('api_keyKEYmethodauth.getSessiontokenTOKSECRET').digest('hex');
    expect(sig).toBe(expected);
  });

  it('puts the session key in the signature and format after it', () => {
    const body = lastfmBody('track.scrobble', 'KEY', 'SECRET', { 'artist[0]': 'Björk' }, 'SK');
    expect(body.get('sk')).toBe('SK');
    expect(body.get('format')).toBe('json');
    const expected = createHash('md5').update('api_keyKEYartist[0]Björkmethodtrack.scrobbleskSKSECRET', 'utf8').digest('hex');
    expect(body.get('api_sig')).toBe(expected);
  });

  it('keeps asking while the token is unapproved or the network blips', () => {
    expect(lastfmStillWaiting(14)).toBe(true);
    expect(lastfmStillWaiting(null)).toBe(true);
    expect(lastfmStillWaiting(503)).toBe(true);
    expect(lastfmStillWaiting(4)).toBe(false);
  });
});

describe('primary artist', () => {
  it('takes the first credit and leaves single names whole', () => {
    expect(primaryArtist('A, B & C')).toBe('A');
    expect(primaryArtist('Simon & Garfunkel')).toBe('Simon');
    expect(primaryArtist('AC/DC')).toBe('AC/DC');
  });
});

describe('ListenBrainz', () => {
  it('sends duration only when known, and clamps an unsynced clock', () => {
    const single = JSON.parse(listenBrainzBody('single', { artist: 'A', track: 'T', album: null, durationSec: 0 }, { listenedAt: 5 }));
    expect(single.listen_type).toBe('single');
    expect(single.payload[0].listened_at).toBeGreaterThan(1_600_000_000);
    expect(single.payload[0].track_metadata.additional_info.duration_ms).toBeUndefined();
    const now = JSON.parse(listenBrainzBody('playing_now', { artist: 'A', track: 'T', album: 'R', durationSec: 200 }));
    expect(now.payload[0].listened_at).toBeUndefined();
    expect(now.payload[0].track_metadata.release_name).toBe('R');
    expect(now.payload[0].track_metadata.additional_info.duration_ms).toBe(200_000);
    expect(now.payload[0].track_metadata.additional_info.position_ms).toBe(0);
  });

  it('carries the play’s start_ms and end_ms, as the phone does', () => {
    const body = JSON.parse(
      listenBrainzBody('single', { artist: 'A', track: 'T', album: null, durationSec: 200.7 }, { listenedAt: 1_700_000_000, startMs: 1_700_000_000_123, endMs: 1_700_000_200_456 }),
    );
    expect(body.payload[0].listened_at).toBe(1_700_000_000);
    expect(body.payload[0].track_metadata.additional_info).toEqual({
      duration_ms: 200_000,
      start_ms: 1_700_000_000_123,
      end_ms: 1_700_000_200_456,
      submission_client: 'BitChord',
    });
  });
});

describe('Resonance', () => {
  it('normalises a typed server address', () => {
    expect(normalizeResonanceServer('music.example.com/')).toBe('https://music.example.com');
    expect(normalizeResonanceServer('http://10.0.0.2:8080')).toBe('http://10.0.0.2:8080');
    expect(normalizeResonanceServer('ftp://x')).toBe('');
    expect(normalizeResonanceServer('https://x.com/path')).toBe('');
    expect(normalizeResonanceServer('  ')).toBe('');
  });

  it('builds the listen URL and body', () => {
    expect(resonanceUrl('x.com', 'a b', 'listens')).toBe('https://x.com/api/v1/users/a%20b/listens');
    const body = JSON.parse(resonanceListenBody({ artist: 'A', track: 'T', album: null, durationSec: 61, startedAt: 1_700_000_000 }));
    expect(body).toEqual({ artist: 'A', track: 'T', duration_ms: 61_000, listened_at: '2023-11-14T22:13:20Z' });
  });
});

describe('retry decisions', () => {
  it('retries outages and rate limits, drops rejections', () => {
    expect(classifyLastfm(null, 'x').kind).toBe('transient');
    expect(classifyLastfm(29, 'x')).toMatchObject({ kind: 'transient', retryAfterMs: 15 * 60_000 });
    expect(classifyLastfm(9, 'bad session').kind).toBe('permanent');
    expect(classifyListenBrainz(200).kind).toBe('sent');
    expect(classifyListenBrainz(-1).kind).toBe('transient');
    expect(classifyListenBrainz(401).kind).toBe('permanent');
    expect(classifyResonance(404).kind).toBe('permanent');
    expect(classifyResonance(502).kind).toBe('transient');
  });

  it('backs off exponentially, up to six hours', () => {
    expect(nextAttemptAt(1, 0)).toBe(30_000);
    expect(nextAttemptAt(3, 0)).toBe(120_000);
    expect(nextAttemptAt(30, 0)).toBe(6 * 60 * 60_000);
    expect(nextAttemptAt(1, 0, 900_000)).toBe(900_000);
  });
});
