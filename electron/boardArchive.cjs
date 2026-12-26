// Reads and writes .sdboard files. Audio is copied in fixed-size chunks so
// memory use doesn't depend on the size of the board.
//
// Version 2 layout, integers are little-endian uint32:
//   "SDBOARD\0" | version | manifest length | manifest (UTF-8 JSON) | crc32 of everything before it
//   then for each manifest.media entry, in order: audio bytes | crc32 of those bytes
// The manifest is { board, media: [{ name, size }] }. `name` matches the
// storedName of one or more sounds, so shared audio is stored once.
//
// Version 1 was one JSON object with base64 audio. It can still be imported.
const fs = require("node:fs/promises");
const { unlinkSync } = require("node:fs");
const { constants: { MAX_STRING_LENGTH } } = require("node:buffer");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { crc32 } = require("node:zlib");
const { replaceFile } = require("./librarySaveQueue.cjs");
const { isInsideMediaRoot, storedAudioExtension } = require("./mediaFiles.cjs");

const MAGIC = Buffer.from("SDBOARD\0");
const VERSION = 2;
const HEADER_BYTES = 16;
const CHECKSUM_BYTES = 4;
const CHUNK_BYTES = 1024 * 1024;

class BoardArchiveError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function uint32(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

async function readExactly(input, position, length) {
  const bytes = Buffer.alloc(length);
  for (let offset = 0; offset < length;) {
    const { bytesRead } = await input.read(bytes, offset, length - offset, position + offset);
    if (!bytesRead) throw new BoardArchiveError("damaged-file");
    offset += bytesRead;
  }
  return bytes;
}

async function copyBytes({ input, position, size, output, buffer, signal }) {
  let checksum = 0;
  for (let copied = 0; copied < size;) {
    signal.throwIfAborted();
    const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, size - copied), position + copied);
    if (!bytesRead) throw new Error("Audio file ended early");
    const chunk = buffer.subarray(0, bytesRead);
    checksum = crc32(chunk, checksum);
    await output.writeFile(chunk);
    copied += bytesRead;
  }
  return checksum;
}

