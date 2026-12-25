import { PrefetchLink } from '@/components/PrefetchLink';
import { PauseIcon, PlayIcon } from '@/components/icons/Transport';
import type { MusicItem } from '@/data/music/types';
import { usePlayer } from '@/state/player';
import { Artwork } from './Artwork';
import { ExplicitBadge } from './ExplicitBadge';
import { artistHref, hrefFor } from './links';
import { playTrack, toTrack } from './play';
import { isMusicItemCurrent, isTrackRowCurrent } from './nowPlayingMatch';
import { PlayingIndicator } from './PlayingIndicator';
import { TrackMenu } from './TrackMenu';

const isPlayable = (item: MusicItem) => item.kind === 'song' || item.kind === 'video';

/* Lockups (report §2). */
const lockup = 'flex min-w-0 flex-col [contain:layout_style]';
const caption = 'mt-2 flex min-w-0 flex-col gap-px';
const title = 'flex min-w-0 items-center type-callout [&>:first-child]:truncate';
const subtitle = 'truncate type-callout text-secondary';
const overlayLink = 'absolute inset-0 z-1 rounded-[inherit]';

/** Artist names as links where YouTube links them, else the given subtitle. */
function Byline({ item }: { item: MusicItem }) {
  const linked = item.artists.some((a) => a.id);
  if (!linked || item.kind === 'album' || item.kind === 'playlist') return <>{item.subtitle}</>;
  return (
    <>
      {item.artists.map((artist, i) => {
        const href = artistHref(artist.id);
        return (
          <span key={`${artist.name}-${i}`}>
            {i > 0 && ', '}
            {href ? (
              <PrefetchLink to={href} className="hover:underline">
                {artist.name}
              </PrefetchLink>
            ) : (
              artist.name
            )}
          </span>
        );
      })}
    </>
  );
}

function PlayPlatter({ item }: { item: MusicItem }) {
  return (
    <button
      className="pointer-events-auto absolute bottom-2.5 left-2.5 grid size-[30px] place-items-center rounded-full bg-thin-material text-white group-hover/art:[backdrop-filter:saturate(180%)_blur(16px)] group-focus-visible/art:[backdrop-filter:saturate(180%)_blur(16px)] hover:bg-key-bg"
      aria-label={`Play ${item.title}`}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        playTrack(item);
      }}
    >
      <PlayIcon size={16} />
    </button>
  );
}

/**
 * The item's own artwork, in [frame]'s shape when the shelf gives every card one:
 * centred at full height (or width) over a blurred copy of itself, so a square
 * cover in a video shelf, or a video in a square one, keeps the row's height.
 */
function FramedArtwork({ item, width, aspect, frame }: { item: MusicItem; width: number; aspect: number; frame: number }) {
  if (Math.abs(frame - aspect) < 0.01) {
    return <Artwork src={item.thumbnail} displayWidth={width} aspect={aspect} radius="var(--radius-artwork-medium)" />;
  }
  // Narrower than the frame (a square in 16:9): full height. Wider (16:9 in a square): full width.
  const fill = aspect < frame ? 'inset-y-0 left-1/2 h-full w-auto! -translate-x-1/2' : 'inset-x-0 top-1/2 -translate-y-1/2';
  const ownWidth = aspect < frame ? Math.round((width / frame) * aspect) : width;
  return (
    <div
      className="relative isolate w-full overflow-hidden bg-joe artwork-stroke"
      style={{ aspectRatio: String(frame), borderRadius: 'var(--radius-artwork-medium)' }}
    >
      {item.thumbnail && (
        <img
          src={item.thumbnail}
          alt=""
          aria-hidden="true"
          referrerPolicy="no-referrer"
          loading="lazy"
          decoding="async"
          draggable={false}
          className="absolute inset-0 size-full scale-125 object-cover opacity-60 blur-2xl"
        />
      )}
      <Artwork src={item.thumbnail} displayWidth={ownWidth} aspect={aspect} className={`absolute! ${fill}`} />
    </div>
  );
}

/** The artwork with its hover scrim, linking to the item or playing it. */
function LockupArtwork({ item, width, aspect, frame = aspect }: { item: MusicItem; width: number; aspect: number; frame?: number }) {
  const href = hrefFor(item);
  const current = usePlayer((s) =>
    isMusicItemCurrent(
      s.nowPlaying?.videoId,
      s.nowPlaying ? (s.queue[s.index]?.source ?? null) : null,
      item,
      s.nowPlaying?.aliasVideoIds,
    ),
  );
  const playing = usePlayer((s) => current && (s.status === 'playing' || s.status === 'buffering'));
  return (
    <div className="group/art relative rounded-artwork-md">
      <FramedArtwork item={item} width={width} aspect={aspect} frame={frame} />
      {current && (
        <PlayingIndicator
          playing={playing}
          className={`pointer-events-none absolute bottom-2.5 left-2.5 z-1${isPlayable(item) ? ' group-hover/art:invisible' : ''}`}
        />
      )}
      {href ? (
        <PrefetchLink to={href} className={overlayLink} aria-label={item.title} />
      ) : (
        <button className={overlayLink} aria-label={`Play ${item.title}`} onClick={() => playTrack(item)} />
      )}
      {/* Hover scrim and platter (report §2: --lockupHoverBGColor, opacity .1s ease-in). */}
      <div className="pointer-events-none absolute inset-0 z-2 rounded-[inherit] bg-lockup-hover opacity-0 transition-opacity duration-100 ease-in group-focus-visible/art:opacity-100 group-hover/art:opacity-100">{isPlayable(item) && <PlayPlatter item={item} />}</div>
      {/* The track menu (report §14) for playable items: top-right, the
          platter's counterpart in the same glass, revealed with the scrim
          and held visible while its menu is open. */}
      {isPlayable(item) && (
        <TrackMenu
          track={toTrack(item)}
          className="absolute top-2 right-2 z-3 grid size-7 place-items-center rounded-full bg-thin-material text-white opacity-0 transition-opacity duration-100 ease-in group-hover/art:opacity-100 group-hover/art:[backdrop-filter:saturate(180%)_blur(16px)] focus-visible:opacity-100 focus-visible:[backdrop-filter:saturate(180%)_blur(16px)] hover:bg-key-bg data-open:opacity-100 data-open:[backdrop-filter:saturate(180%)_blur(16px)]"
        />
      )}
    </div>
  );
}

