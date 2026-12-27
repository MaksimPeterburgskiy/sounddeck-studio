import { afterEach, describe, expect, it, vi } from "vitest";
import { createAudioControlQueue } from "./audioControlQueue";
import { beginAudioConfiguration, trackAudioConfiguration, waitForAudioConfiguration, watchAudioDeviceChanges } from "./controlReadiness";
import { deferred, makeAudioSettings } from "./testing/webAudioFakes";
import type { AudioSettings } from "../types";

afterEach(() => vi.useRealTimers());

function setup(initial: Partial<AudioSettings> = {}) {
  let settings = makeAudioSettings(initial);
  const waitForConfiguration = vi.fn(async () => {});
  const writeSettings = vi.fn((next: AudioSettings) => { settings = next; });
  const queue = createAudioControlQueue({ getSettings: () => settings, writeSettings, waitForConfiguration });
  return { queue, waitForConfiguration, writeSettings, getSettings: () => settings };
}

describe("external audio mutation FIFO", () => {
  it("acknowledges an applied mutation at its deadline without waiting for hung routing or applying a cancelled queued toggle", async () => {
    const app = setup({ micPassthrough: false });
    const routing = deferred<void>();
    app.waitForConfiguration.mockReturnValueOnce(routing.promise);
    const appliedController = new AbortController();
    const queuedController = new AbortController();
    const applied = app.queue.enqueue({ command: "setting.toggle", args: { key: "micPassthrough" } }, appliedController.signal);
    const queued = app.queue.enqueue({ command: "setting.toggle", args: { key: "micPassthrough" } }, queuedController.signal);
    await vi.waitFor(() => expect(app.waitForConfiguration).toHaveBeenCalledOnce());
    appliedController.abort("operation-timeout");
    queuedController.abort("operation-timeout");
    expect(await applied).toEqual({ ok: true, data: { key: "micPassthrough", value: true } });
    expect(await queued).toEqual({ ok: false, code: "unavailable" });
    expect(app.getSettings().micPassthrough).toBe(true);
    expect(await app.queue.enqueue({ command: "setting.toggle", args: { key: "micPassthrough" } }))
      .toEqual({ ok: true, data: { key: "micPassthrough", value: false } });
    routing.resolve();
    await Promise.resolve();
    expect(app.getSettings().micPassthrough).toBe(false);
  });

  it("ends an unchanged command's routing wait at its deadline even after a disconnect", async () => {
    const app = setup({ micPassthrough: true });
    const routing = deferred<void>();
    app.waitForConfiguration.mockReturnValueOnce(routing.promise);
    const request = new AbortController();
    const deadline = new AbortController();
    const unchanged = app.queue.enqueue({ command: "setting.set", args: { key: "micPassthrough", value: true } }, request.signal, deadline.signal);
    await vi.waitFor(() => expect(app.waitForConfiguration).toHaveBeenCalledOnce());
    request.abort();
    deadline.abort("operation-timeout");
    expect(await unchanged).toEqual({ ok: true, data: { key: "micPassthrough", value: true } });
    expect(await app.queue.enqueue({ command: "setting.toggle", args: { key: "micPassthrough" } }))
      .toEqual({ ok: true, data: { key: "micPassthrough", value: false } });
    routing.resolve();
  });

  it("ends an unchanged command's routing wait at its deadline so later commands proceed", async () => {
    const app = setup({ micPassthrough: true });
    const routing = deferred<void>();
    app.waitForConfiguration.mockReturnValueOnce(routing.promise);
    const controller = new AbortController();
    const unchanged = app.queue.enqueue({ command: "setting.set", args: { key: "micPassthrough", value: true } }, controller.signal);
    await vi.waitFor(() => expect(app.waitForConfiguration).toHaveBeenCalledOnce());
    controller.abort("operation-timeout");
    expect(await unchanged).toEqual({ ok: true, data: { key: "micPassthrough", value: true } });
    expect(await app.queue.enqueue({ command: "setting.toggle", args: { key: "micPassthrough" } }))
      .toEqual({ ok: true, data: { key: "micPassthrough", value: false } });
    routing.resolve();
  });

  it.each(["settings", "devicechange"])("waits for pending %s routing before acknowledging an applied mutation and advancing the FIFO", async (source) => {
    vi.useFakeTimers();
    let settings = makeAudioSettings({ micPassthrough: false });
    const configuration = { current: null as Promise<void> | null };
    const started = deferred<void>();
    const routing = deferred<void>();
    const writeSettings = vi.fn((next: AudioSettings) => {
      settings = next;
      trackAudioConfiguration(configuration, started.promise);
    });
    const queue = createAudioControlQueue({
      getSettings: () => settings, writeSettings,
      waitForConfiguration: () => waitForAudioConfiguration(() => configuration.current)
    });
    const completed = vi.fn();
    const first = queue.enqueue({ command: "setting.toggle", args: { key: "micPassthrough" } }).then(completed);
    const later = queue.enqueue({ command: "volume.mute", args: { bus: "micVirtual" } });
    await vi.advanceTimersByTimeAsync(0);
    const devices = new EventTarget() as MediaDevices;
    const retry = vi.fn(() => routing.promise);
    const cleanup = watchAudioDeviceChanges(devices, configuration, retry);
    let complete: ReturnType<typeof beginAudioConfiguration> | undefined;
    if (source === "devicechange") devices.dispatchEvent(new Event("devicechange"));
    else complete = beginAudioConfiguration(configuration);
    started.resolve();
    await vi.advanceTimersByTimeAsync(599);
    expect(retry).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();
    expect(writeSettings).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    if (complete) complete(routing.promise);
    else expect(retry).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(completed).not.toHaveBeenCalled();
    routing.resolve();
    await first;
    expect(completed).toHaveBeenCalledExactlyOnceWith({ ok: true, data: { key: "micPassthrough", value: true } });
    expect(await later).toEqual({ ok: true, data: { bus: "micVirtual", value: 1, muted: true } });
    cleanup();
  });

  it.each([false, true])("holds replies and later mutations until tracked device retries and overlapping configuration settle (unchanged: %s)", async (unchanged) => {
    const app = setup({ micVirtualVolume: 0.4, micVirtualMuted: unchanged, micPassthrough: false });
    const expectedWrites = unchanged ? 0 : 1;
    const refresh = deferred<void>();
    const retry = deferred<void>();
    const configured = deferred<void>();
    const latest = deferred<void>();
    const configuration: { current: Promise<void> | null } = { current: null };
    const retryDevices = vi.fn(() => retry.promise);
    trackAudioConfiguration(configuration, refresh.promise.then(retryDevices));
    // A settings write must retain an already pending device refresh/retry.
    trackAudioConfiguration(configuration, configured.promise);
    app.waitForConfiguration.mockImplementation(() => waitForAudioConfiguration(() => configuration.current));
    const replied = vi.fn();
    const first = app.queue.enqueue({ command: "volume.mute", args: { bus: "micVirtual", muted: true } }).then(replied);
    const later = app.queue.enqueue({ command: "setting.toggle", args: { key: "micPassthrough" } });
    try {
      await vi.waitFor(() => expect(app.waitForConfiguration).toHaveBeenCalledOnce());
      configured.resolve();
      refresh.resolve();
      await vi.waitFor(() => expect(retryDevices).toHaveBeenCalledOnce());
      expect(replied).not.toHaveBeenCalled();
      expect(app.writeSettings).toHaveBeenCalledTimes(expectedWrites);
      // Another configuration arriving during the wait must also be observed.
      const beforeLatest = configuration.current;
      trackAudioConfiguration(configuration, latest.promise);
      retry.resolve();
      await beforeLatest;
      await Promise.resolve();
      expect(replied).not.toHaveBeenCalled();
      expect(app.writeSettings).toHaveBeenCalledTimes(expectedWrites);
      latest.resolve();
      await first;
      expect(replied).toHaveBeenCalledExactlyOnceWith({ ok: true, data: { bus: "micVirtual", value: 0.4, muted: true } });
      expect(await later).toEqual({ ok: true, data: { key: "micPassthrough", value: true } });
      expect(app.writeSettings).toHaveBeenCalledTimes(expectedWrites + 1);
    } finally {
      refresh.resolve();
      retry.resolve();
      configured.resolve();
      latest.resolve();
      await Promise.all([first, later]);
    }
  });

  it("acknowledges unchanged settings without writing, persisting, or reconfiguring", async () => {
    const app = setup({ micVirtualVolume: 1, soundboardMonitorVolume: 0, soundboardMonitorMuted: true, micPassthrough: false });
    const previous = app.getSettings();
    expect(await app.queue.enqueue({ command: "volume.adjust", args: { bus: "micVirtual", delta: 0.05 } })).toEqual({ ok: true, data: { bus: "micVirtual", value: 1, muted: false } });
    expect(await app.queue.enqueue({ command: "volume.set", args: { bus: "micVirtual", value: 1 } })).toEqual({ ok: true, data: { bus: "micVirtual", value: 1, muted: false } });
    expect(await app.queue.enqueue({ command: "volume.mute", args: { bus: "soundboardMonitor", muted: true } })).toEqual({ ok: true, data: { bus: "soundboardMonitor", value: 0, muted: true } });
    expect(await app.queue.enqueue({ command: "setting.set", args: { key: "micPassthrough", value: false } })).toEqual({ ok: true, data: { key: "micPassthrough", value: false } });
    expect(app.getSettings()).toBe(previous);
    expect(app.writeSettings).not.toHaveBeenCalled();
    expect(app.waitForConfiguration).toHaveBeenCalledTimes(4);
  });

  it.each([{ value: 0, delta: -0.05 }, { value: 1, delta: 0.05 }])("still applies and configures an adjustment that unmutes at $value", async ({ value, delta }) => {
    const app = setup({ micVirtualVolume: value, micVirtualMuted: true });
    expect(await app.queue.enqueue({ command: "volume.adjust", args: { bus: "micVirtual", delta } })).toEqual({ ok: true, data: { bus: "micVirtual", value, muted: false } });
    expect(app.writeSettings).toHaveBeenCalledOnce();
    expect(app.waitForConfiguration).toHaveBeenCalledOnce();
    // The next clamped adjustment is now a true no-op.
    await app.queue.enqueue({ command: "volume.adjust", args: { bus: "micVirtual", delta } });
    expect(app.writeSettings).toHaveBeenCalledOnce();
    expect(app.waitForConfiguration).toHaveBeenCalledTimes(2);
  });

  it("applies one mutation at a time and waits for mute configuration before replying", async () => {
    const app = setup({ micVirtualVolume: 0.4 });
    const configuration = deferred<void>();
    app.waitForConfiguration.mockReturnValueOnce(configuration.promise);
    const replied = vi.fn();
    const muted = app.queue.enqueue({ command: "volume.mute", args: { bus: "micVirtual" } }).then(replied);
    const later = app.queue.enqueue({ command: "volume.adjust", args: { bus: "micVirtual", delta: 0.2 } });
    await vi.waitFor(() => expect(app.writeSettings).toHaveBeenCalledOnce());
    expect(app.getSettings().micVirtualMuted).toBe(true);
    await vi.waitFor(() => expect(app.waitForConfiguration).toHaveBeenCalledOnce());
    expect(replied).not.toHaveBeenCalled();
    expect(app.writeSettings).toHaveBeenCalledOnce();
    configuration.resolve();
    await muted;
    expect(replied).toHaveBeenCalledExactlyOnceWith({ ok: true, data: { bus: "micVirtual", value: 0.4, muted: true } });
    expect(await later).toEqual({ ok: true, data: { bus: "micVirtual", value: 0.6, muted: false } });
  });

  it("reports the applied mutation when audio configuration rejects and continues the FIFO", async () => {
    const app = setup({ micVirtualVolume: 0.4, micVirtualMuted: true });
    const configuration = deferred<void>();
    app.waitForConfiguration.mockReturnValueOnce(configuration.promise);
    const replied = vi.fn();
    const applied = app.queue.enqueue({ command: "volume.set", args: { bus: "micVirtual", value: 0.6 } }).then(replied);
    const later = app.queue.enqueue({ command: "volume.mute", args: { bus: "micVirtual" } });
    await vi.waitFor(() => expect(app.waitForConfiguration).toHaveBeenCalledOnce());
    expect(app.writeSettings).toHaveBeenCalledOnce();
    expect(replied).not.toHaveBeenCalled();
    expect(app.getSettings().micVirtualVolume).toBe(0.6);
    expect(app.getSettings().micVirtualMuted).toBe(false);

    configuration.reject(new Error("audio device unavailable"));
    await applied;
    expect(replied).toHaveBeenCalledExactlyOnceWith({ ok: true, data: { bus: "micVirtual", value: 0.6, muted: false } });
    expect(await later).toEqual({ ok: true, data: { bus: "micVirtual", value: 0.6, muted: true } });
    expect(app.waitForConfiguration).toHaveBeenCalledTimes(2);
    expect(app.writeSettings.mock.calls.map(([settings]) => ({ value: settings.micVirtualVolume, muted: settings.micVirtualMuted })))
      .toEqual([{ value: 0.6, muted: false }, { value: 0.6, muted: true }]);
    expect(app.getSettings().micVirtualVolume).toBe(0.6);
    expect(app.getSettings().micVirtualMuted).toBe(true);
  });

  it.each([false, true])("skips a disconnected client's queued mutation without blocking later clients (unchanged: %s)", async (unchanged) => {
    const app = setup({ micVirtualVolume: 0.4, micPassthrough: false });
    const routing = deferred<void>();
    app.waitForConfiguration.mockReturnValueOnce(routing.promise);
    const first = app.queue.enqueue({ command: "volume.mute", args: { bus: "micVirtual", muted: true } });
    const cancellation = new AbortController();
    const cancelled = app.queue.enqueue(unchanged
      ? { command: "volume.mute", args: { bus: "micVirtual", muted: true } }
      : { command: "volume.adjust", args: { bus: "micVirtual", delta: 0.2 } }, cancellation.signal);
    const later = app.queue.enqueue({ command: "setting.toggle", args: { key: "micPassthrough" } });
    await vi.waitFor(() => expect(app.writeSettings).toHaveBeenCalledOnce());
    cancellation.abort();
    routing.resolve();
    expect(await first).toEqual({ ok: true, data: { bus: "micVirtual", value: 0.4, muted: true } });
    expect(await cancelled).toEqual({ ok: false, code: "unavailable" });
    expect(await later).toEqual({ ok: true, data: { key: "micPassthrough", value: true } });
    expect(app.writeSettings).toHaveBeenCalledTimes(2);
    expect(app.getSettings().micVirtualVolume).toBe(0.4);
    expect(app.getSettings().micVirtualMuted).toBe(true);
  });

  it.each([false, true])("rejects an already cancelled mutation before reading or writing settings (unchanged: %s)", async (unchanged) => {
    const app = setup({ micPassthrough: false });
    const cancellation = new AbortController();
    cancellation.abort();
    expect(await app.queue.enqueue(unchanged
      ? { command: "setting.set", args: { key: "micPassthrough", value: false } }
      : { command: "setting.toggle", args: { key: "micPassthrough" } }, cancellation.signal)).toEqual({ ok: false, code: "unavailable" });
    expect(app.writeSettings).not.toHaveBeenCalled();
    expect(app.waitForConfiguration).not.toHaveBeenCalled();
  });

  it("finishes an applied mutation's configuration after its client disconnects", async () => {
    const app = setup({ micVirtualVolume: 0.4 });
    const configuration = deferred<void>();
    app.waitForConfiguration.mockReturnValueOnce(configuration.promise);
    const cancellation = new AbortController();
    const replied = vi.fn();
    const applied = app.queue.enqueue({ command: "volume.adjust", args: { bus: "micVirtual", delta: 0.2 } }, cancellation.signal).then(replied);
    await vi.waitFor(() => expect(app.writeSettings).toHaveBeenCalledOnce());
    cancellation.abort();
    expect(app.getSettings().micVirtualVolume).toBe(0.6);
    await vi.waitFor(() => expect(app.waitForConfiguration).toHaveBeenCalledOnce());
    expect(replied).not.toHaveBeenCalled();
    configuration.resolve();
    await applied;
    expect(replied).toHaveBeenCalledExactlyOnceWith({ ok: true, data: { bus: "micVirtual", value: 0.6, muted: false } });
    expect(app.writeSettings).toHaveBeenCalledOnce();
  });
});
