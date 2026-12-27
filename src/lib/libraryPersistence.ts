import type { SoundEffects, SoundLibrary, SoundSlot } from "../types";
import { soundEffectsAreDefault } from "./model";
import { persistControlLibrary } from "./audioControlQueue";

// A crop also sets trim points, so only isolated slider fields qualify.
export function soundEditMode(patch: Partial<SoundSlot>, previous?: SoundEffects) {
  const keys = Object.keys(patch);
  if (keys.length !== 1) return "immediate";
  if (["volume", "color", "fadeInMs", "fadeOutMs", "trimStartSec", "trimEndSec"].includes(keys[0])) return "continuous";
  const next = patch.effects;
  if (!next || !previous || soundEffectsAreDefault(next)) return "immediate";
  // Toggles and reset are discrete. Only parameter changes can wait.
  if (next.pitchEnabled !== previous.pitchEnabled || next.eq.enabled !== previous.eq.enabled ||
    next.compressor.enabled !== previous.compressor.enabled || next.limiter.enabled !== previous.limiter.enabled ||
    next.reverb.enabled !== previous.reverb.enabled) return "immediate";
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
  saveLibrary: (library: SoundLibrary) => Promise<{ ok: boolean }>
) {
  const saved = new WeakSet<SoundLibrary>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing = Promise.resolve({ ok: true });

  function save(snapshot: SoundLibrary) {
    clearTimeout(timer);
    writing = saveLibrary(snapshot);
    return writing;
  }

  // Read the latest cumulative snapshot even before React commits the last
  // input. Repeated flushes (e.g. blur followed by export) join the same write.
  function flush() {
    clearTimeout(timer);
    const snapshot = current();
    if (snapshot && !saved.has(snapshot)) {
      saved.add(snapshot);
      void save(snapshot).then(({ ok }) => {
        if (!ok) saved.delete(snapshot);
      }, () => saved.delete(snapshot));
    }
    return writing.catch(() => ({ ok: false }));
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(flush, 150);
  }

  return {
    initialize(loaded: SoundLibrary) {
      const normalized = current();
      if (normalized && sameData(loaded, normalized)) saved.add(normalized);
      else void flush();
    },
    persistControl(deadline?: AbortSignal) {
      return persistControlLibrary(current()!, saved, save, deadline, schedule);
    },
    changed(kind: "continuous" | "immediate" = "immediate") {
      if (kind === "continuous") schedule();
      else void flush();
    },
    flush
  };
}
