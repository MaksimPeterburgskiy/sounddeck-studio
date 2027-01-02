import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import linux from "./linuxUpdate.cjs";

const { selectVersion, verifyManifest, createLinuxUpdater } = linux;
const version = "0.1.30-beta.10";
const file = v => `sounddeck-studio-${v}-linux-x64.tar.gz`;
const release = v => ({
  tag_name: "v" + v, prerelease: v.includes("-"),
  assets: [file(v), "linux-update.json", "linux-update.json.sig"].map(name => ({ name }))
});

it("orders betas numerically, accepts a newer final and only downgrades on explicit stable from beta", () => {
  const releases = ["0.1.29", "0.1.30-beta.9", version].map(release);
  expect(selectVersion(releases, "0.1.29", null)).toBeUndefined();
  expect(selectVersion(releases, "0.1.29", "beta")).toBe(version);
  expect(selectVersion(releases, "0.1.30-beta.9", null)).toBe(version);
  expect(selectVersion(releases, version, null)).toBeUndefined();
  expect(selectVersion(releases, version, "stable")).toBe("0.1.29");
  expect(selectVersion(releases, "0.1.30", "stable")).toBeUndefined();
  releases.push(release("0.1.30"), { ...release("0.1.31"), draft: true }, release("0.2.0-rc.1"));
  expect(selectVersion(releases, version, "beta")).toBe("0.1.30");
});

