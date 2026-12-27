import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import mediaFiles from "./mediaFiles.cjs";
import urlImport from "./urlImport.cjs";

const { createUrlImporter, createStallWatch } = urlImport;

let root;
let temp;
let library;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "sounddeck-url-test-"));
  temp = path.join(root, "temp");
  library = path.join(root, "media");
  await fs.mkdir(temp);
  await fs.mkdir(library);
});

afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(root, { recursive: true, force: true });
});

// A yt-dlp stand-in: `run` gets the child and its working folder.
function setup(run, options = {}) {
  const children = [];
  const terminate = vi.fn((child) => queueMicrotask(() => child.emit("close", null)));
  const importer = createUrlImporter({
    fs,
    tmpdir: () => temp,
    mediaRoot: () => library,
    candidates: (args) => [{ command: "yt-dlp", args, env: {} }],
    spawn: (_command, args, { cwd, env }) => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(), cwd, env, url: args.at(-1)
      });
      children.push(child);
      queueMicrotask(() => run(child));
      return child;
    },
    terminate,
    importFiles: async (files, storeFile) => {
      const results = [];
      for (const [index, file] of files.entries()) {
        const mediaPath = path.join(library, `${results.length}-${index}-${path.basename(file)}`);
        try {
          await storeFile(file, mediaPath);
          results.push({ ok: true, mediaPath });
        } catch (error) {
          results.push({ ok: false, reason: error.message });
        }
      }
      return results;
    },
    isAudioFile: (file) => file.endsWith(".wav"),
    isUrl: mediaFiles.isHttpUrl,
    ...options
  });
  return { importer, children, terminate };
}

async function finishDownload(child, name = "clip.wav") {
  await fs.writeFile(path.join(child.cwd, name), "audio");
  child.emit("close", 0);
}

const partialDownload = (child) => fs.writeFile(path.join(child.cwd, "clip.wav.part"), "aud");

