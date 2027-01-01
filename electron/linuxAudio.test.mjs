import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import linux from "./linuxAudio.cjs";

const directories = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

// Simulate a desktop session. Neither the test runner's socket nor its pactl
// is touched, even on a Linux workstation with a real audio server.
async function desktop(name = "pulseaudio") {
  const userData = await mkdtemp(path.join(os.tmpdir(), "sounddeck-audio-"));
  directories.push(userData);
  const modules = new Map([[1, "module-device-restore\t"]]);
  const sinks = [], sources = [], outputs = [];
  const info = { name, defaultSink: "speaker", defaultSource: "voice", cookie: 42 };
  const stream = Object.assign(new EventEmitter(), {
    sink: { name: "sounddeck_sink", index: 10 }, writableLength: 0, write: vi.fn()
  });
  const client = Object.assign(new EventEmitter(), {
    sockPath: "/fake", connect: async () => {},
    getServerInfo: async () => info, getAllSinks: async () => sinks, getAllSources: async () => sources,
    getSourceOutputList: async () => outputs, getSinkInputList: async () => [],
    getSinkInfo: async id => sinks.find(d => d.index === id), getSourceInfo: async id => sources.find(d => d.index === id),
    createPlaybackStream: vi.fn(async () => stream),
    unloadModule: vi.fn(async id => {
      modules.delete(id);
      for (const items of [sinks, sources, outputs]) {
        for (const item of items.filter(i => i.module === id)) items.splice(items.indexOf(item), 1);
      }
    })
  });
  const load = vi.fn((module, ...args) => {
    const id = modules.size + 1;
    modules.set(id, module + "\t" + args.join(" "));
    const owner = /sounddeck.owner=([\w-]+)/.exec(args.join(" "))?.[1];
    const node = { module: id, properties: { sounddeck: { owner } } };
    if (module === "module-null-sink") {
      sinks.push({ ...node, index: 10, name: "sounddeck_sink", description: "SoundDeck Sink", monitor: { index: 11 } });
      sources.push({ ...node, index: 11, name: "sounddeck_sink.monitor", monitor: { index: 10 } });
    } else {
      sources.push({ ...node, index: 12, name: "sounddeck_mic", description: "SoundDeck Mic" });
      outputs.push({ module: id, source: 11, index: 13 });
    }
    return String(id);
  });
  async function run(server, action, ...args) {
    expect(server).toBe("--server=/fake");
    if (action === "list") return [...modules].map(([id, data]) => id + "\t" + data + "\t").join("\n");
    if (action === "load-module") return load(...args);
    throw new Error("unexpected command");
  }
  const changed = vi.fn();
  const reconnect = vi.fn();
  const start = (options = {}) => linux.createLinuxAudio({
    userData, changed, reconnect, claim: async () => ({}), connect: async () => client, run, ...options
  });
  return { userData, start, audio: start(), client, info, load, modules, sinks, sources, outputs, stream, reconnect };
}

