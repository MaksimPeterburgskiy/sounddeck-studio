import type { SoundSlot } from "../types";
import type { DecodedAudioCache } from "./decodedAudioCache";

const QUIET_MS = 1000;

/** One decode at a time, yielding to input and paint between clips. */
export class HotkeyPreloader {
  private timer?: ReturnType<typeof setTimeout>;
  private idle?: number;
  private controller = new AbortController();
  private queue?: Iterator<[string, number]>;
  private sounds?: SoundSlot[];
  private busy = false;

  constructor(private cache: DecodedAudioCache, private sampleRate: number) {}

  setSounds(sounds: SoundSlot[]) {
    this.controller.abort();
    this.controller = new AbortController();
    this.sounds = sounds.length ? sounds : undefined;
    this.queue = undefined;
    this.defer();
    if (!this.sounds) this.cache.discardPrefetchesExcept(new Set());
  }

  private candidates(sounds: SoundSlot[]) {
    const paths = new Map<string, number>();
    for (const { hotkey, mediaPath, duration, size } of sounds) {
      // Use the full source duration, even for trimmed clips. Avoid large IPC transfers.
      if (!hotkey || !mediaPath || !duration || duration <= 0 || duration > 60 || size > 32 * 1024 ** 2) continue;
      paths.set(mediaPath, Math.ceil(duration * this.sampleRate) * 2 * 4);
    }
    this.cache.discardPrefetchesExcept(new Set(paths.keys()));
    return paths.entries();
  }

  /** Editing or playing postpones the next read. A decode already running is still joinable. */
  defer() {
    clearTimeout(this.timer);
    if (this.idle !== undefined) cancelIdleCallback(this.idle);
    this.timer = undefined;
    this.idle = undefined;
    if (!this.sounds && !this.queue) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.schedule();
    }, QUIET_MS);
  }

  private schedule() {
    if (this.busy || this.timer !== undefined || (!this.sounds && !this.queue)) return;
    this.idle = requestIdleCallback(() => {
      this.idle = undefined;
      this.next();
    });
  }

  private next() {
    if (!window.sounddeck.hasPreloadMemory()) {
      this.setSounds([]);
      return;
    }
    if (this.sounds) {
      this.queue = this.candidates(this.sounds);
      this.sounds = undefined;
    }
    const load = this.queue && this.cache.prefetchNext(this.queue, this.controller.signal);
    if (!load) {
      this.queue = undefined;
      return;
    }
    this.busy = true;
    // Unavailable files are retried normally on demand.
    void load.catch(() => undefined).finally(() => {
      this.busy = false;
      this.schedule();
    });
  }
}
