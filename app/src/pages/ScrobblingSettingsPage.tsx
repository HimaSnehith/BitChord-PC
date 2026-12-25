import { useState, type FormEvent } from 'react';
import { SiLastdotfm } from 'react-icons/si';
import { AudioLines, Waves } from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import { Select } from '@/components/Select';
import { desktop, type ScrobbleService, type ScrobbleSettingsChange } from '@/desktop';
import { scrobblingAvailable, useScrobbling } from '@/playback/scrobbling';
import { Glyph } from './SettingsPage';
import { Toggle } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

/**
 * Scrobbling (AccountAndScrobblingScreen on the phone): Last.fm, signed in on
 * last.fm in the browser; ListenBrainz, with the user token; and a
 * self-hosted Resonance server. Desktop only, since the accounts and the
 * queue live in the app's main process (desktop/src/scrobble.ts).
 */

const RESONANCE_CHOICES = [10, 20, 30, 40, 45, 50, 60, 70, 80, 90, 100].map((value) => ({ value, label: `${value}%` }));
const MIN_DURATION_CHOICES = [0, 10, 20, 30, 45, 60, 90, 120].map((value) => ({ value, label: value === 0 ? 'Any length' : `${value} s` }));
const DELAY_PERCENT_CHOICES = [30, 40, 50, 60, 70, 80, 90, 100].map((value) => ({ value, label: `${value}%` }));
const DELAY_SECONDS_CHOICES = [30, 60, 120, 180, 240, 300, 600].map((value) => ({
  value,
  label: value < 60 ? `${value} s` : `${value / 60} min`,
}));

const set = (change: ScrobbleSettingsChange) => void desktop?.scrobbling?.set(change);
const disconnect = (service: ScrobbleService) => void desktop?.scrobbling?.disconnect(service);

function LastfmSection() {
  const lastfm = useScrobbling((s) => s.snapshot?.lastfm);
  if (!lastfm) return null;
  const api = desktop?.scrobbling;
  let text: string;
  if (!lastfm.available) text = 'Not in this build';
  else if (lastfm.signingIn) text = 'Waiting for you on last.fm…';
  else if (lastfm.connected) text = lastfm.username ?? 'Connected';
  else text = 'Not connected';
  return (
    <>
      <h2 className={settingsUi.sectionHeaderFirst}>Last.fm</h2>
      <section className={settingsUi.group}>
        <div className={settingsUi.integration}>
          <Glyph Icon={SiLastdotfm} color="#d51007" />
          <span className={settingsUi.integrationName}>Last.fm</span>
          <span className={settingsUi.value}>
            {text}
            {lastfm.available && (
              <button
                className={settingsUi.inlineButton}
                onClick={() =>
                  void (lastfm.connected ? disconnect('lastfm') : lastfm.signingIn ? api?.cancelLastfm() : api?.connectLastfm())
                }
              >
                {lastfm.connected ? 'Disconnect' : lastfm.signingIn ? 'Cancel' : 'Connect'}
              </button>
            )}
          </span>
        </div>
        {lastfm.connected && (
          <>
            <Toggle label="Scrobble" detail="Send what you play to your Last.fm profile." checked={lastfm.scrobble} onChange={(scrobble) => set({ lastfm: { scrobble } })} />
            <Toggle
              label="Now Playing"
              detail="Show the song on your profile while it plays."
              checked={lastfm.nowPlaying}
              onChange={(nowPlaying) => set({ lastfm: { nowPlaying } })}
              disabled={!lastfm.scrobble}
            />
            <Toggle
              label="Primary Artist Only"
              detail="Send only the first credited artist, so “A, B & C” scrobbles as A."
              checked={lastfm.primaryArtistOnly}
              onChange={(primaryArtistOnly) => set({ lastfm: { primaryArtistOnly } })}
            />
          </>
        )}
      </section>
      {lastfm.error && !lastfm.signingIn && <p className={settingsUi.footer}>{lastfm.error}</p>}
      {!lastfm.connected && lastfm.available && (
        <p className={settingsUi.footer}>
          {lastfm.signingIn
            ? 'Last.fm is open in your browser. Allow access there and BitChord connects by itself.'
            : 'Connect opens last.fm in your browser, where you allow BitChord to scrobble to your account.'}
        </p>
      )}
    </>
  );
}

