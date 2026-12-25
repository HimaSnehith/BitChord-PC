/**
 * Automix's and Karaoke's ONNX models, as the phone keeps them (AutomixModels.kt): on desktop
 * they are not in the installer but fetched from the BitChord release the first time a
 * feature asks for them, or from Settings (desktop/src/models.ts). In a browser they are the
 * site's own files, always there. The workers that run them are told where to read them from
 * (modelBase), since only the page can see the desktop.
 */
import { create } from 'zustand';
import { desktop, type ModelsSnapshot } from '@/desktop';

export const BEAT_MODEL = 'beat_this_final0_q8.onnx';
export const VOCAL_MODEL = 'vocals_umxhq_int8.onnx';
export const AUTOMIX_MODELS = [BEAT_MODEL, VOCAL_MODEL];
/** Karaoke's cut runs on the same open-unmix vocal mask Automix reads vocals with. */
export const KARAOKE_MODELS = [VOCAL_MODEL];

/** Whether models are downloaded at all here, rather than part of the site. */
export const modelsDownloaded = !!desktop?.models;

/** The base URL a worker reads the models from. */
export const modelBase = modelsDownloaded ? 'bitchord-model://local/' : '/models/';

export const useModels = create<{ snapshot: ModelsSnapshot | null }>()(() => ({ snapshot: null }));

if (desktop?.models) {
  const api = desktop.models;
  api.onChange((snapshot) => useModels.setState({ snapshot }));
  void api.snapshot().then((snapshot) => snapshot && useModels.setState({ snapshot }));
}

/** Whether all of [files] are here (always, in a browser). */
export function modelsPresent(files: string[], snapshot = useModels.getState().snapshot): boolean {
  if (!modelsDownloaded) return true;
  return files.every((f) => snapshot?.files.some((m) => m.file === f && m.present));
}

/** Makes sure [files] are on disk, fetching what is missing; false when they couldn't be. */
export async function ensureModels(files: string[]): Promise<boolean> {
  if (!desktop?.models) return true;
  if (modelsPresent(files)) return true;
  return desktop.models.download(files).catch(() => false);
}

/** Every model, for Settings' Download. */
export const downloadAllModels = () => ensureModels([...new Set([...AUTOMIX_MODELS, ...KARAOKE_MODELS])]);

/** Deletes every model; the caller turns Automix and Karaoke off first. */
export async function removeModels(): Promise<void> {
  const snapshot = await desktop?.models?.remove().catch(() => null);
  if (snapshot) useModels.setState({ snapshot });
}

const MB = 1_000_000;
/** Megabytes on disk, and megabytes still to fetch for everything. */
export function modelSizes(snapshot: ModelsSnapshot | null): { presentMb: number; missingMb: number; totalMb: number } {
  const files = snapshot?.files ?? [];
  const sum = (list: typeof files) => Math.round(list.reduce((n, f) => n + f.bytes, 0) / MB);
  return { presentMb: sum(files.filter((f) => f.present)), missingMb: sum(files.filter((f) => !f.present)), totalMb: sum(files) };
}
