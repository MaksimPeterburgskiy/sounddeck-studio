const fs = require("node:fs/promises");
const { renameSync } = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

// Retries while a Windows antivirus or indexer briefly holds a lock.
async function retryWhileLocked(operation, { platform = process.platform, signal, retryMs = 1000 } = {}) {
  const retryUntil = Date.now() + retryMs;
  let backoff = 10;
  for (;;) {
    // No async gap between checking ownership and starting the operation,
    // including retries.
    signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      const delay = Math.min(backoff, retryUntil - Date.now());
      if (platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error.code) || delay <= 0) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
      backoff = Math.min(backoff + 10, 100);
    }
  }
}

function replaceFile(temporary, file, { replace = renameSync, ...options }) {
  return retryWhileLocked(() => replace(temporary, file), options);
}

function createAtomicLibrarySave(file, { fileSystem = fs, replace = renameSync, platform = process.platform } = {}) {
  return async (library, signal) => {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await fileSystem.mkdir(path.dirname(file), { recursive: true });
      signal.throwIfAborted();
      await writeLibrarySnapshot(fileSystem, temporary, library, signal);
      await replaceFile(temporary, file, { replace, platform, signal });
      return { ok: true };
    } finally {
      // Cleanup must not hold the save queue if the filesystem is stalled.
      void fileSystem.unlink(temporary).catch(() => {});
    }
  };
}

// Encode only the snapshot that made it through coalescing, after the
// asynchronous directory creation and cancellation check.
function writeLibrarySnapshot(fileSystem, temporary, library, signal) {
  return fileSystem.writeFile(temporary, JSON.stringify(library), { flag: "wx", signal });
}

function createLibrarySaveQueue({ load, save, timeoutMs = 60000 }) {
  let queue = Promise.resolve();
  let pendingSave;

  function enqueue(operation) {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }

  return {
    load(snapshot) {
      // A read is a barrier: later saves must not replace snapshots ahead of it.
      pendingSave = undefined;
      return enqueue(() => load(snapshot));
    },
    save(library) {
      if (pendingSave) {
        pendingSave.library = library;
        return pendingSave.result;
      }
      const batch = { library };
      pendingSave = batch;
      batch.result = enqueue(async () => {
        if (pendingSave === batch) pendingSave = undefined;
        // All callers in this batch wait for the newest cumulative snapshot.
        const controller = new AbortController();
        let timer;
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error("Library save timed out");
            controller.abort(error);
            reject(error);
          }, timeoutMs);
          timer.unref?.();
        });
        try {
          return await Promise.race([save(batch.library, controller.signal), timeout]);
        } finally {
          clearTimeout(timer);
        }
      });
      return batch.result;
    }
  };
}

module.exports = { createLibrarySaveQueue, createAtomicLibrarySave, replaceFile, retryWhileLocked };
