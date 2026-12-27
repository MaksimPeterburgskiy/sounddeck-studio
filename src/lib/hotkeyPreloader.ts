import type { SoundSlot } from "../types";
import type { DecodedAudioCache } from "./decodedAudioCache";

const STARTUP_QUIET_MS = 4000;
const QUIET_MS = 1000;
const RECENT_KEY = "sounddeck:recent-hotkey-clips";
const RECENT_LIMIT = 8;

function eligible(sound: SoundSlot): sound is SoundSlot & { duration: number } {
  // Use the full duration even for trimmed clips. Short clips gain little and large reads can stall IPC.
  const { duration } = sound;
  return !!sound.hotkey && !!sound.mediaPath && duration !== undefined && duration > 5 && duration <= 60 && sound.size <= 32 * 1024 ** 2;
}

/** One decode at a time, yielding to input and paint between clips. */
export class HotkeyPreloader {
  private timer?: ReturnType<typeof setTimeout>;
  private idle?: number;
  private controller = new AbortController();
  private queue?: Iterator<[string, number]>;
  private sounds?: SoundSlot[];
  private busy = false;
  private starting = true;
  private recent: string[] = [];
  private previous?: string[];

  constructor(private cache: DecodedAudioCache, private sampleRate: number) {}

  setSounds(sounds: SoundSlot[]) {
    this.controller.abort();
    this.controller = new AbortController();
    this.sounds = sounds.length ? sounds : undefined;
    this.queue = undefined;
    this.defer();
    if (!this.sounds) this.cache.discardPrefetchesExcept(new Set());
  }

  /** Only remember IDs. Keep storage access off the playback and launch paths. */
  played(sound: SoundSlot) {
    if (!eligible(sound) || this.recent[0] === sound.id) return;
    this.recent = [sound.id, ...this.recent.filter(id => id !== sound.id)].slice(0, RECENT_LIMIT);
  }

  private priorities() {
    if (!this.previous) {
      this.previous = [];
      try {
        const ids: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
        if (Array.isArray(ids)) this.previous = ids.slice(0, RECENT_LIMIT).filter(id => typeof id === "string");
      } catch { /* Storage is optional. */ }
    }
    return [...new Set([...this.recent, ...this.previous])].slice(0, RECENT_LIMIT);
  }

  dispose() {
    this.setSounds([]);
    if (this.recent.length) {
      try { localStorage.setItem(RECENT_KEY, JSON.stringify(this.priorities())); } catch { /* Best effort on close. */ }
    }
  }

  private candidates(sounds: SoundSlot[]) {
    const clips = sounds.filter(eligible);
    if (clips.length) {
      const ranks = new Map(this.priorities().map((id, i) => [id, i]));
      // Stable sort leaves all other keys in board order.
      clips.sort((a, b) => (ranks.get(a.id) ?? RECENT_LIMIT) - (ranks.get(b.id) ?? RECENT_LIMIT));
    }
    const paths = new Map<string, number>();
    for (const { mediaPath, duration } of clips) {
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
    }, this.starting ? STARTUP_QUIET_MS : QUIET_MS);
  }

  private schedule() {
    if (this.busy || this.timer !== undefined || (!this.sounds && !this.queue)) return;
    this.idle = requestIdleCallback((deadline) => {
      this.idle = undefined;
      if (deadline.timeRemaining() < 3) {
        this.defer();
        return;
      }
      this.starting = false;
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
    if (load === "busy") {
      this.defer();
      return;
    }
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
