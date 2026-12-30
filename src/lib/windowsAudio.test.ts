import { describe, expect, it } from "vitest";
import { applyWindowsAudioState, createWindowsCableMatcher, endpointDisplayName, isDirectMic, managedBackendForPlatform, shouldPauseCableEcho, windowsCableCandidate, windowsCableStatus } from "./windowsAudio";
import type { AudioDeviceStatus } from "./audioEngine";
import { normalizeLibrary } from "./model";
import type { SoundLibrary, WindowsAudioState } from "../types";

const state: WindowsAudioState = {
  backend: "windows-apo", endpointId: "native-mic", microphones: [], references: [],
  setupAvailable: true, cableInstalled: true, armed: true, otherUser: false
};

const settings = normalizeLibrary({ version: 1, activeBoardId: "", boards: [], settings: {
  virtualBackend: "windows-vbcable", virtualOutputMode: "managed", virtualOutputDeviceId: "old-browser-sink",
  micVirtualMuted: true, microphoneDeviceId: "browser-mic", monitorDeviceId: "headphones", noiseSuppressionEnabled: true
} as SoundLibrary["settings"] }).settings;

describe("managed Windows route", () => {
  it("pauses echo cancellation only when the Windows default speaker conflicts with the managed cable", () => {
    const output = (deviceId: string, label: string) => ({ kind: "audiooutput", deviceId, label } as MediaDeviceInfo);
    const regular = output("regular", "Podcast (VB-Audio Virtual Cable)");
    const other = output("other", "CABLE Input (VB-Audio Virtual Cable)");
    const devices = (label: string) => [output("default", "Default - " + label), other, regular];
    const echo = { ...settings, echoCancellationEnabled: true, virtualOutputDeviceId: regular.deviceId };
    const conflict = devices(other.label);
    expect(shouldPauseCableEcho(echo, conflict)).toBe(true);
    // Windows clears the selection while the regular speaker is busy.
    expect(shouldPauseCableEcho({ ...echo, virtualOutputDeviceId: "" }, conflict)).toBe(true);
    expect(shouldPauseCableEcho(echo, devices(regular.label))).toBe(false);
    expect(shouldPauseCableEcho(echo, devices("Headphones (USB)"))).toBe(false);
    expect(shouldPauseCableEcho(echo, devices("CABLE-A Input (VB-Audio Cable A)"))).toBe(false);
    expect(shouldPauseCableEcho({ ...echo, virtualOutputMode: "manual" }, conflict)).toBe(false);
    expect(shouldPauseCableEcho({ ...echo, virtualBackend: "windows-apo" }, conflict)).toBe(false);
    expect(shouldPauseCableEcho({ ...echo, echoCancellationEnabled: false }, conflict)).toBe(false);
  });

  it("waits for a verified selection on startup even with legacy sends already enabled", () => {
    const legacy = { ...settings, micPassthrough: true, micVirtualMuted: false, soundboardToVirtualMic: true,
      directMicEndpointId: "stale-mic" };
    const failed = { ...state, scanFailed: true };
    const pending = applyWindowsAudioState(legacy, failed, "startup");
    expect(isDirectMic(pending)).toBe(true);
    expect(pending).toMatchObject({ directMicEndpointId: "", virtualOutputDeviceId: "", micPassthrough: true });
    const direct = applyWindowsAudioState(pending, state);
    expect(direct.directMicEndpointId).toBe("native-mic");
    expect(applyWindowsAudioState(direct, failed)).toBe(direct);
    const cable = { ...state, backend: "windows-vbcable" as const };
    expect(applyWindowsAudioState(pending, cable)).toEqual(applyWindowsAudioState(legacy, cable, "startup"));
    expect(applyWindowsAudioState(legacy, cable, "startup").virtualOutputDeviceId).toBe("");
    const manual = { ...legacy, virtualOutputMode: "manual" as const };
    expect(applyWindowsAudioState(manual, failed, "startup")).toBe(manual);
  });

  it("migrates the old cable default without erasing monitoring, voice settings or the backup input", () => {
    const updated = applyWindowsAudioState(settings, state);
    expect(isDirectMic(updated)).toBe(true);
    expect(updated).toEqual({ ...settings, virtualBackend: "windows-apo", virtualOutputDeviceId: "", directMicEndpointId: "native-mic" });
    expect(applyWindowsAudioState(updated, { ...state, otherUser: true }).directMicEndpointId).toBe("");
  });

  it("keeps a selected backup across refresh and waits for its own sink even if it is temporarily missing", () => {
    expect(applyWindowsAudioState(settings, { ...state, scanFailed: true })).toBe(settings);
    const cable = { ...state, backend: "windows-vbcable" as const, cableInstalled: false };
    const updated = applyWindowsAudioState(settings, cable);
    expect(updated.virtualOutputDeviceId).toBe("old-browser-sink");
    expect(isDirectMic(updated)).toBe(false);
    const previous = applyWindowsAudioState(settings, state);
    expect(applyWindowsAudioState(previous, cable)).toMatchObject({
      virtualBackend: "windows-vbcable", directMicEndpointId: "", virtualOutputDeviceId: ""
    });
  });

  it("preserves manual routes until an explicit choice and keeps other platforms independent", () => {
    const manual = { ...settings, virtualOutputMode: "manual" as const };
    expect(applyWindowsAudioState(manual, state)).toBe(manual);
    for (const action of ["Recover", "Repair", "Detach"] as const) {
      expect(applyWindowsAudioState(manual, state, action)).toBe(manual);
    }
    expect(isDirectMic(applyWindowsAudioState(manual, state, "UseDirect"))).toBe(true);
    expect(managedBackendForPlatform("darwin")).toBe("macos-bundled-blackhole");
    expect(managedBackendForPlatform("linux")).toBe("linux-managed-pactl");
    expect(managedBackendForPlatform("unknown")).toBe("manual");
    expect(managedBackendForPlatform("win32")).toBe("windows-apo");
  });

  it("resolves the browser sink in the initial route and immediately after switching to backup", () => {
    const cable = { ...state, backend: "windows-vbcable" as const, cableReady: true };
    const devices = [
      { kind: "audiooutput", deviceId: "user-a", label: "CABLE-A Input (VB-Audio Cable A)" },
      { kind: "audiooutput", deviceId: "stereo", label: "CABLE Input (VB-Audio Virtual Cable)" }
    ] as MediaDeviceInfo[];
    const direct = applyWindowsAudioState(settings, state);
    expect(applyWindowsAudioState(settings, cable, "startup", devices).virtualOutputDeviceId).toBe("stereo");
    expect(applyWindowsAudioState(direct, cable, "InstallCable", devices).virtualOutputDeviceId).toBe("stereo");
    expect(applyWindowsAudioState(settings, cable, "refresh", []).virtualOutputDeviceId).toBe("");
    expect(applyWindowsAudioState(settings, { ...cable, cableReady: false }, "startup", devices).virtualOutputDeviceId).toBe("");
    expect(applyWindowsAudioState(settings, { ...cable, standaloneCable: true }, "startup", devices.slice(0, 1))
      .virtualOutputDeviceId).toBe("user-a");
  });

  it("disambiguates identical endpoint names", () => {
    const a = { id: "{abc555}", label: "USB Audio", communications: false };
    const b = { ...a, id: "{def666}" };
    expect(endpointDisplayName([a], a)).toBe(a.label);
    expect(endpointDisplayName([a, b], a)).not.toEqual(endpointDisplayName([a, b], b));
  });
});

