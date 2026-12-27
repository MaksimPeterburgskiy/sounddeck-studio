import type { PreloadSkipReason } from "../types";

const MIB = 1024 * 1024;

/** How long an unused clip larger than the whole budget stays decoded. */
export const LONG_CLIP_IDLE_MS = 10 * 60 * 1000;

/**
 * A sixteenth of the machine's memory. At 48 kHz, decoded float PCM takes about 22 MiB per stereo
 * minute, so 8 GB keeps roughly 23 minutes ready to play and 16 GB keeps 46. Chromium reports
 * memory in GiB, rounded to a power of two.
 */
export function decodedAudioBudget(deviceMemory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8) {
  return Math.min(2048, Math.max(256, deviceMemory * 64)) * MIB;
}

interface CacheEntry {
  buffer: AudioBuffer;
  bytes: number;
  prefetched: boolean;
}

interface Load {
  mediaPath: string;
  buffer: Promise<AudioBuffer>;
  joinable: boolean;
  prefetch: boolean;
}

/**
 * Decoded audio by media path. Evicts the least recently used clips once they exceed a byte budget.
 * One clip larger than the whole budget is kept beside it, because decoding it again takes seconds.
 */
export class DecodedAudioCache {
  /** Least recently used first. */
  private entries = new Map<string, CacheEntry>();
  private loads = new Set<Load>();
  private playing = new Map<AudioBuffer, number>();
  private longClipTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private decode: (mediaPath: string, beforeDecode?: (reason?: PreloadSkipReason) => void) => Promise<AudioBuffer>,
    private budgetBytes = decodedAudioBudget()
  ) {}

  /**
   * The decoded clip, from memory if possible. Concurrent callers share one decode, except after
   * `signal` aborts: a cancelled load may be hung, so the next caller starts its own.
   */
  async load(mediaPath: string, signal?: AbortSignal): Promise<AudioBuffer> {
    const entry = this.entries.get(mediaPath);
    if (entry) {
      entry.prefetched = false;
      this.entries.delete(mediaPath);
      this.entries.set(mediaPath, entry);
      this.used(entry);
      return entry.buffer;
    }
    const load = [...this.loads].find((candidate) => candidate.joinable && candidate.mediaPath === mediaPath) ?? this.startLoad(mediaPath);
    load.prefetch = false; // A press takes ownership, even if the board changes.
    const abandon = () => { load.joinable = false; };
    signal?.addEventListener("abort", abandon, { once: true });
    try {
      return await load.buffer;
    } finally {
      signal?.removeEventListener("abort", abandon);
    }
  }

  get(mediaPath: string) {
    return this.entries.get(mediaPath)?.buffer;
  }

  private imports = new Set<{ mediaPath: string }>();

  async loadImport(mediaPath: string, maxBytes: number, analyze: () => Promise<AudioBuffer | { waveform: number[]; duration: number } | undefined>) {
    if (this.entries.has(mediaPath)) return this.load(mediaPath);
    const job = { mediaPath };
    this.imports.add(job);
    try {
      const result = await analyze();
      if (!this.imports.has(job)) return;
      if (result && "waveform" in result) return result;
      if (this.entries.has(mediaPath)) return this.load(mediaPath);
      const buffer = result ?? await this.decode(mediaPath);
      const bytes = buffer.length * buffer.numberOfChannels * 4;
      if (this.imports.has(job) && bytes <= maxBytes && !this.entries.has(mediaPath)) {
        const entry = { buffer, bytes, prefetched: false };
        this.entries.set(mediaPath, entry);
        this.used(entry);
      }
      return buffer;
    } finally {
      this.imports.delete(job);
    }
  }

  /** Speculation may use a quarter of the budget, and only otherwise empty space. */
  private prefetchRoom() {
    let free = this.budgetBytes;
    let allowance = Math.min(this.budgetBytes / 4, 40 * MIB);
    for (const entry of this.entries.values()) {
      free -= entry.bytes;
      if (entry.prefetched) allowance -= entry.bytes;
    }
    return Math.min(free, allowance);
  }

  prefetchNext(candidates: Map<string, number>) {
    if (this.imports.size) return "busy" as const;
    // A cancelled load may be hung. Only live foreground work should postpone the queue.
    for (const load of this.loads) {
      if (load.joinable) return "busy" as const;
    }
    const room = this.prefetchRoom();
    if (room <= 0) return;
    for (const [mediaPath, estimatedBytes] of candidates) {
      candidates.delete(mediaPath);
      if (this.entries.has(mediaPath) || estimatedBytes > room) continue;
      return this.startLoad(mediaPath, () => candidates.set(mediaPath, estimatedBytes)).buffer;
    }
  }

  /** Detach obsolete work immediately so a press won't join a cancelled read. */
  cancelPrefetchUnless(keep: (mediaPath: string) => boolean) {
    for (const load of this.loads) {
      if (load.prefetch && !keep(load.mediaPath)) this.loads.delete(load);
    }
  }

  discardPrefetchesExcept(paths: Set<string>) {
    for (const [path, entry] of this.entries) {
      if (entry.prefetched && !paths.has(path)) this.entries.delete(path);
    }
  }

  /** Forget a path whose file was removed. Voices already playing it keep their own reference. */
  delete(mediaPath: string) {
    for (const job of this.imports) if (job.mediaPath === mediaPath) this.imports.delete(job);
    this.entries.delete(mediaPath);
    for (const load of this.loads) {
      if (load.mediaPath === mediaPath) this.loads.delete(load);
    }
  }

  /** Keep a buffer cached while a source starts or plays it. Balance with release(). */
  retain(buffer: AudioBuffer) {
    this.playing.set(buffer, (this.playing.get(buffer) ?? 0) + 1);
  }

  release(buffer: AudioBuffer) {
    const remaining = (this.playing.get(buffer) ?? 0) - 1;
    if (remaining > 0) {
      this.playing.set(buffer, remaining);
      return;
    }
    this.playing.delete(buffer);
    // The long clip's idle period starts now. A preload during playback shouldn't
    // take its replay slot or inherit its ten-minute timer.
    for (const [path, entry] of this.entries) {
      if (entry.buffer !== buffer) continue;
      if (this.isLong(entry)) {
        this.entries.delete(path);
        this.entries.set(path, entry);
      }
      this.used(entry);
      return;
    }
    this.trim();
  }

  clear() {
    this.entries.clear();
    this.loads.clear();
    this.imports.clear();
    this.playing.clear();
    clearTimeout(this.longClipTimer);
  }

  private startLoad(mediaPath: string, retry?: () => void) {
    // The read can take long enough for another key to arrive. Yield before starting
    // non-cancellable Web Audio work, unless a press has claimed this very clip.
    const beforeDecode = (reason?: PreloadSkipReason) => {
      if (!load.prefetch) return;
      if (!this.loads.has(load)) throw new DOMException("Preload cancelled", "AbortError");
      const busy = [...this.loads].some(other => other !== load && other.joinable);
      if (reason || busy) {
        this.loads.delete(load);
        // Playback may have finished before the IPC reply arrived. Only the
        // live mic limit should skip this candidate for the rest of the scan.
        if (reason !== "direct-mic") retry?.();
        throw new DOMException("Preload skipped", "AbortError");
      }
    };
    const load: Load = { mediaPath, prefetch: !!retry, joinable: true, buffer: this.decode(mediaPath, retry && beforeDecode) };
    this.loads.add(load);
    load.buffer = load.buffer.then((buffer) => {
      // Deleting the path meanwhile drops this load, so a stale decode can't fill the cache.
      if (!this.loads.has(load)) return buffer;
      const existing = this.entries.get(mediaPath);
      if (existing) return existing.buffer;
      const bytes = buffer.length * buffer.numberOfChannels * 4;
      // Duration and channel count are estimates. Recheck after decoding and any intervening plays.
      if (load.prefetch && bytes > this.prefetchRoom()) return buffer;
      const entry = { buffer, bytes, prefetched: load.prefetch };
      this.entries.set(mediaPath, entry);
      this.used(entry);
      return buffer;
    }).finally(() => this.loads.delete(load));
    return load;
  }

  private isLong(entry: CacheEntry) {
    return entry.bytes > this.budgetBytes;
  }

  private used(entry: CacheEntry) {
    this.trim();
    if (!this.isLong(entry)) return;
    clearTimeout(this.longClipTimer);
    this.longClipTimer = setTimeout(() => this.trim(false), LONG_CLIP_IDLE_MS);
  }

  private trim(keepLongClip = true) {
    let total = 0;
    let latest: CacheEntry | undefined;
    let latestLong: CacheEntry | undefined;
    for (const entry of this.entries.values()) {
      latest = entry;
      if (this.isLong(entry)) latestLong = entry;
      else total += entry.bytes;
    }
    // A real load always displaces unused prefetches before any of the playback LRU.
    if (total > this.budgetBytes) {
      for (const [path, entry] of this.entries) {
        if (!entry.prefetched) continue;
        this.entries.delete(path);
        total -= entry.bytes;
        if (total <= this.budgetBytes) break;
      }
    }
    for (const [mediaPath, entry] of this.entries) {
      if (this.playing.has(entry.buffer)) continue;
      if (this.isLong(entry)) {
        if (!keepLongClip || entry !== latestLong) this.entries.delete(mediaPath);
      } else if (total > this.budgetBytes && entry !== latest) {
        this.entries.delete(mediaPath);
        total -= entry.bytes;
      }
    }
  }
}
