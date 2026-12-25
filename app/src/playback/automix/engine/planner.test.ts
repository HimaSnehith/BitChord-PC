import { describe, expect, it } from 'vitest';
import type { BeatSide, TrackAnalysis, VocalWindow } from '../analysis/types';
import { planTransition, type PlanInput } from './planner';
import { pairHash, selectStrategy, type PairFacts } from './strategy';
import { laneValue, STYLES } from './styles';

function analysis(id: string, overrides: Partial<TrackAnalysis> = {}): TrackAnalysis {
  const bpm = overrides.bpm ?? 120;
  return {
    fileKey: id,
    path: `youtube:${id}`,
    tags: { title: id, artist: 'Artist' },
    durationSec: 240,
    bpm,
    beatIntervalSec: 60 / bpm,
    firstDownbeatSec: 0.5,
    gridConfidence: 0.9,
    camelot: { num: 8, letter: 'A' },
    keyName: 'A minor',
    keyConfidence: 0.9,
    energy: 0.6,
    energyCurve: Array.from({ length: 30 }, () => 0.5),
    introEndSec: 16,
    outroStartSec: 216,
    analysisVersion: 8,
    ...overrides,
  };
}

const beats = (confidence: number): BeatSide => ({ beats: [], downbeats: [], bpm: 120, confidence });
/** A vocal curve over [startSec, startSec + sec) at [level]. */
const sung = (startSec: number, sec: number, level: number): VocalWindow => ({
  startSec,
  fps: 10,
  curve: Array.from({ length: sec * 10 }, () => level),
});

function plan(out: TrackAnalysis, inn: TrackAnalysis, extra: Partial<PlanInput> = {}) {
  return planTransition({ out, in: inn, haveAnalysis: true, earliestOutSec: 0, outRate: 1, maxBars: 16, ...extra });
}

function facts(overrides: Partial<PairFacts> = {}): PairFacts {
  return {
    haveAnalysis: true,
    outGrid: true,
    beatLocked: true,
    keysClash: false,
    vocalClash: false,
    soft: false,
    strongEntry: false,
    runwaySec: 60,
    barsAvailable: 10,
    outId: 'a',
    inId: 'b',
    ...overrides,
  };
}

describe('selectStrategy', () => {
  it('joins gapless with too little room left, and crossfades without analysis', () => {
    expect(selectStrategy(facts({ runwaySec: 1 })).style.id).toBe('seam');
    expect(selectStrategy(facts({ haveAnalysis: false })).style.id).toBe('crossfade');
  });

  it('routes each kind of pair to its strategy', () => {
    expect(selectStrategy(facts()).strategy).toBe('groove');
    expect(selectStrategy(facts({ keysClash: true })).strategy).toBe('groove-clash');
    expect(selectStrategy(facts({ vocalClash: true })).style.id).toBe('beat-echo-out');
    expect(selectStrategy(facts({ beatLocked: false })).strategy).toBe('phrase');
    expect(selectStrategy(facts({ beatLocked: false, vocalClash: true })).style.id).toBe('echo-out');
    expect(selectStrategy(facts({ soft: true })).style.id).toBe('soft-landing');
    expect(selectStrategy(facts({ outGrid: false, beatLocked: false })).style.id).toBe('crossfade');
  });

  it('breaks a tie by the pair, the same way every time, and differently across pairs', () => {
    const picks = new Set<string>();
    for (const inId of ['b', 'c', 'd', 'e', 'f', 'g']) {
      const first = selectStrategy(facts({ inId })).selected;
      expect(selectStrategy(facts({ inId })).selected).toBe(first);
      picks.add(first);
    }
    expect([...picks].every((id) => id === 'bass-swap' || id === 'filter-sweep')).toBe(true);
    expect(picks.size).toBe(2);
    // djb2("a:b"), unsigned
    expect(pairHash('a', 'b')).toBe(193484642);
  });

  it('prefers the early handover when the next song comes in strong', () => {
    expect(selectStrategy(facts({ strongEntry: true })).selected).toBe('early-handover');
  });

  it('swaps a long style for a shorter one when its bars do not fit', () => {
    const d = selectStrategy(facts({ barsAvailable: 4 }));
    expect(d.style.id).toBe('quick-swap');
    expect(d.substitute).toMatch(/^short-runway .+ → quick-swap$/);
  });
});

