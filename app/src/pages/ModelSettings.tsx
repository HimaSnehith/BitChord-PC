import { HardDriveDownload, MicVocal } from 'lucide-react';
import { useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { setKaraokeFeature, useKaraoke } from '@/playback/karaoke/store';
import { downloadAllModels, modelSizes, modelsDownloaded, removeModels, useModels } from '@/playback/models';
import { usePlayer } from '@/state/player';
import { Toggle } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

/**
 * Karaoke's switch in Settings, as on the phone: opt-in while it is in beta, through a
 * warning that Automix stops while it is on and that it works each song out on this
 * computer as it plays.
 */
export function KaraokeToggle() {
  const feature = useKaraoke((s) => s.feature);
  const [asking, setAsking] = useState(false);
  return (
    <>
      <Toggle
        label="Karaoke"
        detail="A mic in the lyrics turns the vocals down on any song."
        icon={<MicVocal size={18} />}
        checked={feature}
        onChange={(on) => (on ? setAsking(true) : setKaraokeFeature(false))}
      />
      {asking && (
        <ConfirmDialog
          title="Turn On Karaoke?"
          confirmLabel="Turn On"
          onConfirm={() => {
            setAsking(false);
            setKaraokeFeature(true);
          }}
          onCancel={() => setAsking(false)}
        >
          <p>
            Automix stops while Karaoke is on. Karaoke separates the vocals of each song on this computer as it plays, so it
            keeps the processor busy, and it may not keep up on older or low-power computers.
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}

/**
 * The weights Automix and Karaoke run live outside the installer (desktop/src/models.ts):
 * switching either on fetches its own, and this row fetches all of them at once, shows a
 * download, or frees the space. Deleting turns both off, which would otherwise just fetch
 * them again. Desktop only: in a browser they are the site's own files.
 */
export function ModelsRow() {
  const snapshot = useModels((s) => s.snapshot);
  const [confirmDelete, setConfirmDelete] = useState(false);
  if (!modelsDownloaded || !snapshot) return null;
  const { presentMb, missingMb, totalMb } = modelSizes(snapshot);
  const downloading = snapshot.downloading;

  let detail: string;
  let action: { label: string; run: () => void } | null = null;
  if (downloading !== null) {
    detail = `Downloading models (${totalMb} MB)… ${Math.round(downloading * 100)}%. Songs crossfade normally until it finishes.`;
  } else if (snapshot.failed && missingMb > 0) {
    detail = 'Couldn’t download the models. Check your connection and retry.';
    action = { label: 'Retry', run: () => void downloadAllModels() };
  } else if (missingMb === 0) {
    detail = `Downloaded, using ${presentMb} MB on this computer.`;
    action = { label: 'Delete', run: () => setConfirmDelete(true) };
  } else {
    detail = 'Not all downloaded. Automix and Karaoke fetch what they need when you turn them on, or download everything now.';
    action = { label: `Download (${missingMb} MB)`, run: () => void downloadAllModels() };
  }

  return (
    <>
      <div className={`${settingsUi.row} gap-4`}>
        <span className={settingsUi.rowIcon} aria-hidden="true">
          <HardDriveDownload size={18} />
        </span>
        <span className={settingsUi.rowText}>
          <span>Automix and Karaoke Models</span>
          <span className={settingsUi.rowDetail} role="status">
            {detail}
          </span>
        </span>
        {action && (
          <button type="button" className={settingsUi.secondaryButton} onClick={action.run}>
            {action.label}
          </button>
        )}
      </div>
      {confirmDelete && (
        <ConfirmDialog
          title="Delete Automix and Karaoke Models?"
          confirmLabel="Delete"
          onConfirm={() => {
            setConfirmDelete(false);
            usePlayer.getState().setAutomix(false);
            setKaraokeFeature(false);
            void removeModels();
          }}
          onCancel={() => setConfirmDelete(false)}
        >
          <p>This frees {presentMb} MB and turns Automix and Karaoke off. Turning either on again downloads what it needs.</p>
        </ConfirmDialog>
      )}
    </>
  );
}
