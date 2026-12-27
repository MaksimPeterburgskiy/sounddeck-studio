// URL audio import: runs yt-dlp as cancellable jobs and publishes the audio
// they download. Kept out of main.cjs so it can be tested without Electron.
const path = require("node:path");
const { constants } = require("node:fs");

const WORK_PREFIX = "sounddeck-ytdlp-";
// Downloads are staged inside the media folder, so publishing one is a rename.
const STAGING_PREFIX = ".download-";
const PROGRESS_TAG = "sounddeck-progress";

// No overall deadline: a transfer may take hours as long as bytes keep coming.
// yt-dlp gives each connection 20 s to answer. 45 s without a new byte lets a
// frozen connection time out and its replacement use the full 20 s as well,
// but not the ten reconnects yt-dlp would otherwise go through.
const TRANSFER_STALL_MS = 45000;
// Starting yt-dlp and resolving a page have no byte counts and can be quiet
// for a while on a slow machine. This only ends a process that is truly stuck.
const SETUP_STALL_MS = 5 * 60 * 1000;
// A terminated process normally closes at once. Never wait on it forever.
const TERMINATE_GRACE_MS = 5000;
const DRAIN_TIMEOUT_MS = 3000;
// Windows refuses to move or delete a file while a virus scanner, the search
// indexer or an exiting process still has it open. That usually clears soon.
const FILE_LOCK_CODES = ["EBUSY", "EPERM", "EACCES"];
const FILE_LOCK_RETRY_MS = 1000;
// Removal happens after the import has reported its result. If something still
// holds a file, try again soon, later in this session, on quit and at next
// launch. Quitting waits only for the short delays.
const REMOVE_AGAIN_MS = [100, 200, 400, 800, 5000, 30000, 2 * 60 * 1000, 10 * 60 * 1000];
const QUIT_RETRY_MS = 1000;
// Marks a folder whose job is over, so the next launch need not wait for it
// to look abandoned.
const FINISHED_MARKER = ".finished";
// Leave recent, unmarked folders alone in case another instance owns them.
const ABANDONED_AFTER_MS = 60 * 60 * 1000;
const SLEEP_DETECT_MS = 5000;

// Calls onStall when yt-dlp's output shows no progress for too long.
function createStallWatch(onStall, { setupMs = SETUP_STALL_MS, transferMs = TRANSFER_STALL_MS } = {}) {
  let limit = setupMs;
  let furthestByte = 0;
  let previousBytes = 0;
  let remainingMs = 0;
  let finished = false;
  let timer;
  let dueAt;
  const restart = (delay = limit) => {
    clearTimeout(timer);
    dueAt = Date.now() + delay;
    timer = setTimeout(() => {
      // Firing late means the computer slept. Let yt-dlp reconnect first.
      if (Date.now() - dueAt > SLEEP_DETECT_MS) restart();
      else onStall();
    }, delay);
  };
  restart();
  return {
    line(text) {
      if (text.startsWith(`${PROGRESS_TAG} finished `)) {
        // Post-processing after a finished transfer reports no progress.
        finished = true;
        furthestByte = 0;
        previousBytes = 0;
        clearTimeout(timer);
        return;
      }
      if (text.startsWith(`${PROGRESS_TAG} downloading `)) {
        const bytes = Number(text.split(" ")[2]);
        if (!Number.isFinite(bytes) || bytes === previousBytes) return;
        finished = false;
        limit = transferMs;
        if (bytes > furthestByte) {
          furthestByte = bytes;
          restart();
        } else if (bytes < previousBytes) {
          // The server ignored Range. Don't give every replay of the same
          // prefix another 45 s, but let a slow restart catch up while it
          // keeps advancing. Preserve the time left when the replay began.
          remainingMs = dueAt - Date.now();
        } else {
          restart(remainingMs);
        }
        previousBytes = bytes;
        return;
      }
      if (/Downloading \d+ format\(s\)/.test(text)) {
        // A single feed URL can start another transfer after a finished one.
        finished = false;
        limit = transferMs;
      }
      if (finished || furthestByte || /\bRetrying\b/.test(text)) return;
      // Some sites make yt-dlp wait before the transfer may start.
      restart(limit + (Number(/Sleeping ([\d.]+) seconds/.exec(text)?.[1]) || 0) * 1000);
    },
    stop: () => clearTimeout(timer)
  };
}

