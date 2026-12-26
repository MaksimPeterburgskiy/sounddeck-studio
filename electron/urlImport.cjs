// URL audio import: runs yt-dlp as cancellable jobs and publishes the audio
// they download. Kept out of main.cjs so it can be tested without Electron.
const path = require("node:path");
const { constants } = require("node:fs");

const WORK_PREFIX = "sounddeck-ytdlp-";
// Downloads are staged inside the media folder, so publishing one is a rename.
const STAGING_PREFIX = ".download-";
const PROGRESS_TAG = "sounddeck-progress";

// Per-connection limit for a server that sends nothing at all. yt-dlp's own
// default is 20 s. Any received data restarts it.
const SOCKET_TIMEOUT_SECONDS = 10;
// No overall deadline: a transfer may take hours as long as bytes keep coming.
// 30 s without a new byte leaves room for two reconnects after a dropped or
// frozen connection, instead of yt-dlp's ten.
const TRANSFER_STALL_MS = 30000;
// Starting yt-dlp and resolving a page have no byte counts and can be quiet
// for a while on a slow machine, so they get a longer limit.
const SETUP_STALL_MS = 120000;
// A terminated process normally closes at once. Never wait on it forever.
const TERMINATE_GRACE_MS = 5000;
const DRAIN_TIMEOUT_MS = 3000;
// Every live job either writes to its folder or is stopped as stalled well
// within this time, including jobs owned by another running copy of the app.
const ABANDONED_AFTER_MS = 60 * 60 * 1000;

// Calls onStall when yt-dlp's output shows no progress for too long.
function createStallWatch(onStall, { setupMs = SETUP_STALL_MS, transferMs = TRANSFER_STALL_MS } = {}) {
  let limit = setupMs;
  let lastProgress = "";
  let finished = false;
  let timer;
  const restart = (extraMs = 0) => {
    clearTimeout(timer);
    timer = setTimeout(onStall, limit + extraMs);
  };
  restart();
  return {
    line(text) {
      if (text.startsWith(PROGRESS_TAG)) {
        if (text === lastProgress) return;
        lastProgress = text;
        finished = !text.includes(" downloading ");
        limit = transferMs;
        // Post-processing after a finished transfer reports no progress.
        if (finished) clearTimeout(timer);
        else restart();
        return;
      }
      // Reconnecting is not progress until it delivers new bytes.
      if (finished || /\bRetrying\b/.test(text)) return;
      if (/Downloading \d+ format\(s\)/.test(text)) limit = transferMs;
      // Some sites make yt-dlp wait before the transfer may start.
      restart((Number(/Sleeping ([\d.]+) seconds/.exec(text)?.[1]) || 0) * 1000);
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
  uid = process.getuid?.()
}) {
  const controllers = new Map();
  const active = new Set();

  function throwIfStopped(signal) {
    if (isShuttingDown()) throw new Error("Download canceled because SoundDeck Studio is shutting down.");
    signal.throwIfAborted();
  }

  // Settles once yt-dlp has exited, so the caller can remove the files it was
  // writing. A terminated process that won't close is given up on after a grace
  // period.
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
          graceTimer = setTimeout(() => finish(), TERMINATE_GRACE_MS);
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

  async function removeDir(dir) {
    if (!dir) return;
    try {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      console.warn(`Could not remove temporary download folder ${dir}:`, error);
    }
  }

  // Moves a finished download into the library. When a rename isn't possible
  // (the folders are on different volumes, or a virus scanner still holds the
  // file) it copies instead, and the job's cleanup removes the source.
  async function publishFile(source, dest) {
    if (await fs.lstat(dest).then(() => true, () => false)) throw new Error("The library already has this file.");
    try {
      await fs.rename(source, dest);
    } catch {
      try {
        await fs.copyFile(source, dest, constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code !== "EEXIST") await fs.rm(dest, { force: true });
        throw error;
      }
    }
  }

  async function importUrl(url, signal) {
    const failed = (reason, extra) => [{ ok: false, sourceUrl: url, sourcePath: url, reason, ...extra }];
    if (!isUrl(url)) return failed("Enter an HTTP or HTTPS URL.");

    const published = [];
    let scratchDir = "";
    let downloadDir = "";
    try {
      throwIfStopped(signal);
      scratchDir = await fs.mkdtemp(path.join(tmpdir(), WORK_PREFIX));
      downloadDir = await fs.mkdtemp(path.join(mediaRoot(), STAGING_PREFIX));
      await runYtDlp([
        "--no-playlist",
        "--socket-timeout", String(SOCKET_TIMEOUT_SECONDS),
        // The stall watch needs this output even if a user's yt-dlp config
        // turns it off.
        "--no-quiet", "--progress", "--newline",
        "--progress-template", `download:${PROGRESS_TAG} %(progress.status)s %(progress.downloaded_bytes)s`,
        "--format", "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best",
        // The library keeps 80 characters of a title. Trimming here too keeps
        // the longer staging path within the Windows path limit.
        "--output", "%(title).180B.%(ext)s", "--trim-filenames", "80",
        url
      ], { cwd: downloadDir, scratchDir, signal });
      const downloaded = (await listFilesRecursive(downloadDir)).filter(isAudioFile);
      if (!downloaded.length) return failed("No supported audio found at this URL.");
      const imported = await importFiles(downloaded, async (source, dest) => {
        throwIfStopped(signal);
        await publishFile(source, dest);
        published.push(dest);
      });
      throwIfStopped(signal);
      return imported.map((result) => ({ ...result, sourceUrl: url }));
    } catch (error) {
      // A stopped job adds nothing to the library, even if it was publishing.
      await Promise.all(published.map((file) => fs.rm(file, { force: true }).catch(() => undefined)));
      return failed(error?.message || "Download failed.", signal.aborted ? { canceled: true } : undefined);
    } finally {
      await Promise.all([removeDir(downloadDir), removeDir(scratchDir)]);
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

  // Lets stopped jobs finish removing their files. Returns null when idle.
  function drain(timeoutMs = DRAIN_TIMEOUT_MS) {
    if (!active.size) return null;
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); });
    return Promise.race([Promise.allSettled([...active]), timeout]).finally(() => clearTimeout(timer));
  }

  async function isAbandoned(dir, now) {
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) return false;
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
          if (await isAbandoned(dir, now).catch(() => false)) await removeDir(dir);
        }
      } catch {
        // Best effort: the next launch tries again.
      }
    }
  }

  return { download, cancel, drain, reclaimAbandoned };
}

module.exports = { createUrlImporter, createStallWatch };
