// Moves boards between the library and .sdboard files, and removes partial
// files when a transfer fails, the app quits or the app crashes.
const fs = require("node:fs/promises");
const { unlinkSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { BoardFileError, readBoardFile, writeBoardFile } = require("./boardFormats.cjs");
const { replaceFile, retryWhileLocked } = require("./librarySaveQueue.cjs");
const { isInsideMediaRoot, storedAudioExtension } = require("./mediaFiles.cjs");

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const JOURNAL_NAME = new RegExp(`^board-transfer-${UUID}\\.json$`);
const EXPORT_NAME = new RegExp(`^sounddeck-export-${UUID}\\.tmp$`);
const MEDIA_NAME = new RegExp(`^${UUID}\\.[a-z0-9]+$`);
// Antivirus can hold a large new file for a while.
const REPLACE_RETRY_MS = 10000;

async function removeFile(file) {
  try {
    await retryWhileLocked(() => fs.unlink(file));
    return true;
  } catch (error) {
    return error.code === "ENOENT";
  }
}

// `root` holds the library and its media. `version1MaxBytes` is for tests.
function createBoardArchive({ root, mediaRoot, libraryFile, version1MaxBytes }) {
  const shutdown = new AbortController();
  const { signal } = shutdown;
  const activeJournals = new Set();

  // The journal lists the files a transfer may leave behind if the app dies.
  // It must be gone before the transfer hands over those files.
  async function transfer(operation) {
    const journalName = `board-transfer-${randomUUID()}.json`;
    const journal = path.join(root, journalName);
    let files = [];
    // Quitting doesn't wait for promises, so cancellation removes files synchronously.
    const removeNow = () => {
      for (const file of files) {
        try { unlinkSync(file); } catch { /* Not created yet, or removed below or at the next start. */ }
      }
    };
    activeJournals.add(journalName);
    signal.addEventListener("abort", removeNow);
    try {
      signal.throwIfAborted();
      return await operation({
        // Calling this again discards the files from the first attempt.
        async begin(created) {
          const removed = await Promise.all(files.map(removeFile));
          if (!removed.every(Boolean)) throw new Error("Couldn't remove partial files");
          files = created;
          // Without a journal a crash can leave files behind, but the transfer still works.
          await fs.writeFile(journal, JSON.stringify(files)).catch(() => {});
          signal.throwIfAborted();
        },
        finish: () => removeFile(journal)
      });
    } catch (error) {
      const removed = await Promise.all(files.map(removeFile));
      if (removed.every(Boolean)) await removeFile(journal);
      if (signal.aborted) return { ok: false, canceled: true };
      if (!(error instanceof BoardFileError)) console.error("Board file transfer failed:", error);
      return { ok: false, reason: error.reason || (error.code === "ENOSPC" ? "disk-full" : "failed") };
    } finally {
      signal.removeEventListener("abort", removeNow);
      activeJournals.delete(journalName);
    }
  }

  // Fresh ids and media files so a restored board never collides with the original.
  async function restoreBoard({ board, extract }, begin) {
    const paths = new Map();
    for (const sound of board.sounds) {
      if (typeof sound?.storedName !== "string" || paths.has(sound.storedName)) continue;
      const ext = storedAudioExtension(sound.storedName, sound.ext);
      const mediaPath = path.join(mediaRoot, `${randomUUID()}${ext}`);
      if (ext && isInsideMediaRoot(mediaRoot, mediaPath)) paths.set(sound.storedName, mediaPath);
    }
    await begin([...paths.values()]);

    const restored = new Set();
    await extract(async (name, copy) => {
      if (!paths.has(name)) return copy(null);
      const output = await fs.open(paths.get(name), "wx");
      try {
        await copy(output);
      } finally {
        await output.close();
      }
      restored.add(name);
    });
    signal.throwIfAborted();
    const sounds = board.sounds.filter((sound) => restored.has(sound?.storedName)).map((sound) => {
      const mediaPath = paths.get(sound.storedName);
      return { ...sound, id: randomUUID(), mediaPath, storedName: path.basename(mediaPath) };
    });
    return { board: { ...board, sounds }, missing: board.sounds.length - sounds.length };
  }

  return {
    exportBoard: (board, filePath) => transfer(async ({ begin, finish }) => {
      const temporary = path.join(path.dirname(filePath), `sounddeck-export-${randomUUID()}.tmp`);
      await begin([temporary]);
      const output = await fs.open(temporary, "wx");
      let missing;
      try {
        missing = await writeBoardFile(output, board, { signal, version1MaxBytes });
      } finally {
        await output.close();
      }
      await replaceFile(temporary, filePath, { signal, retryMs: REPLACE_RETRY_MS });
      await finish();
      return { ok: true, filePath, missing };
    }),

    importBoard: (filePath) => transfer(async ({ begin, finish }) => {
      const input = await fs.open(filePath, "r");
      let restored;
      try {
        const reader = await readBoardFile(input, filePath, { signal });
        restored = await restoreBoard(reader, begin).catch(async (error) => {
          if (!reader.fallback || !(error instanceof BoardFileError)) throw error;
          return restoreBoard(await reader.fallback(), begin);
        });
        if (!await finish()) throw new Error("Couldn't finish the import");
      } finally {
        await input.close();
      }
      // Shutdown can remove the audio while the journal or input is closing.
      signal.throwIfAborted();
      return { ok: true, ...restored };
    }),

    // Removes what a crash left behind. Call once at startup.
    async removeLeftovers() {
      try {
        const journals = (await fs.readdir(root)).filter((name) => JOURNAL_NAME.test(name) && !activeJournals.has(name));
        if (!journals.length) return;
        // The journal is removed before a board can use its files. Check anyway, because audio can't be recovered.
        const library = await fs.readFile(libraryFile, "utf8");
        for (const name of journals) {
          const journal = path.join(root, name);
          const files = await fs.readFile(journal, "utf8").then(JSON.parse).catch(() => []);
          const leftovers = (Array.isArray(files) ? files : []).filter((file) => typeof file === "string" &&
            (EXPORT_NAME.test(path.basename(file)) ||
              MEDIA_NAME.test(path.basename(file)) && isInsideMediaRoot(mediaRoot, file) && !library.includes(path.basename(file))));
          const removed = await Promise.all(leftovers.map(removeFile));
          if (removed.every(Boolean)) await removeFile(journal);
        }
      } catch (error) {
        if (error.code !== "ENOENT") console.warn("Could not remove partial board files:", error);
      }
    },

    cancel: () => shutdown.abort()
  };
}

module.exports = { createBoardArchive };
