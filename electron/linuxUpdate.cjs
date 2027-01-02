const { createHash, createPublicKey, randomUUID, verify } = require("node:crypto");
const { closeSync, createWriteStream, fstatSync, readlinkSync, renameSync, rmSync, writeFileSync } = require("node:fs");
// Electron's virtual filesystem treats app.asar as a directory, including
// inside recursive rm. Work on the archive itself when retiring a tree.
const fs = (process.versions.electron ? require("original-fs") : require("node:fs")).promises;
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { execFile } = require("node:child_process");
const extract = require("node:util").promisify(execFile);
const { installedChannel, resolveUpdaterFlags } = require("./updateChannel.cjs");

const launcher = "/usr/bin/sounddeck-studio";
const repo = "MaksimPeterburgskiy/sounddeck-studio";
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-beta\.(0|[1-9]\d{0,8}))?$/;

// The package launcher holds a second lock on the updates directory for the
// lifetime of this process. No Flatpak, unpacked build or secondary can stage.
function takeLaunch() {
  const handoff = process.env.SOUNDDECK_LINUX_UPDATE;
  delete process.env.SOUNDDECK_LINUX_UPDATE;
  if (!handoff || process.env.FLATPAK_ID || !process.getuid() || !process.geteuid()) return;
  try {
    const { root, base, gate, lock } = JSON.parse(handoff);
    if (!root.endsWith("/sounddeck-studio/updates") || readlinkSync(`/proc/self/fd/${lock}`) !== path.join(root, ".lock") ||
        readlinkSync(`/proc/self/fd/${gate}`) !== path.dirname(root) || fstatSync(lock).uid !== process.getuid()) return;
    closeSync(gate); // Electron has now claimed its single-instance lock.
    return { root, base, launcher };
  } catch (error) {
    console.error("Invalid updater launch:", error);
  }
}

function compare(a, b) {
  const parts = (version) => versionPattern.exec(version).slice(1).map(n => n === undefined ? Infinity : Number(n));
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

function selectVersion(releases, current, preference) {
  const flags = resolveUpdaterFlags(preference, current);
  const beta = flags?.allowPrerelease ?? installedChannel(current) === "beta";
  let best;
  for (const release of releases) {
    const version = release.tag_name?.slice(1);
    if (release.draft || !versionPattern.test(version) || release.tag_name !== `v${version}` ||
        release.prerelease !== (installedChannel(version) === "beta") || (!beta && release.prerelease)) continue;
    // The latest stable may predate signed native updates. Keep checking that
    // feed, but don't request files GitHub doesn't list or use an older tag.
    const files = new Set(release.assets?.map(asset => asset.name));
    if (!files.has("linux-update.json") || !files.has("linux-update.json.sig") ||
        !files.has(`sounddeck-studio-${version}-linux-x64.tar.gz`)) continue;
    if (!flags?.allowDowngrade && compare(version, current) <= 0) continue;
    if (!best || compare(version, best) > 0) best = version;
  }
  return best;
}

function verifyManifest(version, bytes, signature, pem) {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ml-dsa-87" || signature.length !== 4627 || !verify(null, bytes, key, signature)) {
    throw new Error("Invalid Linux update signature.");
  }
  const info = JSON.parse(bytes);
  if (info?.schema !== 1 || Object.keys(info).length !== 5 || info.version !== version ||
      info.file !== `sounddeck-studio-${version}-linux-x64.tar.gz` ||
      !Number.isSafeInteger(info.size) || info.size <= 0 || info.size > 512 * 1024 ** 2 ||
      typeof info.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(info.sha256)) {
    throw new Error("Invalid Linux update metadata.");
  }
  return info;
}

async function responseBody(url, signal, timeout = 30000) {
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
  if (!response.ok || !response.body) throw new Error(`Linux update request failed (HTTP ${response.status}).`);
  return response.body;
}

