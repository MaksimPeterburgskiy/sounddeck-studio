/**
 * Decoded clips are 48 kHz float PCM, about 22 MiB per stereo minute. 512 MiB keeps roughly 23
 * minutes ready to play, enough for a few hundred typical clips, without growing for as long as
 * new ones are played.
 */
export const DECODED_AUDIO_BUDGET_BYTES = 512 * 1024 * 1024;

interface CacheEntry {
  buffer: AudioBuffer;
  bytes: number;
}

interface Load {
  mediaPath: string;
  buffer: Promise<AudioBuffer>;
  joinable: boolean;
}

/** Decoded audio by media path. Evicts the least recently used clips once they exceed a byte budget. */
export class DecodedAudioCache {
  /** Least recently used first. */
  private entries = new Map<string, CacheEntry>();
  private loads = new Set<Load>();
  private playing = new Map<AudioBuffer, number>();

  constructor(
    private decode: (mediaPath: string) => Promise<AudioBuffer>,
    private budgetBytes = DECODED_AUDIO_BUDGET_BYTES
  ) {}

  /**
   * The decoded clip, from memory if possible. Concurrent callers share one decode, except after
   * `signal` aborts: a cancelled load may be hung, so the next caller starts its own.
   */
  async load(mediaPath: string, signal?: AbortSignal): Promise<AudioBuffer> {
    const entry = this.entries.get(mediaPath);
    if (entry) {
      this.entries.delete(mediaPath);
      this.entries.set(mediaPath, entry);
      this.trim();
      return entry.buffer;
    }
    const load = [...this.loads].find((candidate) => candidate.joinable && candidate.mediaPath === mediaPath) ?? this.startLoad(mediaPath);
    const abandon = () => { load.joinable = false; };
    signal?.addEventListener("abort", abandon, { once: true });
    try {
      return await load.buffer;
    } finally {
      signal?.removeEventListener("abort", abandon);
    }
  }

  /** Forget a path whose file was removed. Voices already playing it keep their own reference. */
  delete(mediaPath: string) {
    this.entries.delete(mediaPath);
    for (const load of this.loads) {
      if (load.mediaPath === mediaPath) this.loads.delete(load);
    }
  }

  /** Keep a buffer cached while a source plays it. Balance with release(). */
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
    this.trim();
  }

  private startLoad(mediaPath: string) {
    const load: Load = { mediaPath, joinable: true, buffer: this.decode(mediaPath) };
    this.loads.add(load);
    load.buffer = load.buffer.then((buffer) => {
      // Deleting the path meanwhile drops this load, so a stale decode can't fill the cache.
      if (!this.loads.has(load)) return buffer;
      const existing = this.entries.get(mediaPath);
      if (existing) return existing.buffer;
      this.entries.set(mediaPath, { buffer, bytes: buffer.length * buffer.numberOfChannels * 4 });
      this.trim();
      return buffer;
    }).finally(() => this.loads.delete(load));
    return load;
  }

  private trim() {
    // A clip larger than the whole budget doesn't count towards it. Otherwise one long recording
    // would flush every other clip.
    const counted = (entry: CacheEntry) => entry.bytes <= this.budgetBytes ? entry.bytes : 0;
    let total = 0;
    for (const entry of this.entries.values()) total += counted(entry);
    // The latest clip always stays, whatever its size, so stopping and replaying it is instant.
    let remaining = this.entries.size;
    for (const [mediaPath, entry] of this.entries) {
      remaining -= 1;
      if (remaining === 0) return;
      if (this.playing.has(entry.buffer)) continue;
      if (total <= this.budgetBytes && entry.bytes <= this.budgetBytes) continue;
      this.entries.delete(mediaPath);
      total -= counted(entry);
    }
  }
}
