export function playheadKeyframes(start: number, end: number, duration: number): Keyframe[] {
  const at = (sec: number) => `translateX(${Math.min(100, (sec / duration) * 100)}%)`;
  const frames: Keyframe[] = [{ transform: at(start) }];
  // A permanent cut can shorten the waveform while the original voice is still playing.
  // Reach the edge at the original speed, then stay there until the voice ends or loops.
  if (start < duration && duration < end) {
    frames.push({ transform: at(duration), offset: (duration - start) / (end - start) });
  }
  frames.push({ transform: at(end) });
  return frames;
}
