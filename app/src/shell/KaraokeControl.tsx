import { Loader2, MicVocal } from 'lucide-react';
import { setKaraokeLevel, setKaraokeOn, useKaraoke } from '@/playback/karaoke/store';
import { usePlayer } from '@/state/player';
import { rangeLook } from './VolumeControl';

/**
 * Karaoke in the lyrics panel, after Apple Music's Sing (SPEC.md): a microphone that turns
 * it on, and while it is on a slider for how much of the original vocal stays. Offered for
 * every song, timed lyrics or not: the cut comes from the audio. Only once Karaoke is on in
 * Settings → Playback.
 */
export function KaraokeControl() {
  const feature = useKaraoke((s) => s.feature);
  const on = useKaraoke((s) => s.on);
  const status = useKaraoke((s) => s.status);
  const level = useKaraoke((s) => s.level);
  const hasTrack = usePlayer((s) => !!s.nowPlaying);
  if (!feature) return null;
  return (
    <div className="flex items-center gap-1.5">
      {on && (
        <input
          className={`block h-4 w-20 cursor-pointer appearance-none bg-transparent ${rangeLook}`}
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={level}
          aria-label="Vocal level"
          aria-valuetext={`${Math.round(level * 100)}%`}
          style={{ '--fill': `${level * 100}%` } as React.CSSProperties}
          onChange={(e) => setKaraokeLevel(Number(e.currentTarget.value))}
        />
      )}
      <button
        className="grid size-7 place-items-center rounded-[8px] text-secondary hover:bg-quinary disabled:opacity-40 aria-pressed:text-key"
        aria-pressed={on}
        disabled={!hasTrack && !on}
        aria-label={on ? (status === 'preparing' ? 'Getting the vocals ready' : 'Stop singing along') : 'Sing along: turn the vocals down'}
        onClick={() => setKaraokeOn(!on)}
      >
        {on && status === 'preparing' ? <Loader2 size={15} className="animate-spin" /> : <MicVocal size={16} />}
      </button>
    </div>
  );
}

/** Under the lyrics' header while Karaoke is on: why it can't cut, or that Automix is stopped. */
export function KaraokeNote() {
  const on = useKaraoke((s) => s.on);
  const status = useKaraoke((s) => s.status);
  const mixing = usePlayer((s) => s.automix || s.crossfadeSec > 0);
  if (!on) return null;
  const note =
    status === 'failed'
      ? 'Karaoke couldn’t read this song.'
      : mixing
        ? 'Automix and crossfade are stopped while Karaoke is on.'
        : null;
  return note ? (
    <p className="px-6 pb-1 text-center type-[400_12px/16px] text-secondary" role="status">
      {note}
    </p>
  ) : null;
}