describe('planTransition', () => {
  it('beat-matches a pair one tempo apart, on the outgoing phrase, under 20 s', () => {
    const p = plan(analysis('a'), analysis('b', { bpm: 118 }));
    expect(STYLES[p.style].beatMatched).toBe(true);
    expect(p.rate).toBeCloseTo(120 / 118, 6);
    expect(p.durationSec).toBeLessThanOrEqual(20);
    // 8 bars at 120 BPM: 16 s
    expect(p.bars).toBe(8);
    // on a phrase of the outgoing grid (8 bars = 16 s from the downbeat at 0.5)
    expect(((p.mixOutTrackTime - 0.5) / 16) % 1).toBeCloseTo(0, 6);
    expect(p.mixOutTrackTime + p.durationSec).toBeLessThanOrEqual(240);
  });

  it('caps a blend at a quarter of a short song', () => {
    const p = plan(analysis('a', { durationSec: 40, outroStartSec: 36 }), analysis('b'));
    expect(p.durationSec).toBeLessThanOrEqual(10);
  });

  it('does not let a mid-song outro pull the mix into the middle', () => {
    // the analyzer read an energy dip at 1:40 of a 4:00 song as its outro
    const p = plan(analysis('a', { outroStartSec: 100 }), analysis('b'));
    expect(p.mixOutTrackTime).toBeGreaterThanOrEqual(0.75 * 240);
    expect(p.mixOutTrackTime + p.durationSec).toBeLessThanOrEqual(240);
  });

  it('starts every mix in the last quarter of the song', () => {
    for (const durationSec of [40, 90, 180, 240, 420]) {
      for (const share of [0, 0.3, 0.5, 0.7, 0.9]) {
        for (const tailBeats of [undefined, beats(0.3), beats(0.9)]) {
          const out = analysis('a', { durationSec, outroStartSec: share * durationSec, tailBeats });
          const p = plan(out, analysis('b'));
          expect(p.mixOutTrackTime, `${p.style} on ${durationSec}s, outro ${share}`).toBeGreaterThanOrEqual(0.75 * durationSec - 1e-6);
        }
      }
    }
  });

  it('places a pair it cannot stretch on the phrase, at the incoming tempo', () => {
    const p = plan(analysis('a'), analysis('b', { bpm: 90 }));
    expect(p.decision.strategy).toBe('phrase');
    expect(p.rate).toBe(1);
  });

  it('gives a loose-pulse song a soft landing into its audible end, skipping the silence at both ends', () => {
    const out = analysis('a', { tailBeats: beats(0.4), audibleEndSec: 231 });
    const inn = analysis('b', { audibleStartSec: 1.2 });
    const p = plan(out, inn);
    expect(p.style).toBe('soft-landing');
    expect(p.mixOutTrackTime + p.durationSec).toBeCloseTo(231 - 0.3, 6);
    expect(p.mixInTrackTime).toBeCloseTo(1.2, 6);
  });

  it('joins two songs from one album gapless when told to', () => {
    const p = plan(analysis('a', { audibleEndSec: 238 }), analysis('b'), { seamReason: 'same album' });
    expect(p.style).toBe('seam');
    expect(p.durationSec).toBeLessThan(0.2);
    expect(p.mixOutTrackTime).toBeCloseTo(238 - 0.08, 6);
  });

  it('keeps two vocals from overlapping: a clash strategy when both are sung where they meet', () => {
    const out = analysis('a', { vocals: [sung(170, 70, 0.6)] });
    const inn = analysis('b', { vocals: [sung(0, 45, 0.6)] });
    const p = plan(out, inn);
    expect(p.facts.vocalClash).toBe(true);
    expect(p.decision.strategy).toBe('groove-clash');
  });

  it('never starts later than the earliest point it is given', () => {
    const p = plan(analysis('a'), analysis('b'), { earliestOutSec: 230 });
    expect(p.mixOutTrackTime).toBeGreaterThanOrEqual(230);
    expect(p.mixOutTrackTime + p.durationSec).toBeLessThanOrEqual(240);
  });
});

describe('laneValue', () => {
  it('holds the ends and sweeps a filter in octaves', () => {
    const keys = STYLES['filter-handover'].out.hp!;
    expect(laneValue('hp', keys, 0)).toBe(20);
    expect(laneValue('hp', keys, 1)).toBeCloseTo(1800, 6);
    // halfway in octaves between 20 and 1800 Hz is their geometric mean
    expect(laneValue('hp', keys, 0.5)).toBeCloseTo(Math.sqrt(20 * 1800), 6);
    expect(laneValue('hp', undefined, 0.5)).toBe(20);
  });

  it('crosses gains at equal power', () => {
    const style = STYLES['bass-swap'];
    const out = laneValue('gain', style.out.gain, 0.5);
    const inn = laneValue('gain', style.in.gain, 0.5);
    expect(out * out + inn * inn).toBeCloseTo(1, 6);
  });
});