describe("createUrlImporter", () => {
  it("publishes the download, reports its URL and leaves no job files", async () => {
    const { importer } = setup(finishDownload);
    const results = await importer.download(["https://example.com/a", "file:///etc/passwd"], "job");

    expect(results).toEqual([
      { ok: true, mediaPath: expect.any(String), sourceUrl: "https://example.com/a" },
      expect.objectContaining({ ok: false, sourceUrl: "file:///etc/passwd" })
    ]);
    await importer.drain();
    expect(await fs.readFile(results[0].mediaPath, "utf8")).toBe("audio");
    expect(await fs.readdir(library)).toHaveLength(1);
    expect(await fs.readdir(temp)).toEqual([]);
  });

  it("cancels one job without affecting the next one", async () => {
    const { importer, children, terminate } = setup((child) => (
      child.url.endsWith("stalled") ? partialDownload(child) : finishDownload(child)
    ));
    const stalled = importer.download(["https://example.com/stalled"], "stalled");
    await vi.waitFor(async () => expect(await fs.readdir(children[0].cwd)).toEqual(["clip.wav.part"]));

    expect(importer.cancel("other")).toEqual({ ok: false });
    expect(importer.cancel("stalled")).toEqual({ ok: true });
    expect(await stalled).toEqual([
      expect.objectContaining({ ok: false, canceled: true, sourceUrl: "https://example.com/stalled" })
    ]);
    expect(terminate).toHaveBeenCalledExactlyOnceWith(children[0]);
    await importer.drain();
    expect(await fs.readdir(temp)).toEqual([]);
    expect(await fs.readdir(library)).toEqual([]);

    expect(await importer.download(["https://example.com/next"], "next")).toEqual([
      expect.objectContaining({ ok: true, sourceUrl: "https://example.com/next" })
    ]);
  });

  it("takes back files a canceled job had already published", async () => {
    const { importer } = setup(async (child) => {
      await fs.writeFile(path.join(child.cwd, "1.wav"), "one");
      await finishDownload(child, "2.wav");
    }, {
      importFiles: async (files, storeFile) => {
        await storeFile(files[0], path.join(library, "1.wav"));
        importer.cancel("job");
        await storeFile(files[1], path.join(library, "2.wav")).catch(() => undefined);
        return [{ ok: true }, { ok: false }];
      }
    });

    expect(await importer.download(["https://example.com/a"], "job")).toEqual([
      expect.objectContaining({ ok: false, canceled: true })
    ]);
    await importer.drain();
    expect(await fs.readdir(library)).toEqual([]);
  });

  it("moves the download into the library without copying it", async () => {
    let inode;
    const copyFile = vi.fn();
    const { importer } = setup(async (child) => {
      await fs.writeFile(path.join(child.cwd, "clip.wav"), "audio");
      inode = (await fs.stat(path.join(child.cwd, "clip.wav"))).ino;
      child.emit("close", 0);
    }, { fs: { ...fs, copyFile } });
    const [result] = await importer.download(["https://example.com/a"], "job");

    expect(copyFile).not.toHaveBeenCalled();
    expect((await fs.stat(result.mediaPath)).ino).toBe(inode);
  });

  it("copies when the library is on another volume and never overwrites", async () => {
    const rename = vi.fn(async () => { throw Object.assign(new Error("cross-device link"), { code: "EXDEV" }); });
    const { importer } = setup(finishDownload, { fs: { ...fs, rename } });
    const [result] = await importer.download(["https://example.com/a"], "job");
    await importer.drain();
    expect(await fs.readFile(result.mediaPath, "utf8")).toBe("audio");
    expect(await fs.readdir(library)).toEqual([path.basename(result.mediaPath)]);

    await fs.writeFile(result.mediaPath, "existing");
    expect(await importer.download(["https://example.com/a"], "job")).toEqual([expect.objectContaining({ ok: false })]);
    expect(await fs.readFile(result.mediaPath, "utf8")).toBe("existing");
  });

  it("waits out a short Windows file lock instead of copying", async () => {
    let locks = 2;
    const copyFile = vi.fn();
    const rename = async (source, dest) => {
      if (locks-- > 0) throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
      await fs.rename(source, dest);
    };
    const { importer } = setup(finishDownload, { platform: "win32", fs: { ...fs, rename, copyFile } });
    const [result] = await importer.download(["https://example.com/a"], "job");
    expect(await fs.readFile(result.mediaPath, "utf8")).toBe("audio");
    expect(copyFile).not.toHaveBeenCalled();
  });

  it("copies a file that stays locked, unless the job is canceled first", async () => {
    const rename = vi.fn(async () => { throw Object.assign(new Error("not permitted"), { code: "EPERM" }); });
    const { importer } = setup((child) => finishDownload(child, `${child.url.at(-1)}.wav`), { platform: "win32", fs: { ...fs, rename } });
    const [result] = await importer.download(["https://example.com/a"], "job");
    expect(await fs.readFile(result.mediaPath, "utf8")).toBe("audio");

    rename.mockClear();
    const canceled = importer.download(["https://example.com/b"], "job");
    await vi.waitFor(() => expect(rename).toHaveBeenCalled());
    importer.cancel("job");
    expect(await canceled).toEqual([expect.objectContaining({ ok: false, canceled: true })]);
    await importer.drain();
    expect(await fs.readdir(library)).toEqual([path.basename(result.mediaPath)]);
  });

  it("removes a partial copy when publishing fails", async () => {
    const { importer } = setup(finishDownload, { fs: {
      ...fs,
      rename: async () => { throw Object.assign(new Error("cross-device link"), { code: "EXDEV" }); },
      copyFile: async (_source, dest) => {
        await fs.writeFile(dest, "au");
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
    } });
    expect(await importer.download(["https://example.com/a"], "job")).toEqual([
      expect.objectContaining({ ok: false, reason: "no space left on device" })
    ]);
    await importer.drain();
    expect(await fs.readdir(library)).toEqual([]);
  });

  it("stops a download that stalls and says why", async () => {
    const { importer, terminate } = setup(partialDownload, { stallLimits: { setupMs: 20, transferMs: 20 } });
    const [result] = await importer.download(["https://example.com/a"], "job");

    expect(result).toMatchObject({ ok: false, reason: "The source stopped sending data." });
    expect(result.canceled).toBeUndefined();
    expect(terminate).toHaveBeenCalledTimes(1);
    await importer.drain();
    expect(await fs.readdir(temp)).toEqual([]);
  });

  it("ends yt-dlp directly and moves on when killing its process tree has no effect", async () => {
    const { importer, children } = setup((child) => { child.kill = vi.fn(); }, {
      terminate: vi.fn(), terminateGraceMs: 20
    });
    const job = importer.download(["https://example.com/a"], "job");
    await vi.waitFor(() => expect(children[0]?.kill).toBeDefined());
    importer.cancel("job");
    expect(await job).toEqual([expect.objectContaining({ ok: false, canceled: true })]);
    expect(children[0].kill).toHaveBeenCalledTimes(1);
    await importer.drain();
    expect(await fs.readdir(temp)).toEqual([]);
  });

  it("finishes a cancel when yt-dlp exits, even if its output stays open", async () => {
    const { importer, children } = setup(partialDownload, {
      terminate: (child) => queueMicrotask(() => child.emit("exit", null)), terminateGraceMs: 60000
    });
    const job = importer.download(["https://example.com/a"], "job");
    await vi.waitFor(async () => expect(await fs.readdir(children[0].cwd)).toEqual(["clip.wav.part"]));
    importer.cancel("job");
    expect(await job).toEqual([expect.objectContaining({ ok: false, canceled: true })]);
  });

  it("stops helpers holding the pipes open after a detached downloader crashes", async () => {
    const { importer, terminate } = setup((child) => {
      child.stderr.emit("data", "downloader crashed\n");
      child.emit("exit", 1);
    }, { detached: true, stallLimits: { setupMs: 100 } });
    const [result] = await importer.download(["https://example.com/a"], "job");
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("downloader crashed") });
    expect(terminate).toHaveBeenCalledOnce();
    await importer.drain();
    expect(await fs.readdir(temp)).toEqual([]);
  });

  it("cancels while a copy is still running and removes the copy afterwards", async () => {
    let finishCopy;
    const { importer } = setup(finishDownload, { fs: {
      ...fs,
      rename: async () => { throw Object.assign(new Error("cross-device link"), { code: "EXDEV" }); },
      copyFile: async (source, dest) => {
        await new Promise((resolve) => { finishCopy = resolve; });
        await fs.copyFile(source, dest);
      }
    } });
    const job = importer.download(["https://example.com/a"], "job");
    await vi.waitFor(() => expect(finishCopy).toBeTypeOf("function"));
    importer.cancel("job");
    expect(await job).toEqual([expect.objectContaining({ ok: false, canceled: true })]);

    finishCopy();
    await importer.drain();
    expect(await fs.readdir(library)).toEqual([]);
  });

  describe("when another program holds a job file", () => {
    function holdFiles() {
      const lock = { held: true };
      const rm = async (target, options) => {
        if (lock.held) throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
        await fs.rm(target, options);
      };
      return { lock, fs: { ...fs, rm } };
    }

    it("reports the cancel and runs the next import without waiting, then cleans up", async () => {
      const { lock, fs: lockedFs } = holdFiles();
      const { importer, children } = setup((child) => (
        child.url.endsWith("stalled") ? partialDownload(child) : finishDownload(child)
      ), { fs: lockedFs, removeAgainMs: Array(200).fill(10) });
      const stalled = importer.download(["https://example.com/stalled"], "stalled");
      await vi.waitFor(async () => expect(await fs.readdir(children[0].cwd)).toEqual(["clip.wav.part"]));
      importer.cancel("stalled");
      expect(await stalled).toEqual([expect.objectContaining({ canceled: true })]);
      const [next] = await importer.download(["https://example.com/next"], "next");
      expect(next.ok).toBe(true);
      expect((await fs.readdir(temp)).length).toBe(2);

      lock.held = false;
      await vi.waitFor(async () => {
        expect(await fs.readdir(temp)).toEqual([]);
        expect(await fs.readdir(library)).toEqual([path.basename(next.mediaPath)]);
      });
    });

    it("leaves the folder for the next launch, which removes it at once", async () => {
      const { fs: lockedFs } = holdFiles();
      let shuttingDown = false;
      const { importer } = setup(finishDownload, { fs: lockedFs, isShuttingDown: () => shuttingDown });
      const [result] = await importer.download(["https://example.com/a"], "job");
      shuttingDown = true;
      await importer.drain();
      expect(await fs.readdir(temp)).toHaveLength(1);

      const { importer: nextLaunch } = setup(() => undefined);
      await nextLaunch.reclaimAbandoned();
      await nextLaunch.drain();
      expect(await fs.readdir(temp)).toEqual([]);
      expect(await fs.readdir(library)).toEqual([path.basename(result.mediaPath)]);
    });
  });

  it("drains only until interrupted jobs have removed their files", async () => {
    let shuttingDown = false;
    const { importer, children } = setup(partialDownload, { isShuttingDown: () => shuttingDown });
    expect(importer.drain()).toBeNull();

    const job = importer.download(["https://example.com/a"], "job");
    await vi.waitFor(async () => expect(await fs.readdir(children[0].cwd)).toEqual(["clip.wav.part"]));
    // A process that will not exit must not block quitting.
    await importer.drain(20);
    expect(await fs.readdir(temp)).toHaveLength(1);

    shuttingDown = true;
    children[0].emit("close", null);
    await importer.drain();
    expect(await fs.readdir(temp)).toEqual([]);
    expect(await job).toEqual([expect.objectContaining({ ok: false })]);
  });

  it("reclaims only old job folders", async () => {
    const { importer } = setup(() => undefined);
    for (const abandoned of [path.join(temp, "sounddeck-ytdlp-old"), path.join(library, ".download-old")]) {
      await fs.mkdir(abandoned);
      await fs.writeFile(path.join(abandoned, "clip.wav.part"), "aud");
    }
    await fs.writeFile(path.join(library, "sound.wav"), "audio");
    await fs.mkdir(path.join(temp, "unrelated"));
    await fs.writeFile(path.join(temp, "sounddeck-ytdlp-file"), "");

    await importer.reclaimAbandoned();
    await importer.drain();
    expect(await fs.readdir(temp)).toContain("sounddeck-ytdlp-old");
    expect(await fs.readdir(library)).toContain(".download-old");

    await importer.reclaimAbandoned(Date.now() + 2 * 60 * 60 * 1000);
    await importer.drain();
    expect((await fs.readdir(temp)).sort()).toEqual(["sounddeck-ytdlp-file", "unrelated"]);
    expect(await fs.readdir(library)).toEqual(["sound.wav"]);
  });
});

