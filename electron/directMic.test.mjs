import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDirectMic } from "./directMic.cjs";

const id = "{0.0.1.00000000}.{12345678-abcd-4567-bbbb-000000000001}";
const speaker = id.replace("0.0.1", "0.0.0");
const config = { active: true, endpointId: id, referenceId: speaker, capture: true, voice: true, clips: true, echoCancellation: true, lease: false };
const packet = (kind, revision, epoch, seq) => {
  const data = Buffer.alloc(kind === 1 ? 3864 : 16);
  if (kind === 1) data.writeBigUInt64LE(BigInt(Date.now()), 3856);
  [kind, revision, epoch, seq].forEach((word, i) => data.writeUInt32LE(word, i * 4));
  if (kind === 1) data.writeFloatLE(0.125, 16);
  return data;
};
const status = (revision) => packet(4, revision, 2 | 8 | 16, 0);
const output = (input) => ({ ...input, voice: new Float32Array(960).fill(.5), clips: new Float32Array(960).fill(.25) });

function fixture(options = {}) {
  const children = [], audio = [], states = [];
  const spawnFn = vi.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), { writable: true, write: vi.fn(() => true), end: vi.fn() }),
      stdout: new EventEmitter(),
      kill: vi.fn()
    });
    children.push(child);
    return child;
  });
  const direct = createDirectMic({ ...options, spawnFn, onStatus: (value) => states.push(value), onAudio: (value) => audio.push(value) });
  direct.select("SoundDeckHost.exe", id);
  return { direct, children, audio, states, spawnFn };
}

