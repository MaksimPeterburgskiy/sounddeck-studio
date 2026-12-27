import type { SoundLibrary, SoundSlot } from "../types";
import { now } from "./model";
import { makeWaveform } from "./waveform";

type ImportAnalysis = { duration: number; waveform: number[] };

// Collect just the metadata; decoded buffers need not stay alive until the
// slowest clip finishes. Merge into the latest state so concurrent edits win.
export async function analyzeImport(sounds: SoundSlot[], preload: (sound: SoundSlot) => Promise<AudioBuffer | ImportAnalysis | undefined>) {
  const analysis = new Map<string, ImportAnalysis & { mediaPath: string }>();
  await Promise.allSettled(sounds.map(async (sound) => {
    const result = await preload(sound);
    if (!result) return;
    const waveform = "waveform" in result ? result.waveform : makeWaveform(result);
    analysis.set(sound.id, { mediaPath: sound.mediaPath, duration: result.duration, waveform });
  }));
  return (current: SoundLibrary) => ({
    ...current,
    boards: current.boards.map((board) => ({
      ...board,
      sounds: board.sounds.map((sound) => {
        const result = analysis.get(sound.id);
        return result && result.mediaPath === sound.mediaPath ? { ...sound, ...result, updatedAt: now() } : sound;
      })
    }))
  });
}
