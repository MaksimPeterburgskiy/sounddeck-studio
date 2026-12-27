export function makeWaveform(buffer: AudioBuffer, buckets = 48) {
  const data = buffer.getChannelData(0);
  const block = Math.max(1, Math.floor(data.length / buckets));
  const peaks: number[] = [];
  for (let i = 0; i < buckets; i += 1) {
    let sum = 0;
    const start = i * block;
    for (let j = 0; j < block && start + j < data.length; j += 1) {
      sum += Math.abs(data[start + j]);
    }
    peaks.push(barHeight(sum / block));
  }
  return peaks;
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
