/** Karaoke's vocal masks, off the page's thread: one model window in, its 8-bit mask out. */
import { setModelBase, vocalMask } from '@/playback/automix/analysis/models';

export interface MaskRequest {
  id: string;
  index: number;
  left: Float32Array;
  right: Float32Array;
  /** Where the models are read from (setModelBase). */
  modelBase: string;
}

export type MaskResponse =
  | { id: string; index: number; values: Uint8Array; frames: number }
  | { id: string; index: number; error: string };

self.onmessage = async (e: MessageEvent<MaskRequest>) => {
  const { id, index, left, right, modelBase } = e.data;
  setModelBase(modelBase);
  try {
    const mask = await vocalMask(left, right);
    if (!mask) {
      postMessage({ id, index, error: 'the vocal model could not run' } satisfies MaskResponse);
      return;
    }
    postMessage({ id, index, values: mask.values, frames: mask.frames } satisfies MaskResponse, {
      transfer: [mask.values.buffer as ArrayBuffer],
    });
  } catch (error) {
    postMessage({ id, index, error: String(error) } satisfies MaskResponse);
  }
};
