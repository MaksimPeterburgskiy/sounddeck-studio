import type { SoundLibrary, SoundSlot } from "../types";
import { now } from "./model";
import { makeWaveform } from "./waveform";

// Collect just the metadata; decoded buffers need not stay alive until the
// slowest clip finishes. Merge into the latest state so concurrent edits win.
export async function analyzeImport(sounds: SoundSlot[], preload: (sound: SoundSlot) => Promise<AudioBuffer | undefined>) {
  const analysis = new Map<string, { mediaPath: string; duration: number; waveform: number[] }>();
  await Promise.allSettled(sounds.map(async (sound) => {
    const buffer = await preload(sound);
    if (buffer) analysis.set(sound.id, { mediaPath: sound.mediaPath, duration: buffer.duration, waveform: makeWaveform(buffer) });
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
