// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { ScrobbleSnapshot } from '@/desktop';
import { resonanceThresholdSec, scrobbleThresholdSec, servicesDue } from './scrobbling';

const rules = { minDurationSec: 30, delayPercent: 0.5, delaySeconds: 180 };

function snapshot(): ScrobbleSnapshot {
  return {
    lastfm: { available: true, username: 'u', connected: true, scrobble: true, nowPlaying: true, primaryArtistOnly: false, signingIn: false, error: null },
    listenbrainz: { connected: true, username: 'u', enabled: true, primaryArtistOnly: false },
    resonance: { connected: true, server: 'https://x', username: 'u', enabled: true, nowPlaying: true, primaryArtistOnly: false, thresholdPercent: 45 },
    rules,
    pending: 0,
  };
}

describe('when a play counts', () => {
  it('is half the song or three minutes, whichever comes first', () => {
    expect(scrobbleThresholdSec(200, rules)).toBe(100);
    expect(scrobbleThresholdSec(600, rules)).toBe(180);
    expect(scrobbleThresholdSec(30, rules)).toBeNull();
    expect(scrobbleThresholdSec(0, rules)).toBeNull();
  });

  it('gives Resonance its own share', () => {
    expect(resonanceThresholdSec(200, 45)).toBe(90);
    expect(resonanceThresholdSec(0, 45)).toBeNull();
  });

  it('counts each service once, and only the connected ones', () => {
    const s = snapshot();
    expect(servicesDue(95, 200, s, new Set())).toEqual(['resonance']);
    expect(servicesDue(100, 200, s, new Set(['resonance']))).toEqual(['lastfm']);
    s.lastfm.connected = false;
    expect(servicesDue(150, 200, s, new Set())).toEqual(['resonance']);
  });

  it('counts ListenBrainz only when the song ends, however much of it played (as the phone does)', () => {
    const s = snapshot();
    expect(servicesDue(199, 200, s, new Set(['lastfm', 'resonance']))).toEqual([]);
    expect(servicesDue(5, 20, s, new Set(), true)).toEqual(['listenbrainz', 'resonance']);
    expect(servicesDue(150, 200, s, new Set(['lastfm', 'resonance']), true)).toEqual(['listenbrainz']);
  });

  it('lets Resonance count a song played to its end', () => {
    expect(servicesDue(20, 200, snapshot(), new Set(['listenbrainz']), true)).toEqual(['resonance']);
  });
});