function createUrlImporter({
  fs,
  spawn,
  tmpdir,
  mediaRoot,
  candidates,
  startFailureGuidance = "",
  detached = false,
  terminate,
  trackChild = () => undefined,
  isShuttingDown = () => false,
  prepare = async () => undefined,
  importFiles,
  isAudioFile,
  isUrl,
  stallLimits,
  terminateGraceMs = TERMINATE_GRACE_MS,
  removeAgainMs = REMOVE_AGAIN_MS,
  platform = process.platform,
  uid = process.getuid?.()
}) {
  const controllers = new Map();
  const active = new Set();
  const cleanups = new Set();
  let stopWaiting;
  const quitting = new Promise((resolve) => { stopWaiting = resolve; });

  function throwIfStopped(signal) {
    if (isShuttingDown()) throw new Error("Download canceled because SoundDeck Studio is shutting down.");
    signal.throwIfAborted();
  }

  // Settles once yt-dlp has exited. A terminated process that won't exit is
  // given up on after a grace period.
  function runYtDlp(args, { cwd, scratchDir, signal }) {
    const commands = candidates(args);
    return new Promise((resolve, reject) => {
      let index = 0;
      const failures = [];

      const tryNext = () => {
        try {
          throwIfStopped(signal);
        } catch (error) {
          reject(error);
          return;
        }
        const candidate = commands[index++];
        if (!candidate) {
          reject(new Error(`yt-dlp could not be started. ${startFailureGuidance} Tried: ${failures.join("; ")}`));
          return;
        }

        let child;
        try {
          child = spawn(candidate.command, candidate.args, {
            cwd,
            // The standalone yt-dlp unpacks itself into the temp folder and
            // can't clean up when it is killed, so keep that inside the job.
            env: { ...candidate.env, TMPDIR: scratchDir, TEMP: scratchDir, TMP: scratchDir },
            windowsHide: true,
            shell: false,
            detached
          });
        } catch (error) {
          failures.push(`${candidate.command}: ${error?.message || error}`);
          tryNext();
          return;
        }

        const output = { stdout: "", stderr: "" };
        let candidateFinished = false;
        let stopError = null;
        let graceTimer;

        const finish = (settle) => {
          if (candidateFinished) return;
          candidateFinished = true;
          watch.stop();
          clearTimeout(graceTimer);
          signal.removeEventListener("abort", onAbort);
          if (!stopError) {
            try {
              throwIfStopped(signal);
            } catch (error) {
              stopError = error;
            }
          }
          if (stopError) reject(stopError);
          else settle();
        };
        const stop = (error) => {
          if (stopError || candidateFinished) return;
          stopError = error;
          terminate(child);
          if (child.exitCode != null || child.signalCode != null) {
            finish();
            return;
          }
          graceTimer = setTimeout(() => {
            // The tree kill had no effect, so at least end yt-dlp itself.
            try {
              child.kill();
            } catch {
              // It may have exited in the meantime.
            }
            finish();
          }, terminateGraceMs);
        };
        const onAbort = () => stop(signal.reason);
        const watch = createStallWatch(
          () => stop(new Error("The source stopped sending data.")),
          stallLimits
        );
        signal.addEventListener("abort", onAbort, { once: true });

        for (const name of ["stdout", "stderr"]) {
          let partial = "";
          child[name]?.on("data", (chunk) => {
            if (candidateFinished) return;
            const lines = (partial + chunk).split(/\r\n|\r|\n/);
            partial = lines.pop();
            for (const line of lines) {
              if (!line) continue;
              watch.line(line);
              if (!line.startsWith(PROGRESS_TAG)) output[name] += `${line}\n`;
            }
          });
          child[name]?.on("end", () => { output[name] += partial; });
        }
        child.on("error", (error) => finish(() => {
          failures.push(`${candidate.command}: ${error.message}`);
          if (["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) tryNext();
          else reject(new Error(`${candidate.command} could not be started: ${error.message}`));
        }));
        // Once stopped there is no output left to wait for, and another
        // process can keep the pipes open after yt-dlp itself is gone.
        child.on("exit", (code) => {
          if (stopError || isShuttingDown()) return finish();
          // After a crash a helper can still hold the output pipes open.
          // The detached process group outlives its leader, so end it now
          // and let close deliver the downloader's error.
          if (detached && code !== 0) terminate(child);
        });
        child.on("close", (code) => finish(() => {
          if (code === 0) {
            resolve();
            return;
          }
          const text = (output.stderr || output.stdout).trim();
          const reason = text || `exited with code ${code}`;
          failures.push(`${candidate.command}: ${reason}`);
          if (code === -4058 || /No module named yt_dlp|unsupported version of Python/i.test(text)) tryNext();
          else reject(new Error(`${candidate.command} ${reason}`));
        }));
        trackChild(child);
      };

      tryNext();
    });
  }

  async function listFilesRecursive(root) {
    const entries = await fs.readdir(root, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      const fullPath = path.join(root, entry.name);
      if (entry.isDirectory()) files.push(...await listFilesRecursive(fullPath));
      else if (entry.isFile()) files.push(fullPath);
    }
    return files;
  }

  async function removeWithRetries(target) {
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rm(target, { recursive: true, force: true });
        return;
      } catch (error) {
        await fs.writeFile(path.join(target, FINISHED_MARKER), "").catch(() => undefined);
        const delay = removeAgainMs[attempt];
        const short = delay <= QUIT_RETRY_MS;
        if (delay === undefined || (isShuttingDown() && !short)) {
          console.warn(`Could not remove temporary download files at ${target}:`, error);
          return;
        }
        let timer;
        const waited = new Promise((resolve) => { timer = setTimeout(resolve, delay); });
        await (short ? waited : Promise.race([waited, quitting]));
        clearTimeout(timer);
      }
    }
  }

  // Neither the job's result nor the next import waits for this.
  function removeInBackground(getTargets, after = Promise.resolve()) {
    const cleanup = after.catch(() => undefined)
      .then(() => Promise.all(getTargets().filter(Boolean).map(removeWithRetries)))
      .finally(() => cleanups.delete(cleanup));
    cleanups.add(cleanup);
  }

  // Rejects as soon as the job is canceled, even if the work can't be stopped.
  function untilCanceled(work, signal) {
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  async function renameWhenUnlocked(source, dest, signal) {
    const retryUntil = Date.now() + FILE_LOCK_RETRY_MS;
    for (let backoff = 10; ; backoff = Math.min(backoff * 2, 200)) {
      try {
        await fs.rename(source, dest);
        return;
      } catch (error) {
        if (platform !== "win32" || !FILE_LOCK_CODES.includes(error.code) || Date.now() + backoff > retryUntil) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, backoff));
      throwIfStopped(signal);
    }
  }

  // Moves a finished download into the library. When a rename isn't possible
  // (the folders are on different volumes, or the file stays locked) it copies
  // instead, and the job's cleanup removes the source.
  async function publishFile(source, dest, signal) {
    if (await fs.lstat(dest).then(() => true, () => false)) throw new Error("The library already has this file.");
    try {
      await renameWhenUnlocked(source, dest, signal);
    } catch {
      throwIfStopped(signal);
      try {
        await fs.copyFile(source, dest, constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code !== "EEXIST") removeInBackground(() => [dest]);
        throw error;
      }
    }
  }

  async function importUrl(url, signal) {
    const failed = (reason, extra) => [{ ok: false, sourceUrl: url, sourcePath: url, reason, ...extra }];
    if (!isUrl(url)) return failed("Enter an HTTP or HTTPS URL.");

    const published = [];
    let publishing;
    let succeeded = false;
    let scratchDir = "";
    let downloadDir = "";
    try {
      throwIfStopped(signal);
      scratchDir = await fs.mkdtemp(path.join(tmpdir(), WORK_PREFIX));
      downloadDir = await fs.mkdtemp(path.join(mediaRoot(), STAGING_PREFIX));
      await runYtDlp([
        "--no-playlist",
        // The stall watch needs this output even if a user's yt-dlp config
        // turns it off.
        "--no-quiet", "--progress", "--newline",
        // yt-dlp can grow its read buffer to 4 MiB. After a sudden slowdown,
        // filling it can take longer than the stall timeout. Report each block
        // so the watchdog knows how far the first attempt actually got.
        "--no-resize-buffer", "--buffer-size", "32K", "--progress-delta", "0",
        "--progress-template", `download:${PROGRESS_TAG} %(progress.status)s %(progress.downloaded_bytes)s`,
        "--format", "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best",
        // Keep feed entries with the same truncated title separate. yt-dlp
        // counts the five-digit directory and slash, plus 80 title characters.
        "--output", "%(autonumber)05d/%(title).180B.%(ext)s", "--trim-filenames", "86",
        url
      ], { cwd: downloadDir, scratchDir, signal });
      const downloaded = (await listFilesRecursive(downloadDir)).filter(isAudioFile);
      if (!downloaded.length) return failed("No supported audio found at this URL.");
      publishing = importFiles(downloaded, async (source, dest) => {
        throwIfStopped(signal);
        await publishFile(source, dest, signal);
        published.push(dest);
      });
      const imported = await untilCanceled(publishing, signal);
      throwIfStopped(signal);
      succeeded = true;
      return imported.map((result) => ({ ...result, sourceUrl: url }));
    } catch (error) {
      return failed(error?.message || "Download failed.", signal.aborted ? { canceled: true } : undefined);
    } finally {
      // A stopped job adds nothing to the library, even if it was publishing.
      removeInBackground(() => [...(succeeded ? [] : published), downloadDir, scratchDir], publishing);
    }
  }

  async function runJob(urls, signal) {
    await prepare();
    const results = [];
    for (const url of urls) results.push(...await importUrl(url, signal));
    return results;
  }

  // One call is one job. Passing an id lets cancel() stop it.
  function download(urls, id) {
    const controller = new AbortController();
    if (id) controllers.set(id, controller);
    const requested = Array.isArray(urls) ? urls.map((url) => String(url).trim()).filter(Boolean) : [];
    const job = runJob(requested, controller.signal).finally(() => {
      active.delete(job);
      if (controllers.get(id) === controller) controllers.delete(id);
    });
    active.add(job);
    return job;
  }

  function cancel(id) {
    const controller = controllers.get(id);
    controller?.abort(new Error("Import canceled."));
    return { ok: Boolean(controller) };
  }

  // For quitting: lets stopped jobs remove their files. Returns null when idle.
  function drain(timeoutMs = DRAIN_TIMEOUT_MS) {
    if (!active.size && !cleanups.size) return null;
    stopWaiting();
    const settle = async () => {
      while (active.size || cleanups.size) await Promise.allSettled([...active, ...cleanups]);
    };
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); });
    return Promise.race([settle(), timeout]).finally(() => clearTimeout(timer));
  }

  async function isAbandoned(dir, now) {
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) return false;
    if (await fs.lstat(path.join(dir, FINISHED_MARKER)).then(() => true, () => false)) return true;
    const files = await Promise.all((await listFilesRecursive(dir)).map((file) => fs.lstat(file)));
    return [stat, ...files].every((entry) => now - Math.max(entry.mtimeMs, entry.ctimeMs) > ABANDONED_AFTER_MS);
  }

  // Removes job folders left behind by a crash or a forced shutdown.
  async function reclaimAbandoned(now = Date.now()) {
    for (const [root, prefix] of [[tmpdir(), WORK_PREFIX], [mediaRoot(), STAGING_PREFIX]]) {
      try {
        for (const name of await fs.readdir(root)) {
          if (!name.startsWith(prefix)) continue;
          const dir = path.join(root, name);
          if (await isAbandoned(dir, now).catch(() => false)) removeInBackground(() => [dir]);
        }
      } catch {
        // Best effort: the next launch tries again.
      }
    }
  }

  return { download, cancel, drain, reclaimAbandoned };
}

module.exports = { createUrlImporter, createStallWatch };
