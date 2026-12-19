import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronUp, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Dialog, DialogButton, dialogField } from '@/components/Dialog';
import { toast } from '@/state/toast';
import { PageHeader } from '@/components/PageHeader';
import { Select } from '@/components/Select';
import { config } from '@/config';
import { useParty } from '@/party/listenTogether';
import {
  initMonochromeSessionSync,
  isMonochromeStUrl,
  useMonochromeSession,
} from '@/addons/monochromeSession';
import {
  addonName,
  addonsEditor,
  checkHealth,
  DEFAULT_LENGTH_SLACK_SEC,
  duplicateOf,
  ensureAddonsLoaded,
  identifyAddon,
  isMonochromeConfig,
  MAX_LENGTH_SLACK_SEC,
  MIN_LENGTH_SLACK_SEC,
  useAddons,
  type AddonConfig,
  type AddonHealth,
} from '@/addons/store';
import { Toggle } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

/** The phone's "Track length tolerance" slider, as a menu: 0 to 10 seconds. */
const SLACK_CHOICES = Array.from({ length: MAX_LENGTH_SLACK_SEC - MIN_LENGTH_SLACK_SEC + 1 }, (_, i) => {
  const sec = MIN_LENGTH_SLACK_SEC + i;
  return { value: sec, label: `${sec} s${sec === DEFAULT_LENGTH_SLACK_SEC ? ' (default)' : ''}` };
});

/** Addons (the phone's Sources screen, for addons): add, test, order, switch off, pick a quality. */
export default function AddonsPage() {
  const loaded = useAddons((s) => s.loaded);
  const sources = useAddons((s) => s.sources);
  const playFromAddons = useAddons((s) => s.playFromAddons);
  const setPlayFromAddons = useAddons((s) => s.setPlayFromAddons);
  const directSourceStream = useAddons((s) => s.directSourceStream);
  const setDirectSourceStream = useAddons((s) => s.setDirectSourceStream);
  const lengthSlackSec = useAddons((s) => s.lengthSlackSec);
  const setLengthSlackSec = useAddons((s) => s.setLengthSlackSec);
  const inParty = useParty((s) => !!s.code);
  const hasMonochromeSt = sources.some((s) => isMonochromeStUrl(s.baseUrl));
  useEffect(() => {
    void ensureAddonsLoaded();
    void initMonochromeSessionSync();
  }, []);

  if (!config.desktop) {
    return (
      <div className={settingsUi.centered}>
        <PageHeader title="Addons" back fallback="/settings" />
        <p className={`${settingsUi.footer} mt-5`}>Addons are available in the BitChord desktop app and the Android app.</p>
      </div>
    );
  }

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Addons" back fallback="/settings" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <Toggle
            label="Play From Addons"
            detail="When an addon has a song, play it from there, in the best quality it offers. YouTube Music plays the rest."
            checked={playFromAddons}
            onChange={setPlayFromAddons}
          />
          {/* Off for the length of a party, as on the phone: a sync must never wait on an addon. */}
          <Toggle
            label="Direct Source Stream"
            detail={
              inParty
                ? 'Off while you’re in a Listen Together party.'
                : 'Wait for your addons before a song starts, so it plays from one from the first note. Off, a song starts on whichever answers first, and a better copy takes over mid-song.'
            }
            checked={directSourceStream && !inParty}
            onChange={setDirectSourceStream}
            disabled={inParty}
          />
          <div className={settingsUi.integrationPlain}>
            <span className={settingsUi.integrationName}>Track Length Tolerance</span>
            <Select<number>
              value={lengthSlackSec}
              options={SLACK_CHOICES}
              onChange={setLengthSlackSec}
              label="Track length tolerance"
            />
          </div>
        </section>
        <p className={settingsUi.footer}>
          How far an addon’s copy may run from the song’s length and still count as the same recording. Larger accepts more
          matches; smaller is stricter. The default is {DEFAULT_LENGTH_SLACK_SEC} seconds. When a song plays from YouTube, the
          addons keep looking, and a lossless copy, or one clearly better than YouTube’s, takes over. Upgrade Quality and Revert to
          Original in the song’s menu do it by hand.
        </p>

        <h2 className={settingsUi.sectionHeader}>Your Addons</h2>
        <section className={settingsUi.group}>
          {loaded && sources.map((source, i) => <AddonRow key={source.id} source={source} first={i === 0} last={i === sources.length - 1} />)}
          <AddAddon />
        </section>
        <p className={settingsUi.footer}>
          An addon is a server you host or were given a link to (including Monochrome at{' '}
          <span className="text-primary">https://monochrome.st</span>). BitChord asks it for songs over plain HTTP; no code is
          downloaded or run. Addons are asked in this order, before YouTube Music.
        </p>
        {hasMonochromeSt && <MonochromeSessionSection />}
      </div>
    </div>
  );
}