/** Square lockup (report §2): artwork, hover scrim with play platter, title and subtitle. */
export function SquareLockup({ item, width = 220, frame }: { item: MusicItem; width?: number; frame?: number }) {
  const href = hrefFor(item);
  return (
    <div className={lockup}>
      <LockupArtwork item={item} width={Math.max(width, 280)} aspect={1} frame={frame} />
      <div className={caption}>
        <div className={title}>
          {href ? (
            <PrefetchLink to={href} className="hover:underline">
              {item.title}
            </PrefetchLink>
          ) : (
            <span>{item.title}</span>
          )}
          {item.explicit && <ExplicitBadge />}
        </div>
        <div className={subtitle}>
          <Byline item={item} />
        </div>
      </div>
    </div>
  );
}

/** 16:9 video lockup (report §2, type C). */
export function VideoLockup({ item, width = 300, frame }: { item: MusicItem; width?: number; frame?: number }) {
  return (
    <div className={lockup}>
      <LockupArtwork item={item} width={width} aspect={16 / 9} frame={frame} />
      <div className={caption}>
        <div className={title}>
          <span>{item.title}</span>
          {item.explicit && <ExplicitBadge />}
        </div>
        <div className={subtitle}>{item.subtitle}</div>
      </div>
    </div>
  );
}

/** Circular artist lockup (report §2, type H). */
export function CircleLockup({ item, width = 160 }: { item: MusicItem; width?: number }) {
  return (
    <PrefetchLink to={hrefFor(item) ?? '#'} className="group/circle flex min-w-0 flex-col items-center gap-2.5 [contain:layout_style]">
      <Artwork src={item.thumbnail} displayWidth={Math.max(width, 280)} radius="50%" />
      <span className="max-w-full truncate text-center type-body group-hover/circle:underline">{item.title}</span>
    </PrefetchLink>
  );
}

/** A song row inside a shelf (report §2, track lockup): 40px art, title, byline. */
export function TrackLockup({ item, onPlay }: { item: MusicItem; onPlay?: () => void }) {
  const playable = isPlayable(item);
  const current = usePlayer(
    (s) =>
      playable &&
      isTrackRowCurrent(s.nowPlaying, s.nowPlaying ? (s.queue[s.index]?.source ?? null) : null, {
        videoId: item.id,
        title: item.title,
        artists: item.artists,
        durationSec: item.durationSec,
      }),
  );
  const playing = usePlayer((s) => current && (s.status === 'playing' || s.status === 'buffering'));
  const togglePlay = usePlayer((s) => s.togglePlay);
  const play = onPlay ?? (() => playTrack(item));
  const onArtClick = () => (current ? togglePlay() : play());
  return (
    // Art column (40px square or 71px video, plus a 12px gap), content, menu; 55px tall.
    <div className="group/track grid h-[55px] grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 py-[7.5px] pr-3.5 pl-0 [contain:layout_style]">
      <button
        className={`group/art relative rounded-artwork-sm ${item.wide ? 'w-[71px]' : 'w-10'}`}
        aria-label={playing ? `Pause ${item.title}` : `Play ${item.title}`}
        onClick={onArtClick}
      >
        <Artwork
          src={item.thumbnail}
          displayWidth={item.wide ? 71 : 40}
          aspect={item.wide ? 16 / 9 : 1}
          radius="var(--radius-artwork-small)"
        />
        {current && (
          <PlayingIndicator
            playing={playing}
            className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 group-hover/track:invisible"
          />
        )}
        <span
          className="absolute inset-0 grid place-items-center rounded-[inherit] bg-lockup-hover text-white opacity-0 transition-opacity duration-100 ease-in group-hover/track:opacity-100 group-focus-visible/art:opacity-100"
          aria-hidden="true"
        >
          {playing ? <PauseIcon size={16} /> : <PlayIcon size={16} />}
        </span>
      </button>
      <div className="flex min-w-0 flex-col gap-px px-1">
        <div className="flex min-w-0 items-center type-body">
          <button className="min-w-0 truncate text-left" onClick={play}>
            {item.title}
          </button>
          {item.explicit && <ExplicitBadge />}
        </div>
        <div className="truncate type-callout text-secondary">
          <Byline item={item} />
        </div>
      </div>
      {/* The track row's ⋯ (report §14), at the card's end: revealed on hover
          or focus, and held visible while its menu is open. The space is
          always reserved so the title doesn't jump when it appears. */}
      {isPlayable(item) && (
        <TrackMenu
          track={toTrack(item)}
          className="grid size-7 place-items-center rounded-full opacity-0 transition-[opacity,color] duration-100 ease-in [color:var(--artist-icon,var(--keyColor))] group-hover/track:opacity-100 focus-visible:opacity-100 hover:bg-quinary data-open:opacity-100"
        />
      )}
    </div>
  );
}