async function bytes(url, signal, limit) {
  const chunks = [];
  for await (const chunk of await responseBody(url, signal)) {
    if ((limit -= chunk.length) < 0) throw new Error("Oversized update response.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function download(url, info, destination, signal, progress) {
  const hash = createHash("sha256");
  let received = 0;
  let last = -1;
  const body = await responseBody(url, signal, 30 * 60 * 1000);
  await pipeline(body, async function* (source) {
    for await (const chunk of source) {
      received += chunk.length;
      if (received > info.size) throw new Error("Oversized Linux update.");
      hash.update(chunk);
      const percent = Math.floor(100 * received / info.size);
      if (percent !== last) {
        last = percent;
        progress(percent);
      }
      yield chunk;
    }
  }, createWriteStream(destination, { flags: "wx", mode: 0o600 }), { signal });
  if (received !== info.size || hash.digest("hex") !== info.sha256) throw new Error("Invalid Linux update payload.");
}

function createLinuxUpdater({ root, base, current, publicKey, extractor, send }) {
  const pending = path.join(root, "pending");
  const failed = path.join(root, "failed");
  const active = path.join(root, "current");
  let rejected;
  let ready;
  let running;
  let preference;

  // Called only after the primary renderer has loaded its library and signalled readiness.
  async function confirm() {
    try {
      const trial = JSON.parse(await fs.readFile(failed, "utf8"));
      if (trial.base === base) {
        if (trial.version === current && path.dirname(process.execPath) === path.join(root, current)) {
          await fs.rename(failed, active);
        } else {
          rejected = trial.sha256;
        }
      }
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    for (const entry of await fs.readdir(root)) {
      if (entry.startsWith(".stage-") || (versionPattern.test(entry) && path.join(root, entry) !== path.dirname(process.execPath))) {
        await fs.rm(path.join(root, entry), { recursive: true, force: true });
      }
    }
  }

  async function checkRelease(run) {
    const { signal } = run.controller;
    const beta = (preference || installedChannel(current)) === "beta";
    const url = `https://api.github.com/repos/${repo}/releases${beta ? "?per_page=20" : "/latest"}`;
    const result = JSON.parse(await bytes(url, signal, 4 * 1024 ** 2));
    const version = selectVersion(beta ? result : [result], current, preference);
    signal.throwIfAborted();
    if (!version) {
      if (ready) discard();
      return { state: "up-to-date" };
    }
    // A periodic check must not re-open a dismissed Later prompt.
    if (ready === version) return;
    const assets = `https://github.com/${repo}/releases/download/v${version}/`;
    const manifest = assets + "linux-update.json";
    const data = await bytes(manifest, signal, 4096);
    const signature = await bytes(manifest + ".sig", signal, 4627);
    const info = verifyManifest(version, data, signature, publicKey);
    if (!run.manual && rejected === info.sha256) throw new Error("This Linux update failed to start.");

    const stage = await fs.mkdtemp(path.join(root, ".stage-"));
    try {
      const archive = path.join(stage, "archive");
      const tree = path.join(stage, "app");
      await download(assets + info.file, info, archive, signal, percent => {
        // Keep the existing offer usable until the replacement is committed.
        if (!signal.aborted && !ready) send({ state: "downloading", version, percent });
      });
      await extract("/usr/bin/python3", ["-I", extractor, archive, tree], { signal });
      signal.throwIfAborted();
      const marker = path.join(stage, "pending");
      writeFileSync(marker, JSON.stringify({ base, version, from: current, channel: preference, sha256: info.sha256 }), { mode: 0o600, flush: true });
      renameSync(tree, path.join(root, version));
      renameSync(marker, pending);
      const previous = ready;
      ready = version;
      if (previous) retire(previous);
      return { state: "ready", version };
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
  }

  function check(manual = false) {
    if (ready && manual) send({ state: "ready", version: ready });
    if (running) {
      running.manual ||= manual;
      return running.promise;
    }
    const run = { controller: new AbortController(), manual };
    running = run;
    send({ state: "checking" });
    run.promise = checkRelease(run).then(status => {
      if (status && !run.controller.signal.aborted) send(status);
    }).catch(error => {
      if (run.controller.signal.aborted) return;
      console.error("Linux update failed:", error);
      send({ state: "error", message: error.message });
    }).finally(() => {
      if (running === run) running = null;
    });
    return run.promise;
  }

  function discard() {
    const version = ready;
    ready = null;
    rmSync(pending, { force: true });
    retire(version);
  }

  function retire(version) {
    // Move out of the way synchronously before starting a new download.
    const old = path.join(root, ".stage-" + randomUUID());
    renameSync(path.join(root, version), old);
    void fs.rm(old, { recursive: true, force: true }).catch(console.error);
  }

  function setChannel(channel) {
    running?.controller.abort();
    running = null;
    preference = channel;
    if (ready) {
      send({ state: "up-to-date" });
      discard();
    }
    return check();
  }

  return { confirm, check, setChannel, canInstall: () => Boolean(ready), stop: () => running?.controller.abort() };
}

module.exports = { takeLaunch, createLinuxUpdater, selectVersion, verifyManifest };