function formatRemaining(expiresAt: number | null, nowMs: number): string {
  if (!expiresAt) return '';
  const diffSec = Math.max(0, Math.round((expiresAt - nowMs) / 1000));
  if (diffSec <= 0) return 'expired';
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  if (h > 0) return `${h}h ${m}m left`;
  if (m > 0) return `${m}m ${s}s left`;
  return `${s}s left`;
}

function MonochromeSessionSection() {
  const queryClient = useQueryClient();
  const state = useMonochromeSession((s) => s.state);
  const verifying = useMonochromeSession((s) => s.verifying);
  const verify = useMonochromeSession((s) => s.verify);
  const clear = useMonochromeSession((s) => s.clear);
  const refreshEndpoints = useMonochromeSession((s) => s.refreshEndpoints);
  const [refreshingNodes, setRefreshingNodes] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (state.status !== 'verified' || !state.expiresAt) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [state.status, state.expiresAt]);

  let host = state.apiEndpoint;
  try {
    host = new URL(state.apiEndpoint).host;
  } catch {
    // Keep raw endpoint string.
  }

  const remaining = state.status === 'verified' ? formatRemaining(state.expiresAt, nowMs) : '';
  const dot =
    state.status === 'verified' && remaining !== 'expired'
      ? 'bg-green'
      : state.status === 'verifying'
        ? 'bg-tertiary'
        : 'bg-red';

  const statusText =
    state.status === 'verifying' || verifying
      ? 'Waiting for Cloudflare verification…'
      : state.status === 'verified' && remaining !== 'expired'
        ? `Session active${remaining ? ` · ${remaining}` : ''} · ${host}`
        : state.status === 'expired'
          ? `Session expired · ${state.lastError ?? 'Click Verify to renew'}`
          : state.lastError
            ? `${state.lastError} · ${host}`
            : `Verification needed to unlock Monochrome FLAC streams · ${host}`;

  const handleVerify = async () => {
    await verify(true);
    await queryClient.invalidateQueries({ queryKey: ['addons', 'health'] });
  };

  const handleClear = async () => {
    await clear();
    await queryClient.invalidateQueries({ queryKey: ['addons', 'health'] });
    toast('Cleared Monochrome session');
  };

  const handleRefreshNodes = async () => {
    setRefreshingNodes(true);
    try {
      const next = await refreshEndpoints();
      await queryClient.invalidateQueries({ queryKey: ['addons', 'health'] });
      if (next) toast(`Monochrome node: ${new URL(next.apiEndpoint).host}`);
    } finally {
      setRefreshingNodes(false);
    }
  };

  return (
    <>
      <h2 className={settingsUi.sectionHeader}>Monochrome Session</h2>
      <section className={settingsUi.group}>
        <div className={`${settingsUi.row} flex-wrap gap-3`}>
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <span className={`mt-[7px] size-2 flex-none rounded-full ${dot}`} aria-hidden />
            <div className={`${settingsUi.rowText} min-w-0`}>
              <span className="inline-flex items-center gap-1.5">
                <ShieldCheck size={15} className="text-secondary" aria-hidden />
                <span>monochrome.st Token</span>
              </span>
              <span className={settingsUi.rowDetail}>{statusText}</span>
            </div>
          </div>
          <div className="flex flex-none items-center gap-1.5">
            <button
              type="button"
              className={settingsUi.inlineButton}
              disabled={verifying || state.status === 'verifying'}
              onClick={() => void handleVerify()}
            >
              {verifying || state.status === 'verifying' ? 'Verifying…' : state.status === 'verified' ? 'Renew' : 'Verify'}
            </button>
            <button
              type="button"
              className={settingsUi.inlineButton}
              disabled={refreshingNodes}
              onClick={() => void handleRefreshNodes()}
            >
              {refreshingNodes ? 'Probing…' : 'Probe Nodes'}
            </button>
            {(state.status === 'verified' || state.status === 'expired') && (
              <button type="button" className={settingsUi.inlineButton} onClick={() => void handleClear()}>
                Clear
              </button>
            )}
          </div>
        </div>
      </section>
    </>
  );
}

