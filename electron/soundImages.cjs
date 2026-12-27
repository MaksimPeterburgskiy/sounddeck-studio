// Keeps sound images in files so library.json only holds a short reference.
//
// A file is named after the SHA-256 of its bytes and never changes, so storing
// an image twice or repeating an interrupted migration is harmless. The library
// refers to it by file URL, which SoundDeck 0.1.27 and earlier also display.
// Images that can't be moved stay in the library as data URLs, which always work.
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { pathToFileURL } = require("node:url");

const DATA_URL = "data:image/png;base64,";
const FILE_NAME = /^[0-9a-f]{64}\.png$/;
const UNUSED_NAME = /^[0-9a-f]{64}\.png\.unused$/;
const UNUSED_DAYS = 30;
const CONCURRENCY = 8;

function decode(image) {
  if (typeof image !== "string" || !image.startsWith(DATA_URL)) return null;
  const text = image.slice(DATA_URL.length);
  const bytes = Buffer.from(text, "base64");
  // Node skips invalid characters. Only move images that read back unchanged.
  return bytes.length && bytes.toString("base64") === text ? bytes : null;
}

function fileName(image) {
  if (typeof image !== "string" || !image.startsWith("file:")) return null;
  const name = image.slice(image.lastIndexOf("/") + 1);
  return FILE_NAME.test(name) ? name : null;
}

async function mapSounds(sounds, convert) {
  const result = [...sounds];
  let next = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < result.length) {
      const index = next++;
      const sound = result[index];
      if (!sound?.image) continue;
      const image = await convert(sound.image);
      if (image !== sound.image) result[index] = { ...sound, image };
    }
  }));
  return result;
}

function createSoundImages(root, { budgetMs = 2000 } = {}) {
  const baseUrl = `${pathToFileURL(root).href}/`;
  const stored = new Set();
  let warned = false;

  async function writeImage(bytes) {
    const name = `${createHash("sha256").update(bytes).digest("hex")}.png`;
    const file = path.join(root, name);
    stored.add(name);
    // An earlier write may have been cut short, so compare instead of trusting the name.
    const existing = await fs.readFile(file).catch(() => null);
    if (!existing?.equals(bytes)) await fs.writeFile(file, bytes, { flush: true });
    return baseUrl + name;
  }

  // Resolves to a file URL, or to the image itself if it can't be stored.
  async function store(image) {
    const bytes = decode(image);
    if (!bytes) return image;
    try {
      await fs.mkdir(root, { recursive: true });
      return await writeImage(bytes);
    } catch (error) {
      if (!warned) console.warn("Could not store a sound image, so it stays in the library:", error);
      warned = true;
      return image;
    }
  }

  // Resolves to a data URL, or null if the file is missing.
  async function read(image) {
    const name = fileName(image);
    if (!name) return typeof image === "string" && image.startsWith("data:") ? image : null;
    // Always read from our folder, whatever folder the URL names.
    const bytes = await fs.readFile(path.join(root, name)).catch(() => null);
    return bytes && DATA_URL + bytes.toString("base64");
  }

  // Moves inline images to files. Stops at the time budget so a slow disk can't
  // hold up the app. The rest stay inline and move the next time.
  async function storeAll(sounds) {
    const deadline = Date.now() + budgetMs;
    const pending = new Map();
    return mapSounds(sounds, (image) => {
      const name = fileName(image);
      // The library may have moved, for example to another user folder.
      if (name) return baseUrl + name;
      if (Date.now() > deadline) return image;
      if (!pending.has(image)) pending.set(image, store(image));
      return pending.get(image);
    });
  }

  // For exports. A missing image is left out, since its URL means nothing elsewhere.
  const inlineAll = (sounds) => mapSounds(sounds, async (image) => fileName(image) ? await read(image) ?? undefined : image);

  async function mapLibrary(library, convert) {
    if (!Array.isArray(library?.boards)) return library;
    const lists = library.boards.map((board) => Array.isArray(board?.sounds) ? board.sounds : []);
    const converted = await convert(lists.flat());
    let start = 0;
    return { ...library, boards: library.boards.map((board, index) => {
      const sounds = converted.slice(start, start += lists[index].length);
      return lists[index].length ? { ...board, sounds } : board;
    }) };
  }

  // For the dev server, whose pages can't load file URLs.
  const inlineLibrary = (library) => mapLibrary(library, (sounds) => mapSounds(sounds, async (image) => await read(image) ?? image));

  // Keeps one copy of the library from before its images moved.
  async function backUp(libraryFile) {
    const backup = path.join(path.dirname(libraryFile), "library.before-image-files.json");
    if (await fs.access(backup).then(() => true, () => false)) return;
    // A fixed name, so a copy that was cut short is overwritten next time.
    await fs.copyFile(libraryFile, `${backup}.tmp`);
    await fs.rename(`${backup}.tmp`, backup);
  }

  async function migrate(library, libraryFile) {
    if (!Array.isArray(library?.boards)) return library;
    const inline = library.boards.some((board) => Array.isArray(board?.sounds) && board.sounds.some((sound) => decode(sound?.image)));
    try {
      if (inline) await backUp(libraryFile);
    } catch (error) {
      console.warn("Could not back up the library, so its images stay inline:", error);
      return library;
    }
    return mapLibrary(library, storeAll);
  }

  // Sets aside files the library no longer uses and deletes them a month later,
  // so an older copy of library.json can still find its images.
  async function removeUnused(library) {
    if (!Array.isArray(library?.boards)) return;
    const used = new Set(library.boards.flatMap((board) => Array.isArray(board?.sounds) ? board.sounds.map((sound) => fileName(sound?.image)) : []));
    const cutoff = Date.now() - UNUSED_DAYS * 24 * 60 * 60 * 1000;
    for (const name of await fs.readdir(root).catch(() => [])) {
      const file = path.join(root, name);
      try {
        // The library in use may already refer to images stored since it was read.
        if (FILE_NAME.test(name) && !used.has(name) && !stored.has(name)) {
          const now = new Date();
          await fs.utimes(file, now, now);
          await fs.rename(file, `${file}.unused`);
        } else if (UNUSED_NAME.test(name)) {
          const original = file.slice(0, -".unused".length);
          if (used.has(path.basename(original))) await fs.rename(file, original);
          else if ((await fs.stat(file)).mtimeMs < cutoff) await fs.unlink(file);
        }
      } catch {
        // Locked, or already gone. The next start tries again.
      }
    }
  }

  return { store, read, storeAll, inlineAll, inlineLibrary, migrate, removeUnused };
}

module.exports = { createSoundImages };
