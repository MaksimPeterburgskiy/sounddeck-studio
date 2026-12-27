// Keeps sound images in files so library.json only holds a short reference.
//
// A file is named after the SHA-256 of its bytes and never changes, so storing
// an image twice or repeating an interrupted migration is harmless. The library
// refers to it by file URL, which SoundDeck 0.1.27 and earlier also display.
// Images that can't be moved stay in the library as data URLs, which always work.
// Any other reference, such as a web address or a network path in a shared board,
// is dropped so that showing a sound never opens it.
const fs = require("node:fs/promises");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { pathToFileURL } = require("node:url");

const DATA_URL = "data:image/png;base64,";
const FILE_NAME = /^[0-9a-f]{64}\.png$/;
const UNUSED_NAME = /^[0-9a-f]{64}\.png\.unused$/;
const UNUSED_DAYS = 30;
const CONCURRENCY = 8;
const CACHED_IMAGES = 128;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

const isPng = (bytes) => bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
const isInline = (image) => typeof image === "string" && image.startsWith("data:image/");
const nameFor = (bytes) => `${createHash("sha256").update(bytes).digest("hex")}.png`;

function decode(image) {
  if (typeof image !== "string" || !image.startsWith(DATA_URL)) return null;
  const text = image.slice(DATA_URL.length);
  const bytes = Buffer.from(text, "base64");
  // Node skips invalid characters. Only move images that read back unchanged.
  return isPng(bytes) && bytes.toString("base64") === text ? bytes : null;
}

// The name of a stored image. Only the name is ever used, never the folder in the URL.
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