describe("createStallWatch", () => {
  const downloading = (bytes) => `sounddeck-progress downloading ${bytes}`;

  it("never stops a slow transfer that keeps receiving data", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const watch = createStallWatch(onStall);
    for (let bytes = 1; bytes <= 500; bytes++) {
      watch.line(downloading(bytes));
      vi.advanceTimersByTime(44000);
    }
    expect(onStall).not.toHaveBeenCalled();

    // Merging or converting afterwards is silent and has no limit.
    watch.line("sounddeck-progress finished 500");
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(onStall).not.toHaveBeenCalled();
  });

  it("does not count reconnects without new data as progress", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const watch = createStallWatch(onStall);
    watch.line(downloading(65536));
    for (let attempt = 1; attempt <= 2; attempt++) {
      vi.advanceTimersByTime(20000);
      watch.line(`[download] Got error: Read timed out. Retrying (${attempt}/10)...`);
      // A server ignoring Range can send the very same prefix on every retry.
      watch.line("[download] Unable to resume");
      watch.line("[download] Destination: clip.wav");
      watch.line(downloading(1024));
      watch.line(downloading(65536));
    }
    expect(onStall).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5000);
    expect(onStall).toHaveBeenCalledTimes(1);
  });

  it("lets a slow restart catch up when the server cannot resume", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const watch = createStallWatch(onStall);
    watch.line(downloading(8192));
    vi.advanceTimersByTime(20000);
    watch.line("[download] Unable to resume");
    for (let bytes = 1024; bytes <= 9216; bytes += 1024) {
      watch.line(downloading(bytes));
      vi.advanceTimersByTime(10000);
    }
    expect(onStall).not.toHaveBeenCalled();
    vi.advanceTimersByTime(35000);
    expect(onStall).toHaveBeenCalledOnce();
  });

  it("watches the next feed item even if it stalls before its first byte", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const watch = createStallWatch(onStall);
    watch.line("sounddeck-progress finished 8192");
    watch.line("[info] episode2: Downloading 1 format(s): wav");
    vi.advanceTimersByTime(45000);
    expect(onStall).toHaveBeenCalledOnce();
  });

  it("allows more time before a transfer starts and for a requested wait", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const watch = createStallWatch(onStall);
    vi.advanceTimersByTime(4 * 60 * 1000);
    watch.line("[info] clip: Downloading 1 format(s): 0");
    watch.line("[download] Sleeping 45.00 seconds as required by the site...");
    vi.advanceTimersByTime(89000);
    expect(onStall).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(onStall).toHaveBeenCalledTimes(1);
  });

  it("gives a transfer time to reconnect after the computer slept", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const watch = createStallWatch(onStall);
    watch.line(downloading(1024));
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    vi.advanceTimersByTime(45000);
    expect(onStall).not.toHaveBeenCalled();
    vi.advanceTimersByTime(45000);
    expect(onStall).toHaveBeenCalledTimes(1);
  });
});