describe("switching back to VB-CABLE", () => {
  const mic = { id: "windows-mic", label: "Mic (USB)", communications: false };
  const cable = { ...state, backend: "windows-vbcable" as const, cableReady: true, microphones: [mic] };
  const input = (deviceId: string, label: string) => ({ deviceId, kind: "audioinput", label, groupId: "shared" } as MediaDeviceInfo);
  const physical = input("new", mic.label + " (1234:abcd)");
  const capture = input("capture", "Voice chat (VB-Audio Virtual Cable)");
  const devices = [input("default", "Default - " + capture.label), input("communications", physical.label), capture, physical,
    { kind: "audiooutput", deviceId: "cable", label: "CABLE Input (VB-Audio Virtual Cable)" } as MediaDeviceInfo];
  const saved = { ...settings, microphoneDeviceLabel: physical.label };

  it.each(["startup", "InstallCable", "refresh"] as const)("recovers the unique legacy mic on %s without changing send or mute settings", source => {
    const restored = applyWindowsAudioState(saved, cable, source, devices);
    expect(restored).toEqual({ ...saved, directMicEndpointId: "", virtualOutputDeviceId: "cable",
      microphoneDeviceId: physical.deviceId, microphoneEndpointId: mic.id });
    const renamed = { ...mic, label: "Desk (USB)" };
    const refreshed = applyWindowsAudioState(restored, { ...cable, microphones: [renamed] }, "refresh",
      [input("third", renamed.label), input("other", physical.label)]);
    expect(refreshed).toMatchObject({ microphoneDeviceId: "third", microphoneDeviceLabel: renamed.label, microphoneEndpointId: mic.id });
  });

  it("leaves default, disconnected and ambiguous choices alone instead of guessing from a shared group or a reused name", () => {
    expect(applyWindowsAudioState({ ...saved, microphoneDeviceId: "" }, cable, "startup", devices).microphoneDeviceId).toBe("");
    const duplicates = [...devices, input("duplicate", physical.label)];
    const pinned = { ...saved, microphoneEndpointId: mic.id };
    for (const choice of [saved, pinned]) {
      expect(applyWindowsAudioState(choice, cable, "refresh", duplicates).microphoneDeviceId).toBe(saved.microphoneDeviceId);
    }
    const another = { ...mic, id: "other" };
    for (const microphones of [[another], [mic, another]]) {
      expect(applyWindowsAudioState(pinned, { ...cable, microphones }, "refresh", devices).microphoneDeviceId).toBe(saved.microphoneDeviceId);
    }
    expect(applyWindowsAudioState(saved, state, "startup", devices).microphoneDeviceId).toBe(saved.microphoneDeviceId);
  });

  it("keeps a verified cable through a live rename while Chromium still reports its previous name", () => {
    const match = createWindowsCableMatcher();
    const original = { ...cable, cableInputId: "speaker", cableInputLabel: devices.at(-1)!.label };
    const renamed = { ...original, cableInputLabel: "My Mix (VB-Audio Virtual Cable)" };
    const resolve = (state: WindowsAudioState, list = devices) => windowsCableCandidate(list, match(state, list))?.outputDeviceId;
    expect(resolve(original)).toBe("cable");
    expect(resolve(renamed)).toBe("cable");
    expect(resolve({ ...renamed, cableInputId: "reinstalled" })).toBeUndefined();
    expect(resolve(renamed, [...devices.slice(0, -1), { ...devices.at(-1)!, deviceId: "replacement" }])).toBeUndefined();
  });

  it("only reports ready for the selected, open playback device paired with a visible recording device", () => {
    const candidate = windowsCableCandidate(devices, cable);
    const selected = { deviceId: "cable", state: "selected" as const };
    const route = { ...saved, virtualOutputDeviceId: "cable", microphoneDeviceId: physical.deviceId, micPassthrough: true };
    const closed = { state: "closed" as const, requestedDeviceId: "", activeDeviceId: "" };
    const audio = { microphone: closed, monitor: closed, virtualOutput: selected };
    const status = (virtualOutput: AudioDeviceStatus["virtualOutput"], list = devices) =>
      windowsCableStatus(cable, candidate, list, route, { ...audio, virtualOutput });
    expect(status(null).state).toBe("connecting");
    expect(status({ ...selected, deviceId: "previous" }).state).toBe("connecting");
    expect(status({ ...selected, state: "unavailable" }).state).toBe("retry");
    expect(status(selected, devices.filter(d => d !== capture)).state).toBe("retry");
    expect(status(selected, devices.filter(d => d !== physical)).state).toBe("loopback");
    expect(status(selected)).toMatchObject({ state: "ready", message: expect.stringContaining("Voice chat") });
    expect(status(selected).message).not.toContain("rejoin");
    const afterSwitch = windowsCableStatus(cable, candidate, devices, route, audio, true);
    expect(afterSwitch.message).toMatch(/Voice chat.*reselect the mic or rejoin/);
    const pendingRestart = { ...cable, cableRestart: true };
    expect(windowsCableCandidate(devices, pendingRestart)).toEqual(candidate);
    expect(windowsCableStatus(pendingRestart, candidate, devices, route, audio)).toMatchObject({
      state: "blocked", message: expect.stringMatching(/Restart Windows/)
    });
    for (const unavailable of [{ ...pendingRestart, cableReady: false }, { ...cable, cableAmbiguous: true }]) {
      expect(windowsCableCandidate(devices, unavailable)).toBeNull();
      expect(windowsCableStatus(unavailable, candidate, devices, route, audio).state).toBe("blocked");
    }
    const busy = { ...cable, cableReady: false, cableOpenFailed: true };
    expect(applyWindowsAudioState(route, busy, "refresh", devices).virtualOutputDeviceId).toBe("");
    expect(windowsCableStatus(busy, null, devices, route, audio)).toMatchObject({
      state: "retry", message: expect.stringMatching(/Close other apps/)
    });
  });
});
