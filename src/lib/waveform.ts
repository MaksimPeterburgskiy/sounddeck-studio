// Decoded clips are replaced with new buffers when their audio changes.
const waveformCache = new WeakMap<AudioBuffer, Map<number, number[]>>();

export function makeWaveform(buffer: AudioBuffer, buckets = 48) {
  let byBucketCount = waveformCache.get(buffer);
  if (!byBucketCount) {
    byBucketCount = new Map();
    waveformCache.set(buffer, byBucketCount);
  }
  const cached = byBucketCount.get(buckets);
  if (cached) return cached.slice();

  const data = buffer.getChannelData(0);
  const waveform = createWaveform(data.length, buckets);
  waveform.add(data);
  const peaks = waveform.peaks;
  byBucketCount.set(buckets, peaks);
  return peaks.slice();
}

export function createWaveform(length: number, buckets = 48) {
  const block = Math.max(1, Math.floor(length / buckets));
  const sums = Array<number>(buckets).fill(0);
  let offset = 0;
  return {
    add(data: Float32Array) {
      let i = 0;
      while (i < data.length && offset < buckets * block) {
        const bucket = Math.floor(offset / block);
        const count = Math.min(data.length - i, block - offset % block);
        let sum = sums[bucket];
        const end = i + count;
        for (; i < end; i++) sum += Math.abs(data[i]);
        sums[bucket] = sum;
        offset += count;
      }
    },
    get peaks() {
      return sums.map((sum) => barHeight(sum / block));
    }
  };
}

export function fitPeaks(peaks: number[], max = 48) {
  if (peaks.length <= max) return peaks;
  return Array.from({ length: max }, (_, i) => {
    const start = Math.floor((i * peaks.length) / max);
    const end = Math.floor(((i + 1) * peaks.length) / max);
    return Math.max(...peaks.slice(start, end));
  });
}

/** How tall to draw a stretch of audio, from its average level. */
export function barHeight(level: number) {
  return Math.min(1, Math.sqrt(level) * 2.4);
}
