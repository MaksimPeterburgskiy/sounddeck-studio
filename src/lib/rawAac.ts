const HEADER_BYTES = 7;
const PIECE_BYTES = 4 * 1024 * 1024;

/**
 * Counts the frames in a raw AAC (ADTS) file, which states no length. Every frame has to start where the
 * last one ended and share its format, because decoders disagree about where to continue after a gap.
 */
export async function countAacFrames(mediaPath: string) {
  const size = await window.sounddeck.getMediaSize(mediaPath);
  let format: number | undefined;
  let frames = 0;
  let at = 0;
  while (at < size) {
    const piece = new Uint8Array(await window.sounddeck.readMediaRange(mediaPath, at, Math.min(size, at + PIECE_BYTES)));
    let next = 0;
    while (next + HEADER_BYTES <= piece.length) {
      const [sync, version, profile, layout, length, rest, blocks] = piece.subarray(next, next + HEADER_BYTES);
      const found = (sync << 24) | (version << 16) | (profile << 8) | (layout & 0xc0);
      const bytes = ((layout & 3) << 11) | (length << 3) | (rest >> 5);
      const valid = sync === 0xff && (version & 0xf6) === 0xf0 && bytes >= HEADER_BYTES && (blocks & 3) === 0;
      if (!valid || found !== (format ??= found)) throw new Error("This AAC file is damaged or unusual.");
      next += bytes;
      frames += 1;
    }
    if (!next) break;
    at += next;
  }
  if (at !== size) throw new Error("This AAC file is cut off.");
  return frames;
}