function healthLine(health: AddonHealth | undefined, pending: boolean): { text: string; tone: string } {
  if (pending || !health) return { text: 'Checking…', tone: 'text-secondary' };
  if (health.kind === 'ok') return { text: health.detail ? `Working · ${health.detail}` : 'Working', tone: 'text-secondary' };
  if (health.kind === 'rejected') return { text: health.reason, tone: 'text-red' };
  return { text: `Not answering: ${health.reason}`, tone: 'text-secondary' };
}

function AddonRow({ source, first, last }: { source: AddonConfig; first: boolean; last: boolean }) {
  const [confirming, setConfirming] = useState(false);
  const monoSessionStatus = useMonochromeSession((s) => (isMonochromeConfig(source) ? s.state.status : null));
  const monoEndpoint = useMonochromeSession((s) => (isMonochromeConfig(source) ? s.state.apiEndpoint : null));
  const health = useQuery({
    queryKey: ['addons', 'health', source.id, source.baseUrl, source.pickedQuality, monoSessionStatus, monoEndpoint],
    queryFn: () => checkHealth(source),
    staleTime: 60_000,
    enabled: source.enabled,
  });
  const line = source.enabled ? healthLine(health.data, health.isFetching) : { text: 'Off', tone: 'text-secondary' };
  const dot = !source.enabled ? 'bg-tertiary' : health.data?.kind === 'ok' ? 'bg-green' : health.data?.kind === 'rejected' ? 'bg-red' : 'bg-tertiary';
  let host = '';
  try {
    host = new URL(source.baseUrl).host;
  } catch {
    host = source.baseUrl;
  }

  return (
    <div className={`${settingsUi.row} flex-wrap gap-y-2`}>
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span className={`mt-[7px] size-2 flex-none rounded-full ${dot}`} aria-hidden />
        <div className={`${settingsUi.rowText} min-w-0`}>
          <span className="truncate">{addonName(source)}</span>
          <span className={`${settingsUi.rowDetail} truncate`}>{host}</span>
          <span className={`${settingsUi.rowDetail} ${line.tone}`}>{line.text}</span>
          {source.bitchordAuth === true && <span className={settingsUi.rowDetail}>Asks for BitChord verification</span>}
        </div>
      </div>
      <div className="flex flex-none items-center gap-1.5">
        {source.qualityOptions.length > 1 && (
          <Select<string>
            label={`Quality for ${addonName(source)}`}
            value={source.pickedQuality ?? source.qualityOptions[0]!.value}
            options={source.qualityOptions.map((o) => ({ value: o.value, label: o.label }))}
            onChange={(value) => addonsEditor.setPickedQuality(source.id, value === source.qualityOptions[0]!.value ? null : value)}
          />
        )}
        <button className={iconButton} disabled={first} onClick={() => addonsEditor.move(source.id, -1)} aria-label="Ask it earlier">
          <ChevronUp size={16} />
        </button>
        <button className={iconButton} disabled={last} onClick={() => addonsEditor.move(source.id, 1)} aria-label="Ask it later">
          <ChevronDown size={16} />
        </button>
        <button className={iconButton} onClick={() => setConfirming(true)} aria-label={`Remove ${addonName(source)}`}>
          <Trash2 size={15} />
        </button>
        <input
          type="checkbox"
          className={settingsUi.switch}
          checked={source.enabled}
          onChange={(e) => addonsEditor.setEnabled(source.id, e.currentTarget.checked)}
          aria-label={`Use ${addonName(source)}`}
        />
      </div>
      {confirming && (
        <ConfirmDialog
          title={`Remove ${addonName(source)}?`}
          confirmLabel="Remove"
          onConfirm={() => {
            setConfirming(false);
            addonsEditor.remove(source.id);
          }}
          onCancel={() => setConfirming(false)}
        >
          BitChord stops asking it for songs. You can add it again with its URL.
        </ConfirmDialog>
      )}
    </div>
  );
}

