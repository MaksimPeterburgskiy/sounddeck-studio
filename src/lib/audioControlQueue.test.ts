import { afterEach, describe, expect, it, vi } from "vitest";
import { createAudioControlQueue, persistControlLibrary } from "./audioControlQueue";
import { beginAudioConfiguration, trackAudioConfiguration, waitForAudioConfiguration, watchAudioDeviceChanges } from "./controlReadiness";
import { deferred, makeAudioSettings } from "./testing/webAudioFakes";
import type { AudioSettings, SoundLibrary } from "../types";

afterEach(() => vi.useRealTimers());

function setup(initial: Partial<AudioSettings> = {}) {
  let settings = makeAudioSettings(initial);
  const persist = vi.fn(async () => {});
  const waitForConfiguration = vi.fn(async () => {});
  const writeSettings = vi.fn((next: AudioSettings) => { settings = next; });
  const queue = createAudioControlQueue({ getSettings: () => settings, writeSettings, persist, waitForConfiguration });
  return { queue, persist, waitForConfiguration, writeSettings, getSettings: () => settings };
}

describe("external audio mutation FIFO", () => {
  it.each(["pending", "saved", "failed"])("releases a hung save at its deadline without rolling back its unknown outcome (%s)", async (outcome) => {
    const app = setup({ micVirtualVolume: 0.4 });
    const save = deferred<void>();
    app.persist.mockReturnValueOnce(save.promise);
    const cancellation = new AbortController();
    const first = app.queue.enqueue({ command: "volume.set", args: { bus: "micVirtual", value: 0.6 } }, cancellation.signal);
    const later = app.queue.enqueue({ command: "volume.adjust", args: { bus: "micVirtual", delta: 0.2 } });
    await vi.waitFor(() => expect(app.persist).toHaveBeenCalledOnce());
    cancellation.abort("operation-timeout");
    expect(await first).toEqual({ ok: false, code: "unavailable" });
    expect(await later).toEqual({ ok: true, data: { bus: "micVirtual", value: 0.8, muted: false } });
    expect(app.waitForConfiguration).toHaveBeenCalledOnce();
    if (outcome === "saved") save.resolve();
    if (outcome === "failed") save.reject(new Error("disk full"));
    await Promise.resolve();
    expect(app.getSettings().micVirtualVolume).toBe(0.8);
    expect(app.writeSettings).toHaveBeenCalledTimes(2);
  });

  it("acknowledges a saved mutation at its deadline without waiting for hung routing or applying a cancelled queued toggle", async () => {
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
    expect(app.persist).toHaveBeenCalledOnce();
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
    expect(app.persist).not.toHaveBeenCalled();
    expect(await app.queue.enqueue({ command: "setting.toggle", args: { key: "micPassthrough" } }))
      .toEqual({ ok: true, data: { key: "micPassthrough", value: false } });
    routing.resolve();
  });

  it.each(["settings", "devicechange"])("waits for pending %s routing before acknowledging a saved mutation and advancing the FIFO", async (source) => {
    vi.useFakeTimers();
    let settings = makeAudioSettings({ micPassthrough: false });
    const configuration = { current: null as Promise<void> | null };
    const save = deferred<void>();
    const routing = deferred<void>();
    const persist = vi.fn(async () => {}).mockReturnValueOnce(save.promise);
    const writeSettings = vi.fn((next: AudioSettings) => {
      settings = next;
      trackAudioConfiguration(configuration, Promise.resolve());
    });
    const queue = createAudioControlQueue({
      getSettings: () => settings, writeSettings, persist,
      waitForConfiguration: () => waitForAudioConfiguration(() => configuration.current)
    });
    const completed = vi.fn();
    const first = queue.enqueue({ command: "setting.toggle", args: { key: "micPassthrough" } }).then(completed);
    const later = queue.enqueue({ command: "volume.mute", args: { bus: "micVirtual" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(persist).toHaveBeenCalledOnce();
    const devices = new EventTarget() as MediaDevices;
    const retry = vi.fn(() => routing.promise);
    const cleanup = watchAudioDeviceChanges(devices, configuration, retry, async () => false);
    let complete: ReturnType<typeof beginAudioConfiguration> | undefined;
    if (source === "devicechange") devices.dispatchEvent(new Event("devicechange"));
    else complete = beginAudioConfiguration(configuration);
    save.resolve();
    await vi.advanceTimersByTimeAsync(599);
    expect(retry).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();
    expect(writeSettings).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    if (complete) complete(routing.promise);
    else expect(retry).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(completed).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledOnce();
    routing.resolve();
    await first;
    expect(completed).toHaveBeenCalledExactlyOnceWith({ ok: true, data: { key: "micPassthrough", value: true } });
    expect(await later).toEqual({ ok: true, data: { bus: "micVirtual", value: 1, muted: true } });
    expect(persist).toHaveBeenCalledTimes(2);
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
      expect(app.persist).toHaveBeenCalledTimes(expectedWrites);
      // Another configuration arriving during the wait must also be observed.
      const beforeLatest = configuration.current;
      trackAudioConfiguration(configuration, latest.promise);
      retry.resolve();
      await beforeLatest;
      await Promise.resolve();
      expect(replied).not.toHaveBeenCalled();
      expect(app.writeSettings).toHaveBeenCalledTimes(expectedWrites);
      expect(app.persist).toHaveBeenCalledTimes(expectedWrites);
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
    expect(app.persist).not.toHaveBeenCalled();
    expect(app.waitForConfiguration).toHaveBeenCalledTimes(4);
  });

  it.each([{ value: 0, delta: -0.05 }, { value: 1, delta: 0.05 }])("still saves and configures an adjustment that unmutes at $value", async ({ value, delta }) => {
    const app = setup({ micVirtualVolume: value, micVirtualMuted: true });
    expect(await app.queue.enqueue({ command: "volume.adjust", args: { bus: "micVirtual", delta } })).toEqual({ ok: true, data: { bus: "micVirtual", value, muted: false } });
    expect(app.writeSettings).toHaveBeenCalledOnce();
    expect(app.persist).toHaveBeenCalledOnce();
    expect(app.waitForConfiguration).toHaveBeenCalledOnce();
    // The next clamped adjustment is now a true no-op.
    await app.queue.enqueue({ command: "volume.adjust", args: { bus: "micVirtual", delta } });
    expect(app.writeSettings).toHaveBeenCalledOnce();
    expect(app.persist).toHaveBeenCalledOnce();
    expect(app.waitForConfiguration).toHaveBeenCalledTimes(2);
  });

  it("applies one mutation at a time and waits for both persistence and mute configuration before replying", async () => {
    const app = setup({ micVirtualVolume: 0.4 });
    const save = deferred<void>();
    const configuration = deferred<void>();
    app.persist.mockReturnValueOnce(save.promise);
    app.waitForConfiguration.mockReturnValueOnce(configuration.promise);
    const replied = vi.fn();
    const muted = app.queue.enqueue({ command: "volume.mute", args: { bus: "micVirtual" } }).then(replied);
    const later = app.queue.enqueue({ command: "volume.adjust", args: { bus: "micVirtual", delta: 0.2 } });
    await vi.waitFor(() => expect(app.persist).toHaveBeenCalledOnce());
    expect(app.getSettings().micVirtualMuted).toBe(true);
    expect(app.writeSettings).toHaveBeenCalledOnce();
    expect(app.waitForConfiguration).not.toHaveBeenCalled();
    save.resolve();
    await vi.waitFor(() => expect(app.waitForConfiguration).toHaveBeenCalledOnce());
    expect(replied).not.toHaveBeenCalled();
    expect(app.writeSettings).toHaveBeenCalledOnce();
    configuration.resolve();
    await muted;
    expect(replied).toHaveBeenCalledExactlyOnceWith({ ok: true, data: { bus: "micVirtual", value: 0.4, muted: true } });
    expect(await later).toEqual({ ok: true, data: { bus: "micVirtual", value: 0.6, muted: false } });
  });

  it("reports a persisted mutation as applied when audio configuration rejects and continues the FIFO", async () => {
    const app = setup({ micVirtualVolume: 0.4, micVirtualMuted: true });
    const configuration = deferred<void>();
    app.waitForConfiguration.mockReturnValueOnce(configuration.promise);
    const replied = vi.fn();
    const applied = app.queue.enqueue({ command: "volume.set", args: { bus: "micVirtual", value: 0.6 } }).then(replied);
    const later = app.queue.enqueue({ command: "volume.mute", args: { bus: "micVirtual" } });
    await vi.waitFor(() => expect(app.waitForConfiguration).toHaveBeenCalledOnce());
    expect(app.persist).toHaveBeenCalledOnce();
    expect(app.writeSettings).toHaveBeenCalledOnce();
    expect(replied).not.toHaveBeenCalled();
    expect(app.getSettings().micVirtualVolume).toBe(0.6);
    expect(app.getSettings().micVirtualMuted).toBe(false);

    configuration.reject(new Error("audio device unavailable"));
    await applied;
    expect(replied).toHaveBeenCalledExactlyOnceWith({ ok: true, data: { bus: "micVirtual", value: 0.6, muted: false } });
    expect(await later).toEqual({ ok: true, data: { bus: "micVirtual", value: 0.6, muted: true } });
    expect(app.persist).toHaveBeenCalledTimes(2);
    expect(app.waitForConfiguration).toHaveBeenCalledTimes(2);
    expect(app.writeSettings.mock.calls.map(([settings]) => ({ value: settings.micVirtualVolume, muted: settings.micVirtualMuted })))
      .toEqual([{ value: 0.6, muted: false }, { value: 0.6, muted: true }]);
    expect(app.getSettings().micVirtualVolume).toBe(0.6);
    expect(app.getSettings().micVirtualMuted).toBe(true);
  });

  it.each([false, true])("skips a disconnected client's queued mutation without blocking later clients (unchanged: %s)", async (unchanged) => {
    const app = setup({ micVirtualVolume: 0.4, micPassthrough: false });
    const save = deferred<void>();
    app.persist.mockReturnValueOnce(save.promise);
    const first = app.queue.enqueue({ command: "volume.mute", args: { bus: "micVirtual", muted: true } });
    const cancellation = new AbortController();
    const cancelled = app.queue.enqueue(unchanged
      ? { command: "volume.mute", args: { bus: "micVirtual", muted: true } }
      : { command: "volume.adjust", args: { bus: "micVirtual", delta: 0.2 } }, cancellation.signal);
    const later = app.queue.enqueue({ command: "setting.toggle", args: { key: "micPassthrough" } });
    await vi.waitFor(() => expect(app.persist).toHaveBeenCalledOnce());
    cancellation.abort();
    save.resolve();
    expect(await first).toEqual({ ok: true, data: { bus: "micVirtual", value: 0.4, muted: true } });
    expect(await cancelled).toEqual({ ok: false, code: "unavailable" });
    expect(await later).toEqual({ ok: true, data: { key: "micPassthrough", value: true } });
    expect(app.persist).toHaveBeenCalledTimes(2);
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
    expect(app.persist).not.toHaveBeenCalled();
    expect(app.waitForConfiguration).not.toHaveBeenCalled();
  });

  it("finishes an applied mutation's save and configuration after its client disconnects", async () => {
    const app = setup({ micVirtualVolume: 0.4 });
    const save = deferred<void>();
    const configuration = deferred<void>();
    app.persist.mockReturnValueOnce(save.promise);
    app.waitForConfiguration.mockReturnValueOnce(configuration.promise);
    const cancellation = new AbortController();
    const replied = vi.fn();
    const applied = app.queue.enqueue({ command: "volume.adjust", args: { bus: "micVirtual", delta: 0.2 } }, cancellation.signal).then(replied);
    await vi.waitFor(() => expect(app.persist).toHaveBeenCalledOnce());
    cancellation.abort();
    expect(app.getSettings().micVirtualVolume).toBe(0.6);
    save.resolve();
    await vi.waitFor(() => expect(app.waitForConfiguration).toHaveBeenCalledOnce());
    expect(replied).not.toHaveBeenCalled();
    configuration.resolve();
    await applied;
    expect(replied).toHaveBeenCalledExactlyOnceWith({ ok: true, data: { bus: "micVirtual", value: 0.6, muted: false } });
    expect(app.writeSettings).toHaveBeenCalledOnce();
  });

  it("rolls back an applied mutation's failed save after its client disconnects", async () => {
    const app = setup({ micVirtualVolume: 0.4, micVirtualMuted: true });
    const save = deferred<void>();
    app.persist.mockReturnValueOnce(save.promise);
    const cancellation = new AbortController();
    const applied = app.queue.enqueue({ command: "volume.set", args: { bus: "micVirtual", value: 0.6 } }, cancellation.signal);
    await vi.waitFor(() => expect(app.persist).toHaveBeenCalledOnce());
    cancellation.abort();
    save.reject(new Error("disk full"));
    expect(await applied).toEqual({ ok: false, code: "internal-error" });
    expect(app.getSettings().micVirtualVolume).toBe(0.4);
    expect(app.getSettings().micVirtualMuted).toBe(true);
    expect(app.waitForConfiguration).toHaveBeenCalledOnce();
  });

  it("restores a failed toggle before applying a queued same-value write", async () => {
    const app = setup({ micPassthrough: false });
    const save = deferred<void>();
    const rollbackConfiguration = deferred<void>();
    app.persist.mockReturnValueOnce(save.promise);
    app.waitForConfiguration.mockReturnValueOnce(rollbackConfiguration.promise);
    const failed = app.queue.enqueue({ command: "setting.toggle", args: { key: "micPassthrough" } });
    const later = app.queue.enqueue({ command: "setting.set", args: { key: "micPassthrough", value: true } });
    await vi.waitFor(() => expect(app.persist).toHaveBeenCalledOnce());
    save.reject(new Error("disk full"));
    await vi.waitFor(() => expect(app.waitForConfiguration).toHaveBeenCalledOnce());
    expect(app.getSettings().micPassthrough).toBe(false);
    expect(app.persist).toHaveBeenCalledOnce();
    rollbackConfiguration.resolve();
    expect(await failed).toEqual({ ok: false, code: "internal-error" });
    expect(await later).toEqual({ ok: true, data: { key: "micPassthrough", value: true } });
    expect(app.writeSettings.mock.calls.map(([settings]) => settings.micPassthrough)).toEqual([true, false, true]);
  });

  it("preserves a later same-value UI write while restoring other failed fields", async () => {
    const app = setup({ micVirtualVolume: 0.4, micVirtualMuted: true });
    const save = deferred<void>();
    app.persist.mockReturnValueOnce(save.promise);
    const failed = app.queue.enqueue({ command: "volume.set", args: { bus: "micVirtual", value: 0.6 } });
    await vi.waitFor(() => expect(app.persist).toHaveBeenCalledOnce());
    app.queue.recordWrites(["micVirtualVolume", "monitorDeviceId"]);
    app.writeSettings({ ...app.getSettings(), micVirtualVolume: 0.6, monitorDeviceId: "new-headphones" });
    save.reject(new Error("disk full"));
    expect(await failed).toEqual({ ok: false, code: "internal-error" });
    expect(app.getSettings()).toEqual(makeAudioSettings({ micVirtualVolume: 0.6, micVirtualMuted: true, monitorDeviceId: "new-headphones" }));
  });
});

describe("external control library persistence", () => {
  it.each(["saved", "failed"])("leaves a timed-out snapshot eligible for UI persistence even after a late save settles (%s)", async (outcome) => {
    const snapshot: SoundLibrary = { version: 1, activeBoardId: "", boards: [], settings: makeAudioSettings() };
    const savedLibraries = new WeakSet<SoundLibrary>();
    const save = deferred<{ ok: boolean }>();
    const cancellation = new AbortController();
    const saveLibrary = vi.fn(async (_library: SoundLibrary) => ({ ok: true })).mockReturnValueOnce(save.promise);
    // The normal persistence path retries the current snapshot without an edit.
    const retry = vi.fn(() => {
      if (!savedLibraries.has(snapshot)) void saveLibrary(snapshot);
    });
    const saving = persistControlLibrary(snapshot, savedLibraries, saveLibrary, cancellation.signal, retry);
    expect(savedLibraries.has(snapshot)).toBe(true);
    cancellation.abort("operation-timeout");
    await expect(saving).rejects.toThrow("Control operation cancelled");
    expect(savedLibraries.has(snapshot)).toBe(false);
    expect(retry).toHaveBeenCalledOnce();
    expect(saveLibrary).toHaveBeenCalledTimes(2);
    expect(saveLibrary).toHaveBeenLastCalledWith(snapshot);
    if (outcome === "saved") save.resolve({ ok: true });
    else save.reject(new Error("disk full"));
    await Promise.resolve();
    expect(savedLibraries.has(snapshot)).toBe(false);
    expect(retry).toHaveBeenCalledOnce();
    expect(saveLibrary).toHaveBeenCalledTimes(2);
  });

  it.each(["reject", "not-ok"])("releases a failed control save for UI persistence (%s)", async (failure) => {
    let library: SoundLibrary = { version: 1, activeBoardId: "edited-board", boards: [], settings: makeAudioSettings({ micPassthrough: false }) };
    const savedLibraries = new WeakSet<SoundLibrary>();
    const save = deferred<{ ok: boolean }>();
    const saveLibrary = vi.fn(async (_snapshot: SoundLibrary) => ({ ok: true })).mockReturnValueOnce(save.promise);
    const writeSettings = vi.fn((settings: AudioSettings) => { library = { ...library, settings }; });
    const queue = createAudioControlQueue({
      getSettings: () => library.settings,
      writeSettings,
      persist: () => persistControlLibrary(library, savedLibraries, saveLibrary),
      waitForConfiguration: async () => {}
    });
    // No-op commands skip saving, so use a real change that is rolled back on failure.
    const failed = queue.enqueue({ command: "setting.set", args: { key: "micPassthrough", value: true } });
    await vi.waitFor(() => expect(saveLibrary).toHaveBeenCalledOnce());
    const snapshot = library;
    expect(savedLibraries.has(snapshot)).toBe(true);
    if (failure === "reject") save.reject(new Error("disk full"));
    else save.resolve({ ok: false });
    expect(await failed).toEqual({ ok: false, code: "internal-error" });
    expect(writeSettings).toHaveBeenCalledTimes(2);
    expect(library.settings.micPassthrough).toBe(false);
    expect(library.activeBoardId).toBe("edited-board");
    expect(savedLibraries.has(snapshot)).toBe(false);
  });

  it("keeps successfully saved snapshots excluded from UI persistence", async () => {
    const snapshot: SoundLibrary = { version: 1, activeBoardId: "", boards: [], settings: makeAudioSettings() };
    const savedLibraries = new WeakSet<SoundLibrary>();
    const retry = vi.fn();
    await persistControlLibrary(snapshot, savedLibraries, async () => ({ ok: true }), undefined, retry);
    expect(retry).not.toHaveBeenCalled();
    expect(savedLibraries.has(snapshot)).toBe(true);
  });
});
