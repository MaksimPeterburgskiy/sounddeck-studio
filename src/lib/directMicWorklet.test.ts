import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Block = { id: number; samples: Float32Array; expiresAt?: number };
type Processor = {
  port: { onmessage(message: { data: Block | null | false }): void; postMessage(block: Block): void };
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};
type Constructor = new (options: { processorOptions: { id: number } }) => Processor;

async function lane(voice = true) {
  const processors = new Map<string, Constructor>();
  vi.stubGlobal("AudioWorkletProcessor", class { port = {}; });
  vi.stubGlobal("registerProcessor", (name: string, ctor: Constructor) => processors.set(name, ctor));
  await import("./directMicWorklet.js");
  const options = { processorOptions: { id: voice ? 1 : 0 } };
  const Input = processors.get("sounddeck-direct-input")!;
  const Output = processors.get("sounddeck-direct-return")!;
  const source = voice ? new Input(options) : undefined;
  const sink = new Output(options);
  const returned: Block[] = [];
  sink.port.postMessage = (block) => { if (block) returned.push(block); };
  return {
    returned,
    push(id: number, samples = new Float32Array(960), expiresAt?: number) {
      sink.port.onmessage({ data: { id, samples, expiresAt } });
    },
    reset() { sink.port.onmessage({ data: null }); },
    close() { sink.port.onmessage({ data: false }); },
    render(frames: number, process = (audio: Float32Array[]) => audio) {
      const audio = [new Float32Array(frames), new Float32Array(frames)];
      source?.process([], [audio]);
      const running = sink.process([process(audio)], []);
      return { audio, running };
    }
  };
}

describe("Direct microphone worklets", () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllGlobals());

  it("preserves stereo packet boundaries through the actual rendered signal across irregular quanta", async () => {
    const stream = await lane();
    const expected: Float32Array[] = [];
    let frame = 0;
    let next = 0;
    const sizes = [32, 128, 256, 64, 191, 128, 257];
    for (let quantum = 0; frame < 480 * 18; quantum++) {
      while (next < 16 && frame >= next * 480) {
        const samples = Float32Array.from({ length: 960 }, (_, i) => Math.sin((960 * next + i) * 0.017));
        expected.push(samples.map((value, i) => value * (i % 2 ? -0.25 : 0.5)));
        stream.push(next++, samples);
      }
      const length = sizes[quantum % sizes.length];
      stream.render(length, ([left, right]) => [left.map((v) => v * 0.5), right.map((v) => v * -0.25)]);
      frame += length;
    }
    expect(stream.returned.map((block) => block.id)).toEqual(expected.map((_, i) => i));
    for (const { id, samples } of stream.returned) expect(samples).toEqual(expected[id]);
    expect(stream.render(128).audio.every((channel) => channel.every((value) => !value))).toBe(true);
  });

  it.each([479, 481])("corrects sustained clock drift at %i graph frames per native packet", async (period) => {
    const stream = await lane();
    let backlog = 0;
    for (let i = 0; i < 1800; i++) {
      stream.push(i, new Float32Array(960).fill(i % 2 ? 0.25 : -0.25));
      stream.render(period);
      backlog = Math.max(backlog, i + 1 - stream.returned.length);
    }
    stream.render(1920);
    expect(backlog).toBeLessThanOrEqual(3);
    expect(stream.returned).toHaveLength(1800);
    expect(stream.returned.every(({ id, samples }, i) =>
      id === i && samples.length === 960 && samples.every((value) => value === (id % 2 ? 0.25 : -0.25))
    )).toBe(true);
  });

  it("drops expired mic samples before the monitor and recording taps", async () => {
    const stream = await lane();
    const now = Date.now();
    stream.push(0, new Float32Array(960).fill(.875), now - 7);
    stream.push(1, new Float32Array(960).fill(.125), now + 500);
    const { audio } = stream.render(960);
    for (const channel of audio) {
      expect(channel.slice(0, 480).every(value => value === 0)).toBe(true);
      expect(channel.slice(480).every(value => value === .125)).toBe(true);
    }
  });

  it("discards partly rendered packets on reset, rejects malformed data and contains non-finite samples", async () => {
    const stream = await lane();
    stream.push(1, new Float32Array(960).fill(1));
    stream.render(760);
    stream.reset();
    stream.push(2, new Float32Array(961));
    const samples = new Float32Array(960).fill(-0.5);
    samples.set([NaN, Infinity, -Infinity]);
    stream.push(3, samples);
    const { audio } = stream.render(1024, ([left, right]) => {
      expect(left.every((s) => s === 0 || s === -0.5)).toBe(true);
      expect(right.every(Number.isFinite)).toBe(true);
      right.fill(NaN);
      return [left, right];
    });
    expect(audio[0]).toContain(-0.5);
    expect(stream.returned.map((block) => block.id)).toEqual([3]);
    expect(stream.returned[0].samples.every((s, i) => i % 2 ? s === 0 : Number.isFinite(s))).toBe(true);
    stream.close();
    expect(stream.render(128).running).toBe(false);
  });

  it("limits overrun history and returns a mono clip on both channels without a microphone", async () => {
    const clips = await lane(false);
    for (let id = 0; id < 50; id++) clips.push(id, new Float32Array(960).fill(1));
    clips.render(1920, ([mono]) => [mono.fill(0.375)]);
    expect(clips.returned).toHaveLength(50);
    expect(clips.returned.every(({ id, samples }, i) =>
      id === i && samples.every((sample) => sample === (id < 46 ? 0 : 0.375))
    )).toBe(true);
  });

  // A burst can displace the oldest untouched packet, never half of one.
  it.each([[0, 1], [384, 2], [640, 0], [800, 0]])(
    "queues a four-packet burst after %i frames of speech", async (frames, dropped) => {
      const stream = await lane();
      stream.push(1, new Float32Array(960).fill(0.125));
      if (frames) stream.render(frames);
      for (let i = 2; i <= 5; i++) stream.push(i, new Float32Array(960).fill(i / 8));
      stream.render(2400);
      expect(stream.returned.map(({ id }) => id).sort()).toEqual([1, 2, 3, 4, 5]);
      for (const { id, samples } of stream.returned) {
        expect(samples.every((value) => value === (id === dropped ? 0 : id / 8))).toBe(true);
      }
    }
  );

  it("keeps a playing clip continuous over a slightly late ticket and forgets its tail on reset", async () => {
    const clips = await lane(false);
    let frame = 0;
    const render = () => clips.render(128, ([mono]) => [mono.map(() => frame++ / 4096)]);
    clips.push(1);
    for (let i = 0; i < 8 && !clips.returned.length; i++) render();
    render();
    render();
    clips.push(2);
    for (let i = 0; i < 5; i++) render();
    const [first, second] = clips.returned;
    expect(second.samples[0]).toBe(first.samples.at(-1)! + 1 / 4096);
    clips.reset();
    clips.push(3);
    clips.render(1024, ([mono]) => [mono.fill(-0.25)]);
    expect(clips.returned[2].samples.every((value) => value === -0.25)).toBe(true);
  });
});