describe("Direct microphone host", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("shares one timer request when switching between cable filters and Direct", () => {
    const { direct, children, spawnFn } = fixture({ timerHost: "bundled.exe", rendererPid: () => 42 });
    direct.setCableFilterTimers(true);
    expect(spawnFn).toHaveBeenCalledExactlyOnceWith("bundled.exe", ["--renderer-timers", "42"], expect.anything());
    const timers = children[0];
    direct.configure(config);
    children[1].stdout.emit("data", status(1));
    direct.setCableFilterTimers(false);
    expect(children).toHaveLength(2);
    expect(timers.stdin.end).not.toHaveBeenCalled();
    direct.setCableFilterTimers(true);
    direct.stop();
    expect(timers.stdin.end).not.toHaveBeenCalled();
    direct.setCableFilterTimers(false);
    expect(timers.stdin.end).toHaveBeenCalledOnce();
  });

  it("keeps renderer timers only while Direct is processing audio", () => {
    const { direct, children, spawnFn } = fixture({ timerHost: "bundled.exe", rendererPid: () => 42 });
    direct.configure({ ...config, capture: false, voice: false });
    const { stdout } = children[0];
    stdout.emit("data", packet(4, 1, 1, 0)); // waiting for a listener
    expect(children).toHaveLength(1);
    stdout.emit("data", status(1));
    expect(spawnFn).toHaveBeenLastCalledWith("bundled.exe", ["--renderer-timers", "42"], expect.anything());
    const timers = children[1];
    direct.configure({ ...config, clips: false });
    stdout.emit("data", status(2));
    expect(children).toHaveLength(2);
    expect(timers.stdin.end).not.toHaveBeenCalled();
    direct.configure({ ...config, capture: false, voice: false, clips: false });
    stdout.emit("data", status(3));
    expect(timers.stdin.end).toHaveBeenCalledOnce();
    timers.emit("close", 0);
    expect(children).toHaveLength(2);
    direct.stop();
  });

  it("waits for timer restoration before reacquiring on a quick reconnect", () => {
    const { direct, children } = fixture({ timerHost: "bundled.exe", rendererPid: () => 42 });
    direct.configure(config);
    children[0].stdout.emit("data", status(1));
    children[0].emit("close", 1);
    expect(children[1].stdin.end).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(250);
    children[2].stdout.emit("data", status(1));
    expect(children[1].stdin.end).toHaveBeenCalledOnce();
    expect(children).toHaveLength(3);
    children[1].emit("close", 0);
    expect(children).toHaveLength(4);
    direct.stop();
    expect(children[3].stdin.end).toHaveBeenCalledOnce();
  });

  it("continues mixing without retrying a failed timer request on every status", () => {
    const { direct, children, audio } = fixture({ timerHost: "bundled.exe", rendererPid: () => 42 });
    direct.configure(config);
    const { stdout } = children[0];
    stdout.emit("data", status(1));
    children[1].emit("error", new Error("Unavailable"));
    children[1].emit("close", 1);
    stdout.emit("data", Buffer.concat([status(1), packet(1, 1, 3, 1)]));
    expect(children).toHaveLength(2);
    expect(direct.mix(output(audio[0]))).toBe(true);
    direct.stop();
  });

  it("reassembles arbitrary pipe fragments and returns just one response per current input", async () => {
    const { direct, audio, children, spawnFn } = fixture();
    const ready = direct.configure(config);
    expect(direct.configure(config)).toBe(ready);
    const { stdin, stdout } = children[0];
    expect(spawnFn).toHaveBeenCalledWith("SoundDeckHost.exe", ["--stream", id], expect.objectContaining({ windowsHide: true }));
    const sent = stdin.write.mock.calls[0][0];
    expect(sent.length).toBe(80);
    expect(sent.readUInt32LE(8)).toBe(15);
    expect(sent.toString("ascii", 16, 16 + speaker.length)).toBe(speaker);
    const messages = Buffer.concat([status(1), packet(1, 1, 3, 0), packet(1, 1, 3, 0), packet(1, 1, 3, 1)]);
    for (let start = 0; start < messages.length; start += 511) stdout.emit("data", messages.subarray(start, start + 511));
    expect(await ready).toMatchObject({ state: "active", listening: true, echoCancellation: "active" });
    expect(audio).toHaveLength(2);
    expect(audio[0].samples[0]).toBe(.125);
    expect(direct.mix(output(audio[0]))).toBe(true);
    expect(direct.mix(output(audio[0]))).toBe(false);
    const mix = stdin.write.mock.calls.at(-1)[0];
    expect(mix.length).toBe(7696);
    expect(mix.readFloatLE(16)).toBe(.5);
    expect(mix.readFloatLE(3856)).toBe(.25);
    expect(direct.mix({ ...output(audio[1]), voice: new Float32Array(2) })).toBe(false);
    direct.stop();
  });

  it.each([
    [false, true, true, 0, .25],
    [true, false, true, 0, .25],
    [true, true, false, .5, 0],
    [false, false, false, 0, 0]
  ])("gates capture=%s voice=%s clips=%s at both process boundaries", (capture, voice, clips, v, c) => {
    const { direct, audio, children } = fixture();
    direct.configure({ ...config, capture, voice, clips });
    const { stdin, stdout } = children[0];
    stdout.emit("data", packet(1, 1, 4, 1));
    expect(audio[0].samples[0]).toBe(capture ? .125 : 0);
    expect(direct.mix(output(audio[0]))).toBe(true);
    const data = stdin.write.mock.calls.at(-1)[0];
    expect(data.readFloatLE(16)).toBe(v);
    expect(data.readFloatLE(3856)).toBe(c);
    direct.stop();
  });

  it("uses the latest coalesced status and rejects capture while Windows has the endpoint muted", async () => {
    const { direct, children } = fixture();
    const ready = direct.configure(config);
    const { stdout } = children[0];
    stdout.emit("data", Buffer.concat([packet(4, 1, 1, 0), status(1)]));
    expect(await ready).toMatchObject({ state: "active", muted: false });
    stdout.emit("data", packet(4, 1, 2, 4));
    expect(direct.getStatus()).toMatchObject({ state: "active", muted: true });
    direct.stop();
  });

  it("offers a compatibility retry only for an unverified effect and clears it on recovery", async () => {
    const { direct, children } = fixture();
    const ready = direct.configure(config);
    const { stdout } = children[0];
    stdout.emit("data", packet(4, 1, 4, 3));
    expect(await ready).toMatchObject({ state: "unavailable", effectUnverified: true });
    stdout.emit("data", packet(4, 1, 4, 1));
    expect(direct.getStatus().effectUnverified).toBe(false);
    stdout.emit("data", status(1));
    expect(direct.getStatus()).toMatchObject({ state: "active", effectUnverified: false });
    direct.stop();
  });

  it("keeps independent sends across a lease and a fast mute/unmute even for earlier pipe data", () => {
    const { direct, audio, children } = fixture();
    direct.configure(config);
    const { stdout, stdin } = children[0];
    stdout.emit("data", packet(1, 1, 5, 0));
    direct.configure({ ...config, lease: true });
    expect(direct.mix(output(audio[0]))).toBe(true);
    expect(stdin.write.mock.lastCall[0].readFloatLE(16)).toBe(.5);
    stdout.emit("data", packet(1, 2, 5, 1));
    direct.configure({ ...config, capture: false, voice: false });
    direct.configure(config);
    stdout.emit("data", packet(1, 2, 5, 2));
    expect(audio[2].samples[0]).toBe(0);
    for (const ticket of audio.slice(1)) {
      expect(direct.mix(output(ticket))).toBe(true);
      const mix = stdin.write.mock.lastCall[0];
      expect(mix.readFloatLE(16)).toBe(0);
      expect(mix.readFloatLE(3856)).toBe(.25);
    }
    stdout.emit("data", packet(1, 4, 5, 3));
    direct.configure({ ...config, clips: false });
    direct.configure(config);
    expect(direct.mix(output(audio[3]))).toBe(true);
    expect(stdin.write.mock.lastCall[0].readFloatLE(16)).toBe(.5);
    expect(stdin.write.mock.lastCall[0].readFloatLE(3856)).toBe(0);
    direct.stop();
  });

  it("drops a delayed host write before the renderer sees the speech", () => {
    const { direct, audio, children } = fixture();
    direct.configure(config);
    const stale = packet(1, 1, 5, 0);
    vi.advanceTimersByTime(150);
    children[0].stdout.emit("data", Buffer.concat([stale, packet(1, 1, 5, 1)]));
    expect(audio).toHaveLength(1);
    expect(audio[0]).toMatchObject({ sequence: 1, receivedAtMs: Date.now() });
    direct.stop();
  });

  it("retires obsolete generations, missed replies and backpressure without freezing", () => {
    const { direct, audio, children } = fixture();
    direct.configure(config);
    const { stdin, stdout } = children[0];
    stdout.emit("data", packet(1, 1, 1, 0));
    direct.configure({ ...config, voice: false });
    stdout.emit("data", Buffer.concat([status(1), packet(1, 1, 1, 1), packet(1, 2, 1, 0)]));
    expect(direct.getStatus().state).toBe("off");
    expect(direct.mix(output(audio[0]))).toBe(true);
    expect(stdin.write.mock.lastCall[0].readFloatLE(16)).toBe(0);
    expect(stdin.write.mock.lastCall[0].readFloatLE(3856)).toBe(.25);
    for (let seq = 0; seq < 100; seq++) stdout.emit("data", packet(1, 2, 2, seq));
    expect(audio.at(-1).sequence).toBe(99);
    expect(direct.mix(output(audio[1]))).toBe(false);
    expect(direct.mix(output(audio[2]))).toBe(false);
    stdin.write.mockReturnValueOnce(false);
    expect(direct.mix(output(audio.at(-3)))).toBe(true);
    expect(direct.mix(output(audio.at(-2)))).toBe(false);
    stdin.emit("drain");
    expect(direct.mix(output(audio.at(-1)))).toBe(true);
    stdout.emit("data", packet(1, 2, 2, 100));
    vi.advanceTimersByTime(175);
    expect(direct.mix(output(audio.at(-1)))).toBe(false);
    direct.stop();
  });

  it("recovers a crashed, malformed or stalled worker and never requests restoration on failure", async () => {
    const { direct, children } = fixture();
    const ready = direct.configure(config);
    children[0].emit("error", new Error("pipe failed"));
    expect(await ready).toMatchObject({ state: "reconnecting" });
    expect(children[0].stdin.end).not.toHaveBeenCalled();
    vi.advanceTimersByTime(250);
    children[0].emit("close");
    children[1].stdout.emit("data", packet(981, 1, 0, 0));
    expect(children[1].kill).toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    children[2].stdout.emit("data", status(1));
    expect(direct.getStatus().state).toBe("active");
    vi.advanceTimersByTime(4001);
    expect(direct.getStatus().state).toBe("reconnecting");
    vi.advanceTimersByTime(250);
    const restore = direct.stop(true);
    expect(children[3].stdin.end).not.toHaveBeenCalled();
    children[3].stdout.emit("data", status(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(children[3].stdin.end).toHaveBeenCalledWith(packet(5, 1, 0, 0));
    children[3].emit("close", 0);
    expect(await restore).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(children).toHaveLength(4);
  });

  it.each(["worker", "renderer"])("reacquires the mic without sends on Quit after a %s crash", async crash => {
    const { direct, children, spawnFn } = fixture();
    const ready = direct.configure({ ...config, lease: true });
    children[0].stdout.emit("data", status(1));
    await ready;
    if (crash === "worker") {
      children[0].emit("close", 1);
      expect(direct.getStatus().state).toBe("reconnecting");
    } else {
      direct.stop(false);
      vi.advanceTimersByTime(5000);
      expect(children[0].kill).toHaveBeenCalledOnce();
      expect(children[0].stdin.end).not.toHaveBeenCalled();
      expect(children).toHaveLength(1);
    }

    const restore = direct.stop(true);
    expect(children).toHaveLength(2);
    expect(spawnFn.mock.lastCall[1]).toEqual(["--stream", id]);
    const { stdin, stdout } = children[1];
    const request = stdin.write.mock.calls[0][0];
    const revision = request.readUInt32LE(4);
    expect(request.readUInt32LE(0)).toBe(3);
    expect(request.subarray(8)).toEqual(Buffer.alloc(72));
    expect(stdin.end).not.toHaveBeenCalled();
    stdout.emit("data", packet(4, revision, 1, 0));
    await vi.advanceTimersByTimeAsync(0);
    expect(stdin.end).toHaveBeenCalledWith(packet(5, revision, 0, 0));
    children[1].emit("close", 0);
    expect(await restore).toBe(true);
    expect(direct.getStatus().state).toBe("off");
    vi.advanceTimersByTime(5000);
    expect(children).toHaveLength(2);
  });

  it("does not reacquire a previous or unused microphone after the selection changes", async () => {
    const { direct, children } = fixture();
    const ready = direct.configure(config);
    children[0].stdout.emit("data", status(1));
    await ready;
    direct.stop(false);
    direct.select("SoundDeckHost.exe", id.replace("001}", "002}"));
    expect(await direct.stop(true)).toBe(false);
    expect(children).toHaveLength(1);
  });

  it("stops retrying if the worker started for quit never responds", async () => {
    const { direct, children } = fixture();
    direct.configure(config);
    children[0].emit("close", 1);
    const restore = direct.stop(true);
    await vi.advanceTimersByTimeAsync(10000);
    expect(await restore).toBe(false);
    expect(children).toHaveLength(2);
    expect(children[1].kill).toHaveBeenCalledOnce();
    expect(direct.getStatus().state).toBe("off");
  });

  it.each([0, 1, null])("reports restoration only after an acknowledged host exit (%s)", async code => {
    const { direct, children } = fixture();
    const ready = direct.configure(config);
    children[0].stdout.emit("data", status(1));
    await ready;
    const restore = direct.stop(true);
    children[0].emit("close", code);
    expect(await restore).toBe(code === 0);
    expect(await direct.stop(true)).toBe(false);
  });

  it("restores with a listener and an in-flight mute and bounds the wait for an unresponsive host", async () => {
    const { direct, children } = fixture();
    const ready = direct.configure(config);
    children[0].stdout.emit("data", status(1));
    expect(await ready).toMatchObject({ listening: true });
    const mute = direct.configure({ ...config, voice: false });
    const restore = direct.stop(true);
    expect(children[0].stdin.end).toHaveBeenCalledWith(packet(5, 2, 0, 0));
    expect(await mute).toMatchObject({ state: "off" });
    vi.advanceTimersByTime(2100);
    expect(await restore).toBe(false);
    expect(children[0].kill).toHaveBeenCalled();
  });

  it("rejects identity changes, invalid formats and non-capture devices before spawning", async () => {
    const { direct, spawnFn } = fixture();
    for (const invalid of [{ endpointId: speaker }, { referenceId: id }, { clips: 1 }, { lease: undefined }]) {
      expect(() => direct.configure({ ...config, ...invalid })).toThrow("Invalid microphone");
    }
    const other = { ...config, endpointId: id.replace("001}", "002}") };
    expect(await direct.configure(other)).toMatchObject({ state: "unavailable" });
    expect(await direct.configure({ ...config, active: false })).toMatchObject({ state: "off" });
    expect(spawnFn).not.toHaveBeenCalled();
  });
});
