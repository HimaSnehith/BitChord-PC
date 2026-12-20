# AutoMix

The DJ engine in this folder is ported from **AutoMix**
(https://github.com/heydavidf/automix), Copyright (C) 2026 David Finnegan,
licensed under the GNU Affero General Public License v3.0 (`./LICENSE`).
BitChord is GPL-3.0; GPLv3 §13 permits combining it with AGPLv3 code, and the
files here stay under the AGPL. Because the web player is served over a
network, its users are offered the source (the repository is public).

AutoMix's analysis uses **essentia.js** (AGPL-3.0, Music Technology Group,
Universitat Pompeu Fabra) and **idb** (ISC, Jake Archibald).

## What is verbatim

`analysis/energy.ts`, `analysis/camelot.ts`, `analysis/testtones.ts`,
`analysis/essentia.d.ts`, `engine/timeline.ts` and `engine/selector.ts` are
AutoMix's files with only this attribution header added (plus `!` where
BitChord's `noUncheckedIndexedAccess` needs one). `engine/eq.ts` is too, but
its `param()` is public, for the style interpreter.

## What changed in the analysis, and why

Measured on real YouTube tracks (2026-10-23), AutoMix's beat grids were
almost never usable, so nearly every mix took its plain-crossfade fallback:

- **`fitGrid` (analysis/beatgrid.ts)** numbered essentia's ticks
  consecutively. A beatless breakdown leaves a gap in the ticks, so every
  later tick got the wrong beat number: Daft Punk's One More Time (a steady
  123 BPM) fitted at 117.9 BPM with a residual of ~850 ms. It is now a
  phase-coherence fit (the period on which the ticks line up best), which no
  gap can mis-number. `beatgrid.test.ts` has the case; the old fit gives
  90 BPM and a 15 s residual on it.
- **Head and tail grids (analysis.worker.ts, types.ts, engine/grid.ts).**
  One More Time's breakdown comes back half a beat off, so no single grid
  fits the whole song. The worker runs AutoMix's rhythm step twice: over the
  first 100 s (the grid a track is mixed *in* on, in the usual fields) and
  over the last 120 s (`tailGrid`, the grid it is mixed *out* on). The mix
  loop reads the playing track through `asOutgoing()`, so the scheduler is
  unchanged.
- **Confidence.** AutoMix divided essentia's beat confidence by 5.32, its
  maximum; essentia documents 1.5–3.5 as "good", so a well-tracked song
  scored ~0.3 before any other factor and almost nothing cleared the 0.2
  gate. It is read against 3.5 now, and the residual is counted from the
  ~20 ms essentia's own tick wobble always leaves. Measured: steady pop and
  dance tracks score 0.25–0.75, Hello's rubato opening 0.00, DNA.'s tempo
  change 0.06.

`ANALYSIS_VERSION` is 3 for all of this.

## What is adapted to the player, and why

AutoMix plays whole decoded files through `signalsmith-stretch` worklets.
BitChord streams YouTube through Shaka into two `<audio>` decks, which the
lyrics, video, Listen Together and Media Session code all read. So:

- `engine/deck.ts` keeps AutoMix's Deck interface (Timeline mirror,
  3-band EQ, gain, `playAt` / `pauseAt` / `setRate`, scheduled changes posted
  when imminent) over a media element routed through Web Audio. Tempo
  matching uses the element's pitch-preserving `playbackRate`; a phase-lock
  servo holds it on the timeline in place of the worklet's sample-accurate
  scheduling (measured: within ~10 ms of the beat a second into the blend).
- `analysis/analyzer.ts` downloads the track's own audio from YouTube
  (`fetchAudio.ts`, the direct URL Shaka plays) instead of reading a local
  file.
- `engine/autodj.ts` follows BitChord's queue for the next track and hands
  over at the blend's midpoint, as the phone does. Only the playing and the
  next song are analysed; until both are, nothing is planned or drawn, and
  if they aren't ready in time the song crossfades into its end. Two songs
  in a row from one album join gapless unless the user asks for a mix, and
  a seek that leaves under 10 s, or lands just before the mix, joins gapless
  too. AutoMix's harmonic selector (`engine/selector.ts`) is kept but not
  used: the user asked for only the next song to be analysed.
- `engine/transition-scheduler.ts` is now only the clock side: it asks the
  planner for a plan and puts it on the decks. The outgoing deck is never
  rate-nudged; the incoming one follows its actual position.

## The planner (BitChord)

AutoMix scheduled one kind of blend. BitChord plans each mix in three steps,
all pure and tested (`engine/planner.test.ts`):

- **`engine/planner.ts`** reads the pair from both analyses: whether the
  grids are usable and the tempi stretchable (the next song slowed at most
  10% or sped up at most 25%), whether the keys clash on the Camelot wheel,
  whether both songs are sung where they would meet (the open-unmix vocal
  mask), whether either has too loose a pulse for a groove mix (Beat This!'s
  confidence), how much room is left before the outgoing song's audible end.
  It then times the chosen style: no blend runs past 20 s or a quarter of the
  song; exits and entries are tried a phrase or two around their natural
  points and scored on matching energy and on keeping two vocals apart.
- **`engine/strategy.ts`** picks the style: strategies are tried in order
  (groove, groove with a clash, phrase, soft), each with weighted candidate
  styles; a tie is broken by a hash of the pair, so a pair always mixes the
  same way. A style whose bars don't fit is swapped for a shorter one, and
  under 1.5 s of room there is no mix, only a gapless join.
- **`engine/styles.ts`** holds the styles as data: keyframed lanes for gain,
  the three EQ bands, the high- and low-pass and an echo send, on each deck,
  played by one interpreter. `engine/deck.ts` adds the beat-length echo
  (returned after the deck's gain, so it rings on once the deck is out).
- `analysis/audible.ts` measures where each song's sound starts and ends
  (-45 dB under its peak), so no mix blends silence. It is optional on an
  analysis; ones made before it plan from the song's whole length.

The loop mix (AutoMix's signalsmith-stretch decks looping instrumental bars
under a tempo ramp) was removed, and `signalsmith-stretch` with it.
- `analysis/models.ts` ports the phone's Beat This! and open-unmix front
  ends and runs them with onnxruntime-web. Beat This! uses a fresh export of
  the official final0 checkpoint (`public/models/beat_this_final0_q8.onnx`,
  MIT weights); the phone's `beat_this_int8.onnx` finds no beats.
- `db.ts` caches analyses in IndexedDB by YouTube video id.
