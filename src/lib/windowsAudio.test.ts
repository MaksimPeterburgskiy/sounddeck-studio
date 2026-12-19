import { describe, expect, it } from "vitest";
import { applyWindowsAudioState, endpointDisplayName, isDirectMic, managedBackendForPlatform } from "./windowsAudio";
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