describe("Linux virtual mic", () => {
  it("keeps the local default available when another profile owns the session", async () => {
    const { start, sinks, load, client } = await desktop();
    sinks.push({ name: "speaker", description: "Headphones", index: 1 });
    let owner;
    // Exercise the real lock path without binding in the user's network namespace.
    vi.spyOn(net, "createServer").mockImplementation(() => Object.assign(new EventEmitter(), {
      unref() { return this; },
      listen(name, ready) {
        if (name === owner) return this.emit("error", new Error("in use"));
        owner = name;
        ready();
      }
    }));
    expect((await start({ claim: undefined }).sync("check")).token).toBeTruthy();
    const other = await start({ claim: undefined }).sync("repair");
    expect(other).toMatchObject({ defaultOutput: "Headphones", message: expect.stringContaining("Another SoundDeck") });
    expect(other.token).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(2);
    expect(client.unloadModule).not.toHaveBeenCalled();
  });

  it("reports missing utilities without connecting to the user's audio session", async () => {
    const { userData } = await desktop();
    vi.stubEnv("PATH", userData);
    vi.stubEnv("PULSE_SERVER", path.join(userData, "absent"));
    const audio = linux.createLinuxAudio({ userData, changed: vi.fn() });
    const status = await audio.sync("check");
    expect(status.message).toMatch(/pactl|desktop account/);
  });

  it("releases the setup queue when a server accepts a connection but never replies", async () => {
    const { audio, client, load } = await desktop();
    const connecting = Promise.withResolvers();
    client.connect = vi.fn().mockImplementationOnce(() => {
      connecting.resolve();
      return new Promise(() => {});
    });
    vi.useFakeTimers();
    try {
      const check = audio.sync("check");
      await connecting.promise;
      await vi.advanceTimersByTimeAsync(4000);
      expect((await check).message).toContain("audio service");
      expect(load).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
    expect((await audio.sync("repair")).token).toBeTruthy();
  });

  it("preserves system defaults, monitor recordings and active playback until removal is safe", async () => {
    const { audio, start, client, info, sources, outputs } = await desktop();
    await audio.sync("check");
    sources.push({ name: "voice", index: 35, monitor: {} });
    info.defaultSource = "sounddeck_mic";
    expect((await audio.sync("disable")).message).toContain("in use");
    expect(client.unloadModule).not.toHaveBeenCalled();
    info.defaultSource = "voice";
    outputs.push({ source: 11, module: 27 });
    expect((await audio.sync("disable")).message).toContain("in use");
    expect(client.unloadModule.mock.calls).toEqual([[3]]);
    expect((await start().sync("check")).message).toContain("still installed");
    outputs.length = 0;
    client.getSinkInputList = async () => [{ sink: 10 }];
    expect((await audio.sync("disable")).message).toContain("in use");
    client.getSinkInputList = async () => [];
    expect((await audio.sync("disable")).message).toBeUndefined();
    expect(client.unloadModule.mock.calls).toEqual([[3], [2]]);
  });

  it("serializes setup, pins playback and ignores stale packets after repair", async () => {
    const { audio, load, client, stream } = await desktop();
    const [a, b] = await Promise.all([audio.sync("check"), audio.sync("check")]);
    expect(a.token).toBeTruthy();
    expect(b.token).toBe(a.token);
    expect(load).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledWith("module-null-sink", "sink_name=sounddeck_sink", expect.stringContaining('device.description="SoundDeck Sink"'));
    expect(load).toHaveBeenCalledWith("module-remap-source", "master=sounddeck_sink.monitor", "source_name=sounddeck_mic", expect.stringContaining('device.description="SoundDeck Mic"'));
    expect(client.createPlaybackStream).toHaveBeenCalledWith(expect.objectContaining({ index: 10, noMove: true }));
    const { token } = await audio.sync("repair");
    audio.write(a.token, new Float32Array(960));
    audio.write(token, new Float32Array(1));
    audio.write(token, new Float32Array(960));
    expect(stream.write).toHaveBeenCalledOnce();
    stream.emit("killed");
    audio.write(token, new Float32Array(960));
    expect(stream.write).toHaveBeenCalledOnce();
    expect((await audio.sync("check")).token).not.toBe(token);
    expect(client.unloadModule).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "linux")("keeps long calls open past the Pulse client's default 4 GiB limit", async () => {
    const { PlaybackStream, PA_SAMPLE_FORMAT, PA_NO_VALUE } = await import("pulseaudio.js");
    const { client, audio } = await desktop();
    const socket = { write: vi.fn() };
    const stream = new PlaybackStream({ sock: socket }, {
      index: 1, sampleSpec: { format: PA_SAMPLE_FORMAT.FLOAT32LE, channels: 2, rate: 48000 },
      maximumLength: PA_NO_VALUE, requestedBytes: 8192, sink: { name: "sounddeck_sink", index: 10 }
    });
    client.createPlaybackStream.mockResolvedValueOnce(stream);
    const { token } = await audio.sync("check");
    // Fast-forward a finite stream to its last byte without allocating 4 GiB.
    if (stream.left !== null) stream.left = 1;
    audio.write(token, new Float32Array(960));
    expect(socket.write).toHaveBeenCalled();
  });

  it("pins monitoring independently, rejects ambiguous headphones and invalidates both sends on source loss", async () => {
    const { audio, client, sinks, stream } = await desktop();
    const { token } = await audio.sync("check");
    const phones = { name: "usb", description: "Headphones", index: 21 };
    sinks.push(phones);
    const monitor = Object.assign(new EventEmitter(), { sink: phones, write: vi.fn(), writableLength: 0, destroy: vi.fn() });
    client.createPlaybackStream.mockResolvedValueOnce(monitor);
    const listen = await audio.monitor("Headphones");
    expect(client.createPlaybackStream).toHaveBeenLastCalledWith(expect.objectContaining({ index: 21, noMove: true }));
    audio.write(listen, new Float32Array(960));
    client.emit("event", { facility: "source", operation: "remove", index: 42 });
    audio.write(listen, new Float32Array(960));
    audio.write(token, new Float32Array(960));
    expect(monitor.write).toHaveBeenCalledOnce();
    expect(stream.write).not.toHaveBeenCalled();
    expect(await audio.monitor("SoundDeck Sink")).toBeUndefined();
    expect(monitor.destroy).toHaveBeenCalledOnce();
    sinks.push({ ...phones, index: 22 });
    expect(await audio.monitor("Headphones")).toBeUndefined();
    audio.close();
  });

  it("allows a manual repair to forget damaged ownership data without deleting live modules", async () => {
    const { userData, client, audio } = await desktop();
    await audio.sync("check");
    await writeFile(path.join(userData, "linux-audio.json"), "{");
    expect((await audio.sync("check")).message).toBeTruthy();
    expect((await audio.sync("repair")).token).toBeTruthy();
    await audio.sync("disable");
    expect(client.unloadModule).not.toHaveBeenCalled();
  });

  it("pins PipeWire capture and persists disable across restarts", async () => {
    const { audio, start, load, client } = await desktop("PulseAudio (on PipeWire 1.6.2)");
    expect((await audio.sync("check")).token).toBeTruthy();
    expect(load).toHaveBeenCalledWith("module-loopback", "source=sounddeck_sink.monitor", "source_dont_move=true",
      expect.stringContaining("node.dont-fallback=true"), expect.stringContaining("media.class=Audio/Source"));
    expect(await start().sync("disable")).toMatchObject({ disabled: true });
    expect(client.unloadModule.mock.calls).toEqual([[3], [2]]);
    expect(await start().sync("check")).toMatchObject({ disabled: true });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("reuses a verified third-party pair without claiming it and rejects a retargeted source", async () => {
    const { audio, load, outputs, client, stream } = await desktop();
    load("module-null-sink", "sink_name=sounddeck_sink");
    load("module-remap-source", "master=sounddeck_sink.monitor", "source_name=sounddeck_mic");
    const { token } = await audio.sync("check");
    expect(token).toBeTruthy();
    outputs[0].source = 55;
    client.emit("event", { facility: "source_output", operation: "change", index: outputs[0].index });
    audio.write(token, new Float32Array(960));
    expect(stream.write).not.toHaveBeenCalled();
    expect(await audio.sync("repair")).toMatchObject({ message: expect.stringContaining("Another") });
    await audio.sync("disable");
    expect(client.unloadModule).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("reconnects Chromium after server loss with a changed cookie of %s", async (changedCookie) => {
    const { audio, info, client, stream, reconnect } = await desktop();
    const { token } = await audio.sync("check");
    expect(token).toBeTruthy();
    client.emit("error", new Error("disconnected"));
    audio.write(token, new Float32Array(960));
    expect(stream.write).not.toHaveBeenCalled();
    if (changedCookie) info.cookie++;
    const next = await audio.sync("check");
    expect(next.token).toBeTruthy();
    expect(next.token).not.toBe(token);
    await audio.sync("disable");
    expect(reconnect).toHaveBeenCalledOnce();
    expect(client.unloadModule).toHaveBeenCalledTimes(changedCookie ? 0 : 2);
  });

  it("does not remove replacements using the same names and recycled module IDs", async () => {
    const { audio, modules, client } = await desktop();
    await audio.sync("check");
    modules.set(2, "module-null-sink\tsink_name=sounddeck_sink");
    const read = client.getSourceInfo;
    client.getSourceInfo = async id => ({ ...await read(id), properties: {} });
    await audio.sync("disable");
    expect(client.unloadModule).not.toHaveBeenCalled();
    client.getSourceInfo = read;
    await audio.sync("disable");
    expect(client.unloadModule.mock.calls).toEqual([[3]]);
  });

  it("refuses a duplicate label and leaves the other device alone", async () => {
    const { audio, sinks, load, client } = await desktop();
    sinks.push({ name: "usb", description: "SoundDeck Sink" });
    expect((await audio.sync("repair")).message).toContain("Another");
    expect(load).not.toHaveBeenCalled();
    expect(client.unloadModule).not.toHaveBeenCalled();
  });

  it("rolls back a new sink on failure and leaves an in-use pair intact on disable", async () => {
    const { audio, load, client, outputs } = await desktop();
    const create = load.getMockImplementation();
    load.mockImplementationOnce(create).mockReturnValueOnce("not an id");
    expect((await audio.sync("check")).message).toBeTruthy();
    expect(client.unloadModule.mock.calls).toEqual([[2]]);
    expect((await audio.sync("repair")).token).toBeTruthy();
    outputs.push({ module: 9, source: 12 });
    expect(await audio.sync("disable")).toMatchObject({ disabled: true, message: expect.stringContaining("in use") });
    expect(client.unloadModule.mock.calls).toEqual([[2]]);
  });
});