// Only a file that isn't there counts as missing. Any other failure must stop
// the export, or the backup would silently lose a sound the user still has.
async function sourceSize(mediaPath) {
  if (!mediaPath) return null;
  try {
    const stat = await fs.stat(mediaPath);
    return stat.isFile() ? stat.size : null;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

async function writeArchive(output, board, signal) {
  const sources = new Map();
  let missing = 0;
  for (const sound of board?.sounds || []) {
    if (sound.storedName && !sources.has(sound.storedName)) {
      const size = await sourceSize(sound.mediaPath);
      if (size !== null) sources.set(sound.storedName, { mediaPath: sound.mediaPath, size });
    }
    if (!sources.has(sound.storedName)) missing++;
  }

  const media = [...sources].map(([name, { size }]) => ({ name, size }));
  const manifest = Buffer.from(JSON.stringify({ board, media }));
  const header = Buffer.concat([MAGIC, uint32(VERSION), uint32(manifest.length)]);
  await output.writeFile(header);
  await output.writeFile(manifest);
  await output.writeFile(uint32(crc32(manifest, crc32(header))));

  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  for (const { mediaPath, size } of sources.values()) {
    const input = await fs.open(mediaPath, "r");
    try {
      if ((await input.stat()).size !== size) throw new Error("Audio file changed during export");
      await output.writeFile(uint32(await copyBytes({ input, position: 0, size, output, buffer, signal })));
    } finally {
      await input.close();
    }
  }
  return missing;
}

async function readManifest(input, fileSize) {
  if (fileSize < HEADER_BYTES) throw new BoardArchiveError("damaged-file");
  const header = await readExactly(input, 0, HEADER_BYTES);
  const version = header.readUInt32LE(8);
  if (version > VERSION) throw new BoardArchiveError("newer-version");
  const manifestBytes = header.readUInt32LE(12);
  let position = HEADER_BYTES + manifestBytes + CHECKSUM_BYTES;
  if (version !== VERSION || position > fileSize || manifestBytes > MAX_STRING_LENGTH) {
    throw new BoardArchiveError("damaged-file");
  }
  const manifestAndChecksum = await readExactly(input, HEADER_BYTES, manifestBytes + CHECKSUM_BYTES);
  const manifest = manifestAndChecksum.subarray(0, manifestBytes);
  if (crc32(manifest, crc32(header)) !== manifestAndChecksum.readUInt32LE(manifestBytes)) {
    throw new BoardArchiveError("damaged-file");
  }

  let board, entries;
  try {
    ({ board, media: entries } = JSON.parse(manifest.toString("utf8")));
  } catch {
    throw new BoardArchiveError("damaged-file");
  }
  if (!Array.isArray(board?.sounds) || !Array.isArray(entries)) throw new BoardArchiveError("damaged-file");
  const media = new Map();
  for (const entry of entries) {
    const { name, size } = entry || {};
    if (typeof name !== "string" || media.has(name) || !Number.isSafeInteger(size) || size < 0) {
      throw new BoardArchiveError("damaged-file");
    }
    media.set(name, { position, size });
    position += size + CHECKSUM_BYTES;
  }
  // Catches truncated files before any audio is written.
  if (position !== fileSize) throw new BoardArchiveError("damaged-file");
  return { board, media };
}

async function readVersion1(filePath) {
  let payload;
  try {
    payload = JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    // The whole file has to fit in one string, and Node reports that limit differently by size.
    const tooLarge = error instanceof RangeError || ["ERR_STRING_TOO_LONG", "ERR_FS_FILE_TOO_LARGE"].includes(error.code);
    throw new BoardArchiveError(tooLarge ? "file-too-large" : "unreadable-file");
  }
  if (payload?.format !== "sounddeck-board" || !Array.isArray(payload.board?.sounds)) {
    throw new BoardArchiveError("not-a-board-backup");
  }
  const media = Object.entries(payload.media || {}).filter(([, data]) => typeof data === "string");
  return { board: payload.board, media: new Map(media) };
}

async function openArchive(input, filePath, signal) {
  const { size: fileSize } = await input.stat();
  const start = Buffer.alloc(MAGIC.length);
  await input.read(start, 0, start.length, 0);
  if (!start.equals(MAGIC)) {
    const { board, media } = await readVersion1(filePath);
    return { board, media, writeMedia: (data, output) => output.writeFile(Buffer.from(data, "base64")) };
  }
  const { board, media } = await readManifest(input, fileSize);
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  return {
    board,
    media,
    async writeMedia({ position, size }, output) {
      const checksum = await copyBytes({ input, position, size, output, buffer, signal });
      const expected = await readExactly(input, position + size, CHECKSUM_BYTES);
      if (checksum !== expected.readUInt32LE()) throw new BoardArchiveError("damaged-file");
    }
  };
}

// Fresh ids and media files so a restored board never collides with the original.
async function restoreBoard({ board, media, writeMedia }, mediaRoot, created, signal) {
  const restoredPaths = new Map();
  const sounds = [];
  for (const sound of board.sounds) {
    if (!sound || typeof sound !== "object" || !media.has(sound.storedName)) continue;
    let mediaPath = restoredPaths.get(sound.storedName);
    if (!mediaPath) {
      const ext = storedAudioExtension(sound.storedName, sound.ext);
      if (!ext) continue;
      mediaPath = path.join(mediaRoot, `${randomUUID()}${ext}`);
      if (!isInsideMediaRoot(mediaRoot, mediaPath)) continue;
      signal.throwIfAborted();
      created.add(mediaPath);
      const output = await fs.open(mediaPath, "wx");
      try {
        await writeMedia(media.get(sound.storedName), output);
      } finally {
        await output.close();
      }
      restoredPaths.set(sound.storedName, mediaPath);
    }
    sounds.push({ ...sound, id: randomUUID(), mediaPath, storedName: path.basename(mediaPath) });
  }
  signal.throwIfAborted();
  return { board: { ...board, sounds }, missing: board.sounds.length - sounds.length };
}

function createBoardArchive() {
  const shutdown = new AbortController();
  const { signal } = shutdown;

  // Removes every file in `created` if the operation fails. Quitting doesn't
  // wait for promises, so cancellation also removes them synchronously.
  async function withCleanup(operation) {
    const created = new Set();
    const removeNow = () => {
      for (const file of created) {
        try { unlinkSync(file); } catch { /* Not created yet, or removed below. */ }
      }
    };
    signal.addEventListener("abort", removeNow);
    try {
      signal.throwIfAborted();
      return await operation(created);
    } catch (error) {
      await Promise.all([...created].map((file) => fs.unlink(file).catch(() => {})));
      if (signal.aborted) return { ok: false, canceled: true };
      if (!(error instanceof BoardArchiveError)) console.error("Board file transfer failed:", error);
      return { ok: false, reason: error.reason || (error.code === "ENOSPC" ? "disk-full" : "failed") };
    } finally {
      signal.removeEventListener("abort", removeNow);
    }
  }

  return {
    exportBoard: (board, filePath) => withCleanup(async (created) => {
      const temporary = `${filePath}.${randomUUID()}.tmp`;
      created.add(temporary);
      const output = await fs.open(temporary, "wx");
      let missing;
      try {
        missing = await writeArchive(output, board, signal);
      } finally {
        await output.close();
      }
      await replaceFile(temporary, filePath, { signal });
      return { ok: true, filePath, missing };
    }),
    importBoard: (filePath, mediaRoot) => withCleanup(async (created) => {
      const input = await fs.open(filePath, "r");
      try {
        const archive = await openArchive(input, filePath, signal);
        return { ok: true, ...await restoreBoard(archive, mediaRoot, created, signal) };
      } finally {
        await input.close();
      }
    }),
    cancel: () => shutdown.abort()
  };
}

module.exports = { createBoardArchive };