describe.runIf(process.platform === "linux")("signed native updates", () => {
  const keys = generateKeyPairSync("ml-dsa-87");
  const publicKey = keys.publicKey.export({ format: "pem", type: "spki" });
  const signature = data => sign(null, data, keys.privateKey);
  const extractor = fileURLToPath(new URL("../packaging/linux/extract-update.py", import.meta.url));
  let temp, server;

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    server?.close();
    server?.closeAllConnections();
    if (temp) await rm(temp, { recursive: true, force: true });
  });

  it("authenticates the exact bytes, algorithm, tag, file, digest and size", () => {
    const info = { schema: 1, version, file: file(version), size: 1, sha256: "a".repeat(64) };
    const data = Buffer.from(JSON.stringify(info) + "\n");
    const sig = signature(data);
    expect(verifyManifest(version, data, sig, publicKey)).toEqual(info);
    expect(() => verifyManifest(version, data.subarray(0, -1), sig, publicKey)).toThrow(/signature/);
    expect(() => verifyManifest(version, data, sig.subarray(1), publicKey)).toThrow(/signature/);
    const wrongKey = generateKeyPairSync("ml-dsa-87").publicKey.export({ format: "pem", type: "spki" });
    expect(() => verifyManifest(version, data, sig, wrongKey)).toThrow(/signature/);
    for (const change of [{ schema: 2 }, { version: "1.0.0" }, { file: "../app" }, { size: 0 }, { size: 2 ** 30 },
      { sha256: "A".repeat(64) }, { extra: true }]) {
      const invalid = Buffer.from(JSON.stringify({ ...info, ...change }));
      expect(() => verifyManifest(version, invalid, signature(invalid), publicKey)).toThrow(/metadata/);
    }
  });

  async function fixture() {
    temp = await mkdtemp(path.join(tmpdir(), "linux-update-"));
    const root = path.join(temp, "updates");
    const app = path.join(temp, "usr/lib/sounddeck-studio");
    await mkdir(path.join(app, "resources/native-tools"), { recursive: true });
    await mkdir(path.join(temp, "usr/bin"));
    await symlink("../lib/sounddeck-studio/sounddeck-studio", path.join(temp, "usr/bin/sounddeck-studio"));
    await mkdir(root);
    for (const name of ["sounddeck-studio", "extract-update.py", "chrome-sandbox", "chrome_crashpad_handler", "resources/app.asar", "resources/native-tools/yt-dlp"]) {
      await writeFile(path.join(app, name), "fixture");
      await chmod(path.join(app, name), 0o4777);
    }
    const pack = () => execFileSync("tar", ["czf", "-", "usr"], { cwd: temp });
    const payload = pack();
    const info = { schema: 1, version, file: file(version), size: payload.length, sha256: createHash("sha256").update(payload).digest("hex") };
    const data = Buffer.from(JSON.stringify(info));
    const paths = [];
    const responses = new Map([
      ["releases?per_page=20", JSON.stringify([release(version)])],
      ["latest", JSON.stringify({ ...release("0.1.29"), assets: [] })],
      ["linux-update.json", data],
      ["linux-update.json.sig", signature(data)],
      [info.file, payload]
    ]);
    server = createServer((req, res) => {
      paths.push(req.url);
      const response = responses.get(path.basename(req.url));
      if (typeof response === "function") return response(res);
      if (!response) res.writeHead(404);
      res.end(response);
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const request = globalThis.fetch;
    vi.stubGlobal("fetch", (url, init) => {
      const { pathname, search } = new URL(url);
      return request(`http://127.0.0.1:${server.address().port}${pathname}${search}`, init);
    });
    const statuses = [];
    const updater = createLinuxUpdater({ root, base: "0.1.29-1", current: "0.1.30-beta.9", publicKey, extractor, send: s => statuses.push(s) });
    return { updater, statuses, paths, responses, payload, root, app, pack };
  }

  it("coalesces checks, strips privileges, atomically stages and retracts an obsolete offer", async () => {
    const { root, updater, statuses, paths } = await fixture();
    const partial = path.join(root, ".stage-leftover");
    await mkdir(partial);
    await updater.confirm();
    await Promise.all([updater.setChannel(null), updater.check(true)]);
    expect(paths).toHaveLength(4);
    expect(paths.at(-1)).toBe(`/MaksimPeterburgskiy/sounddeck-studio/releases/download/v${version}/${file(version)}`);
    expect(statuses.at(-1)).toEqual({ state: "ready", version });
    expect(updater.canInstall()).toBe(true);
    expect(JSON.parse(await readFile(path.join(root, "pending")))).toMatchObject({ version, channel: null, from: "0.1.30-beta.9" });
    expect((await stat(path.join(root, version, "sounddeck-studio"))).mode & 0o7777).toBe(0o700);
    expect((await stat(path.join(root, version, "resources/app.asar"))).mode & 0o7777).toBe(0o600);
    expect(await readdir(root)).toEqual([version, "pending"]);
    await updater.setChannel("stable");
    expect(updater.canInstall()).toBe(false);
    expect(statuses.at(-1)).toEqual({ state: "up-to-date" });
    expect(paths.slice(4)).toEqual(["/repos/MaksimPeterburgskiy/sounddeck-studio/releases/latest"]);
    await expect(readFile(path.join(root, "pending"))).rejects.toThrow(/ENOENT/);
  });

  it("respects Later and keeps a verified update when fetching a replacement fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { root, updater, responses, statuses } = await fixture();
    await updater.setChannel("beta");
    const pending = await readFile(path.join(root, "pending"), "utf8");
    await updater.check();
    expect(statuses.filter(s => s.state === "ready")).toHaveLength(1);
    responses.set("releases?per_page=20", JSON.stringify([release("0.1.31"), release(version)]));
    responses.set("linux-update.json", res => res.writeHead(503).end());
    await updater.check();
    expect(statuses.at(-1).state).toBe("error");
    expect(updater.canInstall()).toBe(true);
    expect(await readFile(path.join(root, "pending"), "utf8")).toBe(pending);
    await stat(path.join(root, version, "sounddeck-studio"));
  });

  it("cancels a partial transfer and waits for a signed stable instead of requesting missing assets", async () => {
    const { root, updater, statuses, paths, responses } = await fixture();
    const started = Promise.withResolvers();
    responses.set(file(version), res => { res.write("partial"); started.resolve(); });
    const beta = updater.setChannel("beta");
    await started.promise;
    await Promise.all([beta, updater.setChannel("stable")]);
    expect(paths).toHaveLength(5);
    expect(statuses.at(-1).state).toBe("up-to-date");
    expect(await readdir(root)).toEqual([]);
  });

  it("rejects truncated, oversized or changed downloads and never automatically retries a failed trial", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { root, updater, responses, payload, paths, statuses } = await fixture();
    await writeFile(path.join(root, "failed"), JSON.stringify({ base: "0.1.29-1", sha256: createHash("sha256").update(payload).digest("hex") }));
    await updater.confirm();
    await updater.setChannel(null);
    expect(paths).toHaveLength(3);
    for (const bad of [payload.subarray(1), Buffer.concat([payload, payload]), Buffer.alloc(payload.length)]) {
      responses.set(file(version), bad);
      await updater.check(true);
      expect(statuses.at(-1).state).toBe("error");
      expect(await readdir(root)).toEqual(["failed"]);
    }
    responses.set(file(version), payload);
    // A manual retry can arrive while the periodic check is still in flight.
    await Promise.all([updater.check(), updater.check(true)]);
    expect(updater.canInstall()).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("tries a pending tree once even if a child outlives the failed app", async () => {
    temp = await mkdtemp(path.join(tmpdir(), "sounddeck-launch-"));
    const bin = path.join(temp, "usr/bin/sounddeck-studio");
    const root = path.join(temp, "sounddeck-studio/updates");
    const env = { HOME: temp, XDG_DATA_HOME: temp };
    const launch = () => execFileSync(bin, ["--sounddeck-startup"], { env, encoding: "utf8", timeout: 3000 }).trim();
    const script = await readFile(new URL("../packaging/linux/sounddeck-studio", import.meta.url), "utf8");
    await mkdir(path.dirname(bin), { recursive: true });
    await writeFile(bin, script.replaceAll("@VERSION@", "1.0.0").replaceAll("@RELEASE@", "1"), { mode: 0o700 });
    const system = path.join(temp, "usr/lib/sounddeck-studio");
    await mkdir(system, { recursive: true });
    await writeFile(path.join(system, "sounddeck-studio"), '#!/bin/sh\necho "system $1"', { mode: 0o700 });
    await mkdir(path.dirname(root), { mode: 0o700 });
    await mkdir(path.join(root, "1.0.1"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(root, "1.0.1/sounddeck-studio"), `#!/usr/bin/python3 -I
import json, os, subprocess
os.close(json.loads(os.environ["SOUNDDECK_LINUX_UPDATE"])["gate"])
print(subprocess.Popen(["/bin/sleep", "10"], close_fds=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).pid)
`, { mode: 0o700 });
    const pending = { base: "1.0.0-1", version: "1.0.1", from: "1.0.0", channel: null };
    for (const change of [{ base: "1.0.0-2" }, { channel: "beta" }]) {
      await writeFile(path.join(root, "pending"), JSON.stringify({ ...pending, ...change }));
      expect(launch()).toBe("system --sounddeck-startup");
      expect(await readdir(root)).not.toContain("pending");
    }
    await mkdir(path.join(root, "1.0.2"));
    await writeFile(path.join(root, "1.0.2/sounddeck-studio"), "#!/bin/sh\necho restored", { mode: 0o700 });
    await writeFile(path.join(root, "current"), JSON.stringify({ ...pending, version: "1.0.2" }));
    await writeFile(path.join(root, "pending"), JSON.stringify({ ...pending, from: "1.0.2" }));
    const child = Number(launch());
    try {
      expect(child).toBeGreaterThan(1);
      expect(await readdir(root)).toContain("failed");
      expect(launch()).toBe("restored");
    } finally {
      if (child > 1) process.kill(child, "SIGTERM");
    }
  });

  it("never extracts links or traverses a parent inside the application tree", async () => {
    const { app, pack } = await fixture();
    await symlink("../../escape", path.join(app, "link"));
    const archive = path.join(temp, "unsafe.tar.gz");
    await writeFile(archive, pack());
    const unpack = () => execFileSync("/usr/bin/python3", ["-I", extractor, archive, path.join(temp, "tree")], { stdio: "pipe" });
    expect(unpack).toThrow(/Invalid update file/);
    await rm(path.join(temp, "tree"), { recursive: true });
    await writeFile(archive, execFileSync("tar", ["czf", "-", "--transform=s|/sounddeck-studio$|/../escape|", "usr/lib/sounddeck-studio/sounddeck-studio"], { cwd: temp }));
    expect(unpack).toThrow(/Invalid update path/);
  });
});