function ListenBrainzSection() {
  const lb = useScrobbling((s) => s.snapshot?.listenbrainz);
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!lb) return null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!desktop?.scrobbling || busy) return;
    setBusy(true);
    setError(null);
    const result = await desktop.scrobbling.connectListenBrainz(token).catch(() => ({ ok: false, error: 'Something went wrong.' }));
    setBusy(false);
    if (result.ok) setToken('');
    else setError(result.error ?? 'ListenBrainz didn’t accept that token.');
  };

  return (
    <>
      <h2 className={settingsUi.sectionHeader}>ListenBrainz</h2>
      <section className={settingsUi.group}>
        {lb.connected ? (
          <>
            <div className={settingsUi.integration}>
              <Glyph Icon={AudioLines} color="#353070" ink="#eb743b" />
              <span className={settingsUi.integrationName}>ListenBrainz</span>
              <span className={settingsUi.value}>
                {lb.username ?? 'Connected'}
                <button className={settingsUi.inlineButton} onClick={() => disconnect('listenbrainz')}>
                  Disconnect
                </button>
              </span>
            </div>
            <Toggle
              label="Submit Listens"
              detail="A song counts when it plays to its end; skipped songs don’t. It shows as playing now while it plays."
              checked={lb.enabled}
              onChange={(enabled) => set({ listenbrainz: { enabled } })}
            />
            <Toggle
              label="Primary Artist Only"
              checked={lb.primaryArtistOnly}
              onChange={(primaryArtistOnly) => set({ listenbrainz: { primaryArtistOnly } })}
            />
          </>
        ) : (
          <form className={`${settingsUi.row} gap-3`} onSubmit={(e) => void submit(e)}>
            <input
              className={settingsUi.inputWide}
              type="password"
              autoComplete="off"
              placeholder="User token"
              aria-label="ListenBrainz user token"
              value={token}
              onChange={(e) => setToken(e.currentTarget.value)}
            />
            <button className={settingsUi.primaryButton} type="submit" disabled={busy || !token.trim()}>
              {busy ? 'Checking…' : 'Connect'}
            </button>
          </form>
        )}
      </section>
      {error && <p className={settingsUi.footer}>{error}</p>}
      {!lb.connected && (
        <p className={settingsUi.footer}>
          Your user token is on{' '}
          <button className={settingsUi.inlineLink} onClick={() => desktop?.openExternal?.('https://listenbrainz.org/settings/')}>
            listenbrainz.org/settings
          </button>
          .
        </p>
      )}
    </>
  );
}

