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
  const block = Math.max(1, Math.floor(data.length / buckets));
  const peaks: number[] = [];
  for (let i = 0; i < buckets; i += 1) {
    let sum = 0;
    const start = i * block;
    for (let j = 0; j < block && start + j < data.length; j += 1) {
      sum += Math.abs(data[start + j]);
    }
    peaks.push(Math.min(1, Math.sqrt(sum / block) * 2.4));
  }
  byBucketCount.set(buckets, peaks);
  return peaks.slice();
}

export function fitPeaks(peaks: number[], max = 48) {
  if (peaks.length <= max) return peaks;
  return Array.from({ length: max }, (_, i) => {
    const start = Math.floor((i * peaks.length) / max);
    const end = Math.floor(((i + 1) * peaks.length) / max);
    return Math.max(...peaks.slice(start, end));
  });
}
