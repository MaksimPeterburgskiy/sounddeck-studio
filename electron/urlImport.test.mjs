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
    expect(await fs.readdir(temp)).toEqual([]);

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
    expect(await fs.readdir(library)).toEqual([]);
  });

  it("stops a download that stalls and says why", async () => {
    const { importer, terminate } = setup(partialDownload, { stallLimits: { setupMs: 20, transferMs: 20 } });
    const [result] = await importer.download(["https://example.com/a"], "job");

    expect(result).toMatchObject({ ok: false, reason: "The source stopped sending data." });
    expect(result.canceled).toBeUndefined();
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(await fs.readdir(temp)).toEqual([]);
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
    const abandoned = path.join(temp, "sounddeck-ytdlp-old");
    await fs.mkdir(abandoned);
    await fs.writeFile(path.join(abandoned, "clip.wav.part"), "aud");
    await fs.mkdir(path.join(temp, "unrelated"));
    await fs.writeFile(path.join(temp, "sounddeck-ytdlp-file"), "");

    await importer.reclaimAbandoned();
    expect(await fs.readdir(temp)).toContain("sounddeck-ytdlp-old");

    await importer.reclaimAbandoned(Date.now() + 2 * 60 * 60 * 1000);
    expect((await fs.readdir(temp)).sort()).toEqual(["sounddeck-ytdlp-file", "unrelated"]);
  });
});

describe("createStallWatch", () => {
  const limits = { setupMs: 120000, transferMs: 30000 };
  const downloading = (bytes) => `sounddeck-progress downloading ${bytes}`;

  it("never stops a slow transfer that keeps receiving data", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const watch = createStallWatch(onStall, limits);
    for (let bytes = 1; bytes <= 500; bytes++) {
      watch.line(downloading(bytes));
      vi.advanceTimersByTime(29000);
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
    const watch = createStallWatch(onStall, limits);
    watch.line(downloading(1024));
    for (let attempt = 1; attempt <= 3; attempt++) {
      vi.advanceTimersByTime(9900);
      watch.line(`[download] Got error: Read timed out. Retrying (${attempt}/10)...`);
      watch.line(downloading(1024));
    }
    expect(onStall).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(onStall).toHaveBeenCalledTimes(1);
  });

  it("allows more time before a transfer starts and for a requested wait", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const watch = createStallWatch(onStall, limits);
    vi.advanceTimersByTime(119000);
    watch.line("[info] clip: Downloading 1 format(s): 0");
    watch.line("[download] Sleeping 45.00 seconds as required by the site...");
    vi.advanceTimersByTime(74000);
    expect(onStall).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(onStall).toHaveBeenCalledTimes(1);
  });
});