function ResonanceSection() {
  const res = useScrobbling((s) => s.snapshot?.resonance);
  const [server, setServer] = useState(() => useScrobbling.getState().snapshot?.resonance.server ?? '');
  const [username, setUsername] = useState(() => useScrobbling.getState().snapshot?.resonance.username ?? '');
  const [apiKey, setApiKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!res) return null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!desktop?.scrobbling || busy) return;
    setBusy(true);
    setError(null);
    const result = await desktop.scrobbling
      .connectResonance({ server, username, apiKey })
      .catch(() => ({ ok: false, error: 'Something went wrong.' }));
    setBusy(false);
    if (result.ok) setApiKey('');
    else setError(result.error ?? 'The server didn’t accept those details.');
  };

  return (
    <>
      <h2 className={settingsUi.sectionHeader}>Resonance</h2>
      <section className={settingsUi.group}>
        {res.connected ? (
          <>
            <div className={settingsUi.integration}>
              <Glyph Icon={Waves} color="#7c3aed" />
              <span className={settingsUi.integrationName}>Resonance</span>
              <span className={settingsUi.value}>
                {res.username} · {res.server.replace(/^https?:\/\//, '')}
                <button className={settingsUi.inlineButton} onClick={() => disconnect('resonance')}>
                  Disconnect
                </button>
              </span>
            </div>
            <Toggle label="Submit Listens" checked={res.enabled} onChange={(enabled) => set({ resonance: { enabled } })} />
            <Toggle
              label="Now Playing"
              checked={res.nowPlaying}
              onChange={(nowPlaying) => set({ resonance: { nowPlaying } })}
              disabled={!res.enabled}
            />
            <Toggle
              label="Primary Artist Only"
              checked={res.primaryArtistOnly}
              onChange={(primaryArtistOnly) => set({ resonance: { primaryArtistOnly } })}
            />
            <div className={settingsUi.integrationPlain}>
              <span className={settingsUi.integrationName}>Counts After</span>
              <Select<number>
                value={res.thresholdPercent}
                options={RESONANCE_CHOICES}
                onChange={(thresholdPercent) => set({ resonance: { thresholdPercent } })}
                label="How much of a song must play to count"
              />
            </div>
          </>
        ) : (
          <form onSubmit={(e) => void submit(e)}>
            <label className={settingsUi.controlRow}>
              <span>Server</span>
              <input
                className={settingsUi.input}
                placeholder="https://resonance.example.com"
                value={server}
                onChange={(e) => setServer(e.currentTarget.value)}
              />
            </label>
            <label className={settingsUi.controlRow}>
              <span>Username</span>
              <input className={settingsUi.input} autoComplete="off" value={username} onChange={(e) => setUsername(e.currentTarget.value)} />
            </label>
            <label className={settingsUi.controlRow}>
              <span>API Key</span>
              <input className={settingsUi.input} type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.currentTarget.value)} />
            </label>
            <div className={`${settingsUi.row} justify-end`}>
              <button className={settingsUi.primaryButton} type="submit" disabled={busy || !server.trim() || !username.trim() || !apiKey.trim()}>
                {busy ? 'Checking…' : 'Connect'}
              </button>
            </div>
          </form>
        )}
      </section>
      {error && <p className={settingsUi.footer}>{error}</p>}
      <p className={settingsUi.footer}>
        {res.connected
          ? 'A song counts once this much of it has played, or when it plays to the end.'
          : 'Resonance is self-hosted: enter your own server, your username and the API key from your account there.'}
      </p>
    </>
  );
}

function RulesSection() {
  const snapshot = useScrobbling((s) => s.snapshot);
  if (!snapshot || !snapshot.lastfm.connected) return null;
  const { rules } = snapshot;
  return (
    <>
      <h2 className={settingsUi.sectionHeader}>When a Song Counts on Last.fm</h2>
      <section className={settingsUi.group}>
        <div className={settingsUi.integrationPlain}>
          <span className={settingsUi.integrationName}>Shortest Song</span>
          <Select<number>
            value={rules.minDurationSec}
            options={MIN_DURATION_CHOICES}
            onChange={(minDurationSec) => set({ rules: { minDurationSec } })}
            label="Songs this long or shorter aren't scrobbled"
          />
        </div>
        <div className={settingsUi.integrationPlain}>
          <span className={settingsUi.integrationName}>After This Much of a Song</span>
          <Select<number>
            value={Math.round(rules.delayPercent * 100)}
            options={DELAY_PERCENT_CHOICES}
            onChange={(percent) => set({ rules: { delayPercent: percent / 100 } })}
            label="Share of a song that must play"
          />
        </div>
        <div className={settingsUi.integrationPlain}>
          <span className={settingsUi.integrationName}>Or After</span>
          <Select<number>
            value={rules.delaySeconds}
            options={DELAY_SECONDS_CHOICES}
            onChange={(delaySeconds) => set({ rules: { delaySeconds } })}
            label="Time after which a song counts anyway"
          />
        </div>
      </section>
      <p className={settingsUi.footer}>
        Whichever comes first. Only time that actually played counts: pausing stops it and skipping ahead doesn’t add to it.
        {snapshot.pending > 0 &&
          ` ${snapshot.pending === 1 ? 'One listen is' : `${snapshot.pending} listens are`} waiting to be sent, and will go when the service answers.`}
      </p>
    </>
  );
}

export default function ScrobblingSettingsPage() {
  const loaded = useScrobbling((s) => !!s.snapshot);
  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Scrobbling" back fallback="/settings/account" />
      <div className={settingsUi.body}>
        {!scrobblingAvailable ? (
          <p className={settingsUi.footer}>Scrobbling is in the BitChord desktop app and the phone app.</p>
        ) : !loaded ? null : (
          <>
            <LastfmSection />
            <ListenBrainzSection />
            <ResonanceSection />
            <RulesSection />
          </>
        )}
      </div>
    </div>
  );
}
