import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import linux from "./linuxAudio.cjs";

const directories = [];
afterEach(async () => {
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
    getSinkInfo: async () => sinks[0], getSourceInfo: async () => sources.at(-1),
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
  const start = () => linux.createLinuxAudio({ userData, changed, reconnect, claim: async () => ({}), connect: async () => client, run });
  return { start, audio: start(), client, info, load, modules, sinks, sources, outputs, stream, reconnect };
}

describe("Linux virtual mic", () => {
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

  it("recovers after server loss without trusting old module records on the new server", async () => {
    const { audio, info, client, stream, reconnect } = await desktop();
    const { token } = await audio.sync("check");
    expect(token).toBeTruthy();
    client.emit("error", new Error("disconnected"));
    audio.write(token, new Float32Array(960));
    expect(stream.write).not.toHaveBeenCalled();
    info.cookie++;
    const next = await audio.sync("check");
    expect(next.token).toBeTruthy();
    expect(next.token).not.toBe(token);
    await audio.sync("disable");
    expect(reconnect).toHaveBeenCalledOnce();
    expect(client.unloadModule).not.toHaveBeenCalled();
  });

  it("does not remove replacements using the same names and recycled module IDs", async () => {
    const { audio, modules, client } = await desktop();
    await audio.sync("check");
    modules.set(2, "module-null-sink\tsink_name=sounddeck_sink");
    const read = client.getSourceInfo;
    client.getSourceInfo = async () => ({ ...await read(), properties: {} });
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