function createSoundImages(root, { budgetMs = 2000, onAvailable = () => {} } = {}) {
  const baseUrl = `${pathToFileURL(root).href}/`;
  const stored = new Set();
  const cache = new Map();
  let warned = false;

  async function writeImage(bytes) {
    const name = nameFor(bytes);
    const file = path.join(root, name);
    stored.add(name);
    // An earlier write may have been cut short, so compare instead of trusting the name.
    const existing = await fs.readFile(file).catch(() => null);
    if (!existing?.equals(bytes)) await fs.writeFile(file, bytes, { flush: true });
    onAvailable(baseUrl + name);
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

  // A damaged or replaced file no longer matches its name.
  const encode = (name, bytes) => isPng(bytes) && nameFor(bytes) === name ? DATA_URL + bytes.toString("base64") : null;

  // For external controls, which ask for the same few images again and again.
  // Returns a data URL, or null if there is no such image. A name always means
  // the same bytes, so a cached image can't go stale. Reading a small file
  // directly is several times faster than queueing it, and happens once.
  function read(image) {
    const name = fileName(image);
    if (!name) return isInline(image) ? image : null;
    let data = cache.get(name);
    try {
      data ??= encode(name, readFileSync(path.join(root, name)));
    } catch {
      return null;
    }
    if (!data) return null;
    cache.delete(name);
    cache.set(name, data);
    if (cache.size > CACHED_IMAGES) cache.delete(cache.keys().next().value);
    return data;
  }

  // Moves inline images to files. Stops at the time budget so a slow disk can't
  // hold up the app. The rest stay inline and move the next time.
  async function storeAll(sounds, budget = budgetMs) {
    const deadline = Date.now() + budget;
    const pending = new Map();
    return mapSounds(sounds, (image) => {
      const name = fileName(image);
      // The library may have moved, for example to another user folder.
      if (name) return baseUrl + name;
      if (!isInline(image)) return undefined;
      if (Date.now() > deadline) return image;
      if (!pending.has(image)) pending.set(image, store(image));
      return pending.get(image);
    });
  }

  async function inline(image) {
    const name = fileName(image);
    if (!name) return isInline(image) ? image : undefined;
    const bytes = await fs.readFile(path.join(root, name)).catch(() => null);
    return bytes ? encode(name, bytes) ?? undefined : undefined;
  }

  // For exports. A missing image is left out, since its URL means nothing elsewhere.
  const inlineAll = (sounds) => mapSounds(sounds, inline);

  async function importAll(sounds, useFiles) {
    // Older versions can export file URLs after a downgrade. The original
    // board may have been deleted and its images set aside since then.
    await restoreUsed({ boards: [{ sounds }] });
    return useFiles ? storeAll(sounds) : inlineAll(sounds);
  }

  async function mapLibrary(library, convert) {
    if (!Array.isArray(library?.boards)) return library;
    const lists = library.boards.map((board) => Array.isArray(board?.sounds) ? board.sounds : []);
    const sounds = lists.flat();
    const converted = await convert(sounds);
    // The same object means nothing changed, so there is nothing to save.
    if (converted.every((sound, index) => sound === sounds[index])) return library;
    let start = 0;
    return { ...library, boards: library.boards.map((board, index) => {
      const own = converted.slice(start, start += lists[index].length);
      return own.length ? { ...board, sounds: own } : board;
    }) };
  }

  // For the dev server, whose pages can't load file URLs.
  const inlineLibrary = (library) => mapLibrary(library, (sounds) => mapSounds(sounds, async (image) => {
    const name = fileName(image);
    return await inline(image) ?? (name ? baseUrl + name : undefined);
  }));

  // Keeps one copy of the library from before its images moved. It holds every
  // image itself and is never deleted, so it can always be put back by hand.
  let backupInProgress;
  async function backUp(libraryFile) {
    const backup = path.join(path.dirname(libraryFile), "library.before-image-files.json");
    if (await fs.access(backup).then(() => true, () => false)) return;
    // A fixed name, so a copy that was cut short is overwritten next time.
    await fs.copyFile(libraryFile, `${backup}.tmp`);
    await fs.rename(`${backup}.tmp`, backup);
  }

  // Resolves to the same object if no reference changed.
  async function migrate(library, libraryFile) {
    if (!Array.isArray(library?.boards)) return library;
    const changes = (image) => image && !fileName(image) && (!isInline(image) || decode(image));
    try {
      if (library.boards.some((board) => Array.isArray(board?.sounds) && board.sounds.some((sound) => changes(sound?.image)))) {
        // A reload can overlap the first copy. Neither load should save moved
        // references until the one shared backup is complete.
        backupInProgress ??= backUp(libraryFile).finally(() => { backupInProgress = undefined; });
        await backupInProgress;
      }
    } catch (error) {
      console.warn("Could not back up the library, so its images stay inline:", error);
      return mapLibrary(library, (sounds) => storeAll(sounds, -1));
    }
    return mapLibrary(library, (sounds) => storeAll(sounds));
  }

  const usedNames = (library) => new Set(library.boards.flatMap((board) => Array.isArray(board?.sounds) ? board.sounds.map((sound) => fileName(sound?.image)) : []));

  // Brings back set-aside files the library uses again, such as after an older
  // copy of library.json returns. Must finish before anything loads the images.
  async function restoreUsed(library) {
    if (!Array.isArray(library?.boards)) return;
    const used = usedNames(library);
    used.delete(null);
    if (!used.size) return;
    const files = new Set(await fs.readdir(root).catch(() => []));
    for (const name of files) {
      const original = name.slice(0, -".unused".length);
      if (!UNUSED_NAME.test(name) || !used.has(original)) continue;
      try {
        // Never replace a freshly picked image with a damaged older copy.
        if (files.has(original) && !encode(original, await fs.readFile(path.join(root, name)))) continue;
        await fs.rename(path.join(root, name), path.join(root, original));
        onAvailable(baseUrl + original);
      } catch {
        // A locked file stays aside until the next start.
      }
    }
  }

  // Sets aside files the library no longer uses and deletes them a month later,
  // so an older copy of library.json can still find its images.
  async function removeUnused(library) {
    if (!Array.isArray(library?.boards)) return;
    const used = usedNames(library);
    const cutoff = Date.now() - UNUSED_DAYS * 24 * 60 * 60 * 1000;
    for (const name of await fs.readdir(root).catch(() => [])) {
      const file = path.join(root, name);
      try {
        // The library in use may already refer to images stored since it was read.
        if (FILE_NAME.test(name) && !used.has(name) && !stored.has(name)) {
          const now = new Date();
          await fs.utimes(file, now, now);
          await fs.rename(file, `${file}.unused`);
        } else if (UNUSED_NAME.test(name) && !used.has(name.slice(0, -".unused".length)) && (await fs.stat(file)).mtimeMs < cutoff) {
          await fs.unlink(file);
        }
      } catch {
        // Locked, or already gone. The next start tries again.
      }
    }
  }

  return { store, read, storeAll, importAll, inlineAll, inlineLibrary, migrate, restoreUsed, removeUnused };
}

module.exports = { createSoundImages };