const iconButton = 'grid size-7 place-items-center rounded-full text-secondary hover:bg-quaternary disabled:opacity-30 disabled:hover:bg-transparent';

/** The phone's "Add an addon" row: a popup asks for the URL and identifies the addon before saving it. */
function AddAddon() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className={`${settingsUi.row} w-full cursor-pointer gap-3 text-start`} onClick={() => setOpen(true)}>
        <span className="grid size-7 flex-none place-items-center rounded-full bg-key-bg text-white" aria-hidden="true">
          <Plus size={16} strokeWidth={2.4} />
        </span>
        <span className={settingsUi.rowText}>
          <span className="text-key">Add an Addon</span>
          <span className={settingsUi.rowDetail}>Point BitChord at an addon server you host or were given a link to</span>
        </span>
      </button>
      {open && <AddAddonDialog onClose={() => setOpen(false)} />}
    </>
  );
}

function AddAddonDialog({ onClose }: { onClose: () => void }) {
  const [url, setUrl] = useState('');
  const add = useMutation({
    mutationFn: async (raw: string) => {
      const duplicate = duplicateOf(raw);
      if (duplicate) throw new Error(`${addonName(duplicate)} already uses this address`);
      return identifyAddon(raw);
    },
    onSuccess: (source) => {
      addonsEditor.add(source);
      toast(`Added ${addonName(source)}`);
      onClose();
      if (isMonochromeStUrl(source.baseUrl) && useMonochromeSession.getState().state.status !== 'verified') {
        void useMonochromeSession.getState().verify(true);
      }
    },
  });
  const submit = () => {
    if (url.trim() && !add.isPending) add.mutate(url.trim());
  };
  return (
    <Dialog
      title="Add an Addon"
      description="Paste an addon URL, manifest.json, or Monochrome (https://monochrome.st or instances.json). BitChord checks what it supports and streams audio cleanly."
      onClose={onClose}
      onSubmit={submit}
      actions={
        <>
          <DialogButton onClick={onClose}>Cancel</DialogButton>
          <DialogButton tone="primary" type="submit" disabled={!url.trim() || add.isPending}>
            {add.isPending ? 'Checking…' : 'Add'}
          </DialogButton>
        </>
      }
    >
      <div className="flex flex-col gap-1.5">
        <input
          className={dialogField}
          type="url"
          placeholder="https://monochrome.st or https://addon.example.com"
          value={url}
          spellCheck={false}
          autoComplete="off"
          autoFocus
          onChange={(e) => {
            setUrl(e.currentTarget.value);
            add.reset();
          }}
          aria-label="Addon URL"
          aria-invalid={!!add.error}
        />
        {add.error && <span className="type-callout text-red">{add.error.message}</span>}
      </div>
    </Dialog>
  );
}
