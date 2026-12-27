import type { SoundEffects, SoundLibrary, SoundSlot } from "../types";
import { soundEffectsAreDefault } from "./model";

export type LibraryEdit = "continuous" | "burst" | "prompt" | "import" | "board";

// A crop also sets trim points, so only isolated slider fields qualify.
export function soundEditMode(patch: Partial<SoundSlot>, previous?: SoundEffects) {
  const keys = Object.keys(patch);
  if (keys.length !== 1) return "prompt";
  if (keys[0] === "title") return "burst";
  if (["volume", "color", "fadeInMs", "fadeOutMs", "trimStartSec", "trimEndSec"].includes(keys[0])) return "continuous";
  const next = patch.effects;
  if (!next || !previous || soundEffectsAreDefault(next)) return "prompt";
  // Toggles and reset are discrete. Only parameter changes can wait.
  if (next.pitchEnabled !== previous.pitchEnabled || next.eq.enabled !== previous.eq.enabled ||
    next.compressor.enabled !== previous.compressor.enabled || next.limiter.enabled !== previous.limiter.enabled ||
    next.reverb.enabled !== previous.reverb.enabled) return "prompt";
  return "continuous";
}

// Compare once at startup. Normalization shares images and waveforms with the
// loaded JSON, so unchanged large values don't have to be encoded or copied.
function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameData(left[key], right[key]));
}

export function createLibraryPersistence(
  current: () => SoundLibrary | null,
  saveLibrary: (library: SoundLibrary) => Promise<{ ok: boolean }>,
  onFailure?: () => void
) {
  let retry = false;
  let submitted: SoundLibrary | null = null;
  let writing = Promise.resolve({ ok: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checkpoint: { timer: ReturnType<typeof setTimeout>; interval: number } | undefined;
  let frame: number | undefined;
  let gesture = false;

  function cancelSchedule() {
    clearTimeout(timer);
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    gesture = false;
  }

  // All paths submit the latest cumulative snapshot. A late failure must
  // never retry an older snapshot over a newer edit or its pending timer.
  function flush() {
    cancelSchedule();
    clearTimeout(checkpoint?.timer);
    checkpoint = undefined;
    const snapshot = current();
    if (snapshot && snapshot !== submitted) {
      submitted = snapshot;
      writing = saveLibrary(snapshot).catch(() => ({ ok: false })).then((result) => {
        if (!result.ok && submitted === snapshot) {
          submitted = null;
          if (current() === snapshot) {
            if (retry) onFailure?.();
            else {
              retry = true;
              timer = setTimeout(flush, 250);
            }
          }
        }
        return result;
      });
    }
    return writing;
  }

  return {
    initialize(loaded: SoundLibrary) {
      const normalized = current();
      if (normalized && sameData(loaded, normalized)) submitted = normalized;
      else void flush();
    },
    changed(kind: LibraryEdit = "prompt") {
      retry = false;
      // Stream Deck keys follow the active board in the published snapshot.
      // Send its metadata and selection together, even when hidden in the tray.
      if (kind === "board") return void flush();
      cancelSchedule();
      gesture = kind === "continuous";
      // A stream of commands must not postpone unrelated edits indefinitely.
      // Checkpoint sliders sooner in case Windows freezes input at sign-out.
      const interval = gesture ? 250 : 2000;
      if (!checkpoint || interval < checkpoint.interval) {
        clearTimeout(checkpoint?.timer);
        const deadline = setTimeout(() => {
          // Don't queue more intermediate snapshots behind a slow write.
          // Release, idle and shutdown still flush immediately.
          void writing.then(() => {
            if (checkpoint?.timer === deadline) void flush();
          });
        }, interval);
        checkpoint = { timer: deadline, interval };
      }
      // Analysis flushes the batch itself. The checkpoint covers stalled imports.
      if (kind === "import") return;
      const delay = kind === "prompt" ? 48 : 150;
      if (gesture || typeof requestAnimationFrame !== "function" || document.hidden) {
        timer = setTimeout(flush, delay);
        return;
      }
      // Start the quiet period after paint. Time spent rendering a large
      // board isn't a pause in typing. Fall back if frames stop altogether.
      timer = setTimeout(flush, 1000);
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          frame = undefined;
          clearTimeout(timer);
          timer = setTimeout(flush, delay);
        });
      });
    },
    release() {
      if (gesture) void flush();
    },
    flush
  };
}
