import type { SoundLibrary, SoundSlot } from "../types";
import { now } from "./model";
import { makeWaveform } from "./waveform";

type Analysis = { mediaPath: string; duration: number; waveform: number[] };
export type ApplyAnalysis = (current: SoundLibrary) => SoundLibrary;

// Merge into the latest state so concurrent edits and media replacements win.
function applyBatch(analysis: Map<string, Analysis>): ApplyAnalysis {
  return (current) => {
    if (!analysis.size) return current;
    return {
      ...current,
      boards: current.boards.map((board) => ({
        ...board,
        sounds: board.sounds.map((sound) => {
          const result = analysis.get(sound.id);
          return result && result.mediaPath === sound.mediaPath ? { ...sound, ...result, updatedAt: now() } : sound;
        })
      }))
    };
  };
}

export async function analyzeImport(
  sounds: SoundSlot[],
  preload: (sound: SoundSlot) => Promise<AudioBuffer | undefined>,
  onProgress?: (apply: ApplyAnalysis) => void
) {
  let analysis = new Map<string, Analysis>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Each update renders the whole board. Space them farther apart for
  // large batches, from one second for 200 pads to five for 1,000.
  const progressInterval = Math.min(5000, Math.max(1000, sounds.length * 5));
  await Promise.allSettled(sounds.map(async (sound) => {
    const buffer = await preload(sound);
    if (!buffer) return;
    analysis.set(sound.id, { mediaPath: sound.mediaPath, duration: buffer.duration, waveform: makeWaveform(buffer) });
    // Fast batches finish in one update. A long decode must not hold back
    // the waveforms of every clip that already finished.
    if (onProgress && timer === undefined) {
      timer = setTimeout(() => {
        timer = undefined;
        onProgress(applyBatch(analysis));
        analysis = new Map();
      }, progressInterval);
    }
  }));
  clearTimeout(timer);
  return applyBatch(analysis);
}
