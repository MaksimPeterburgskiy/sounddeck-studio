import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioSettings, MicChainEntry } from "../types";
import { MicChain } from "./micChain";
import { createMicFilter } from "./micFilters";
import { FakeAudioContext, FakeAudioWorkletNode, FakeWorker, fakeStream } from "./testing/webAudioFakes";

const noiseSlot = { id: "noise-suppression", type: "noiseSuppression" } as const;

function chainSettings(micChain: MicChainEntry[], patch: Partial<AudioSettings> = {}): Pick<AudioSettings, "micChain" | "noiseSuppressionModel" | "noiseSuppressionEnabled" | "noiseSuppressionAttenuationDb"> {
  return { noiseSuppressionModel: "dfn3", micChain, noiseSuppressionEnabled: true, noiseSuppressionAttenuationDb: 18, ...patch };
}

describe("MicChain", () => {
  beforeEach(() => {
    FakeAudioContext.instances = [];
    FakeWorker.instances = [];
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("window", {
      sounddeck: { getNoiseSuppressionAssets: vi.fn(async () => ({ wasm: new ArrayBuffer(8), model: new ArrayBuffer(8) })) }
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reuses worklets during a fade and stops them once the filters are released", async () => {
    vi.useFakeTimers();
    const chain = await MicChain.create(vi.fn());
    const context = FakeAudioContext.instances[0];
    const limiter = createMicFilter("limiter", "limiter");
    const enabled = chainSettings([noiseSlot, limiter]);
    const disabled = chainSettings([noiseSlot, { ...limiter, enabled: false }], { noiseSuppressionEnabled: false });
    chain.apply(enabled);
    chain.apply(disabled);
    vi.advanceTimersByTime(10);
    chain.apply(enabled);
    vi.advanceTimersByTime(50);
    expect(context.workletNodes).toHaveLength(2);
    chain.apply(disabled);
    vi.advanceTimersByTime(10);
    for (const { port } of context.workletNodes) {
      expect(port.postMessage).not.toHaveBeenCalledWith({ type: "dispose" });
      expect(port.close).not.toHaveBeenCalled();
    }
    vi.advanceTimersByTime(40);
    for (const { port } of context.workletNodes) {
      expect(port.postMessage).toHaveBeenLastCalledWith({ type: "dispose" });
      expect(port.close).toHaveBeenCalledOnce();
    }
    chain.apply(enabled);
    expect(context.workletNodes).toHaveLength(4);
    expect(context.close).not.toHaveBeenCalled();
    chain.dispose();
  });

  it("builds every filter type, applies edits in place, and tracks noise suppression", async () => {
    const onChange = vi.fn();
    const chain = await MicChain.create(onChange);
    const context = FakeAudioContext.instances[0];
    const entries: MicChainEntry[] = [noiseSlot, ...(["highPass", "expander", "deEsser", "eq", "compressor", "limiter", "gain"] as const).map((type) => createMicFilter(type, type))];
    chain.setSource(fakeStream().stream);
    chain.apply(chainSettings(entries));
    expect(context.workletNodes.map((node) => node.name)).toEqual([
      "sounddeck-deep-filter", "sounddeck-expander", "sounddeck-deesser", "sounddeck-compressor", "sounddeck-limiter"
    ]);
    expect(context.biquads.map((filter) => filter.type)).toEqual(["highpass", "highpass", "lowshelf", "peaking", "peaking", "peaking", "highshelf"]);
    expect(context.workletNodes[0].options?.processorOptions).toEqual({ frameLength: 480, latencySamples: 1440 });
    expect(chain.latencyMs).toBe(3);
    expect(chain.noiseSuppressionState).toBe("loading");

    const worker = FakeWorker.instances[0];
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "init", attenuationDb: 18 }), expect.any(Array)));
    worker.onmessage?.({ data: { type: "ready" } } as MessageEvent);
    expect(chain.noiseSuppressionState).toBe("active");
    expect(chain.latencyMs).toBe(73);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    context.workletNodes[0].port.onmessage?.({ data: { type: "error", message: "boom" } } as MessageEvent);
    expect(chain.noiseSuppressionState).toBe("unavailable");
    worker.onerror?.({ message: "crash" } as ErrorEvent);
    expect(onChange).toHaveBeenCalledTimes(2);

    const edited = entries.map((entry) => {
      if (entry.type === "eq") return { ...entry, params: { bands: entry.params.bands.map((band, index) => index === 0 ? { ...band, enabled: false, gainDb: 6 } : band) } };
      if (entry.type === "gain") return { ...entry, params: { gainDb: -6 } };
      if (entry.type === "limiter") return { ...entry, params: { ...entry.params, lookaheadMs: 5 } };
      return entry;
    });
    chain.apply(chainSettings(edited, { noiseSuppressionAttenuationDb: 24 }));
    expect(context.biquads[2].gain.setTargetAtTime).toHaveBeenLastCalledWith(0, 0, expect.any(Number));
    expect(context.gains.some((node) => node.gain.setTargetAtTime.mock.lastCall?.[0] === 10 ** (-6 / 20))).toBe(true);
    expect(worker.postMessage).toHaveBeenCalledWith({ type: "attenuation", value: 24 });
    expect(chain.latencyMs).toBe(75);

    chain.dispose();
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(context.workletNodes.every((node) => node.disconnect.mock.calls.length > 0)).toBe(true);
    expect(context.close).toHaveBeenCalledOnce();
  });

  it("closes its context when the worklet modules fail to load", async () => {
    class BrokenContext extends FakeAudioContext {
      audioWorklet = { addModule: vi.fn(async () => { throw new Error("missing module"); }) };
    }
    vi.stubGlobal("AudioContext", BrokenContext);
    await expect(MicChain.create(vi.fn())).rejects.toThrow("missing module");
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledOnce();
  });
});
