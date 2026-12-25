/**
 * Karaoke's state (SPEC.md): whether it is offered at all (Settings, in beta, as on the
 * phone), on for this visit only, the vocal level kept across visits, and what it is doing.
 * No imports beyond zustand, so the player can read it without loading the rest of Karaoke.
 */
import { create } from 'zustand';

export type KaraokeStatus = 'off' | 'preparing' | 'singing' | 'failed';

interface KaraokeState {
  /** Offered at all: without it the lyrics have no mic. Kept across visits. */
  feature: boolean;
  on: boolean;
  /** 1 the original vocal, 0 as much of it out as the mask finds. */
  level: number;
  status: KaraokeStatus;
  /** How far the cut holds the sound back, for the playhead; 0 while it isn't in the graph. */
  latencySec: number;
}

const FEATURE_KEY = 'bitchord:karaoke';
const LEVEL_KEY = 'bitchord:karaoke-level';

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storedLevel(): number {
  const raw = stored(LEVEL_KEY);
  const level = Number(raw);
  return raw !== null && Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0.2;
}

export const useKaraoke = create<KaraokeState>()(() => ({
  feature: stored(FEATURE_KEY) === '1',
  on: false,
  level: storedLevel(),
  status: 'off',
  latencySec: 0,
}));

export const setKaraokeOn = (on: boolean) => useKaraoke.setState((s) => ({ on: on && s.feature }));

/** Settings' switch; turning it off turns Karaoke off too. */
export function setKaraokeFeature(feature: boolean) {
  useKaraoke.setState((s) => ({ feature, on: feature && s.on }));
  try {
    localStorage.setItem(FEATURE_KEY, feature ? '1' : '0');
  } catch {
    // private mode: for this visit only
  }
}

export function setKaraokeLevel(level: number) {
  const clamped = Math.min(1, Math.max(0, level));
  useKaraoke.setState({ level: clamped });
  try {
    localStorage.setItem(LEVEL_KEY, String(clamped));
  } catch {
    // private mode: for this visit only
  }
}
