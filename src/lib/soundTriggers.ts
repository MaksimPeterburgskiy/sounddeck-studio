import type { AudioEngine } from "./audioEngine";
import { waitForAudioConfiguration } from "./controlReadiness";
import { normalizeAccelerator } from "./hotkeys";
import { PressTracker } from "./pressTracker";
import { createSoundPlayQueue } from "./soundPlayQueue";
import type { HotkeyTrigger, SoundLibrary, SoundSlot } from "../types";

type PlaybackEngine = Pick<AudioEngine, "play" | "stop" | "stopAll" | "stopVoice" | "isPlaying">;

// A pad event can arrive before React commits an edit, or a shortcut before
// native registration catches up. Only the current board can start a local voice.
export function createBoardTriggers(getLibrary: () => SoundLibrary | null, play: (sound: SoundSlot, pressId?: string) => void) {
  function activeBoard() {
    const library = getLibrary();
    return library?.boards.find((board) => board.id === library.activeBoardId);
  }

  return {
    triggerSound({ id }: Pick<SoundSlot, "id">, pressId?: string) {
      const sound = activeBoard()?.sounds.find((candidate) => candidate.id === id);
      if (sound) play(sound, pressId);
    },
    triggerHotkey(binding: HotkeyTrigger) {
      const board = activeBoard();
      if (!board || binding.boardId !== board.id) return;
      const sound = board.sounds.find((candidate) => candidate.id === binding.soundId);
      if (sound?.hotkey && normalizeAccelerator(sound.hotkey) === binding.accelerator) play(sound, binding.pressId);
    }
  };
}

/** Holds register before queuing; every trigger uses the shared play queue. */
export class SoundTriggers {
  private readonly presses = new PressTracker();
  private readonly queue = createSoundPlayQueue();

  constructor(
    private readonly getEngine: () => PlaybackEngine | null,
    private readonly getConfiguration: () => Promise<void> | null
  ) {}

  trigger(sound: SoundSlot, pressId?: string, external = false, cancellation?: AbortSignal, deadlineSignal = cancellation): Promise<string | boolean | null> {
    const engine = this.getEngine();
    if (!engine) return Promise.resolve(false);
    const hold = sound.triggerMode === "hold" && pressId !== undefined;
    const start = (signal?: AbortSignal) => this.queue(sound.id, async (signal) => {
      if (signal.aborted) return false;
      if (external) await waitForAudioConfiguration(this.getConfiguration);
      if (signal.aborted) return false;
      if (!hold && sound.retriggerMode === "stop" && engine.isPlaying(sound.id)) {
        engine.stop(sound.id);
        return true;
      }
      return engine.play(sound, signal, {
        fresh: hold,
        waitForRouting: external ? () => waitForAudioConfiguration(this.getConfiguration) : undefined
      });
    }, signal, deadlineSignal ?? signal);
    return hold
      ? this.presses.press(pressId, (signal) => start(signal) as Promise<string | false>,
        (voiceId) => engine.stopVoice(sound.id, voiceId), sound.id, cancellation)
      : start(cancellation);
  }

  release(pressId: string) { this.presses.release(pressId); }
  releaseAll() { this.presses.releaseAll(); }
  stop(soundId: string) {
    const release = this.presses.snapshotReleases(soundId);
    this.queue.cancel(soundId);
    this.getEngine()?.stop(soundId);
    release();
  }
  stopAll() {
    const release = this.presses.snapshotReleases();
    this.queue.cancelAll();
    this.getEngine()?.stopAll();
    release();
  }
}
