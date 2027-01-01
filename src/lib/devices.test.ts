import { watchMicrophonePermission } from "./devices";
import { describe, expect, it, vi } from "vitest";
import { enumerateAudioDevices, findCableInputDeviceId, findVirtualAudioCandidates, getDefaultDeviceLabel, linuxDevice, linuxVirtualOutput, isRoleDeviceId, isSelectableMediaDevice, makeMicrophoneConstraints, normalizeMonitorDeviceId, preferredBaseCable, vbCableCaptureName } from "./devices";

function device(kind: MediaDeviceKind, label: string, deviceId = label): MediaDeviceInfo {
  return { kind, label, deviceId, groupId: "", toJSON: () => ({}) } as MediaDeviceInfo;
}

describe("audio device discovery", () => {
  const visible = [
    device("audioinput", "CABLE Output (VB-Audio Virtual Cable)"),
    device("audiooutput", "Default - CABLE In 16ch (VB-Audio Virtual Cable)", "default"),
    device("audiooutput", "Podcast (VB-Audio Virtual Cable)"),
    device("videoinput", "")
  ];
  const hidden = [device("audioinput", ""), device("audiooutput", "")];

  it("does not open the default mic for visible devices or for a Direct scan", async () => {
    const enumerateDevices = vi.fn().mockResolvedValueOnce(visible).mockResolvedValueOnce(hidden);
    const getUserMedia = vi.fn();
    expect(await enumerateAudioDevices(false, { enumerateDevices, getUserMedia })).toEqual(visible);
    expect(await enumerateAudioDevices(true, { enumerateDevices, getUserMedia })).toEqual(hidden);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("reveals hidden device names without opening the default speaker for echo cancellation", async () => {
    const stop = vi.fn();
    const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] });
    const enumerateDevices = vi.fn().mockResolvedValueOnce(hidden).mockResolvedValueOnce(visible);
    expect(await enumerateAudioDevices(false, { enumerateDevices, getUserMedia })).toEqual(visible);
    expect(getUserMedia).toHaveBeenCalledWith({ audio: expect.objectContaining({ echoCancellation: false }) });
    expect(stop).toHaveBeenCalledOnce();
  });

  it("keeps the available outputs when microphone permission is denied", async () => {
    const partial = [device("audioinput", ""), device("audiooutput", "Headphones")];
    const media = { enumerateDevices: async () => partial, getUserMedia: async () => { throw new Error("Permission denied"); } };
    expect(await enumerateAudioDevices(false, media)).toEqual(partial);
  });

  it("observes permission changes even when the browser cannot expose a specific microphone", async () => {
    const previous = Object.assign(new EventTarget(), { state: "denied" as PermissionState });
    const current = Object.assign(new EventTarget(), { state: "granted" as PermissionState });
    const query = vi.fn().mockResolvedValueOnce(previous).mockResolvedValue(current);
    const denied = vi.fn();
    const { refresh, dispose } = watchMicrophonePermission({ query }, denied);
    await vi.waitFor(() => expect(denied).toHaveBeenCalledWith(true));
    expect(query).toHaveBeenCalledWith({ name: "microphone" });
    await refresh();
    expect(denied).toHaveBeenLastCalledWith(false);
    previous.dispatchEvent(new Event("change"));
    current.state = "denied";
    current.dispatchEvent(new Event("change"));
    dispose();
    current.dispatchEvent(new Event("change"));
    expect(denied.mock.calls).toEqual([[true], [false], [true]]);
  });

  it("leaves permission unknown if the browser cannot query it", async () => {
    const denied = vi.fn();
    const { dispose } = watchMicrophonePermission({ query: async () => { throw new TypeError("Unsupported permission"); } }, denied);
    await Promise.resolve();
    await Promise.resolve();
    expect(denied).not.toHaveBeenCalled();
    dispose();
  });
});

describe("microphone constraints", () => {
  it("omits deviceId for role and empty ids while disabling browser processing", () => {
    for (const deviceId of ["default", "communications", "", null]) {
      const constraints = makeMicrophoneConstraints(deviceId);

      expect("deviceId" in constraints).toBe(false);
      expect(constraints.echoCancellation).toBe(false);
      expect(constraints.noiseSuppression).toBe(false);
      expect(constraints.autoGainControl).toBe(false);
    }
  });

  it("pins selectable microphone ids exactly", () => {
    expect(makeMicrophoneConstraints("mic-1", { echoCancellation: true })).toEqual({
      deviceId: { exact: "mic-1" },
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: false
    });
  });
});

describe("virtual audio device detection", () => {
  it("keeps the managed backup on the base cable and prefers its standard input", () => {
    const other = [device("audiooutput", "CABLE-A Input (VB-Audio Cable A)"), device("audiooutput", "CABLE Input (USB Audio)")];
    const multi = device("audiooutput", "CABLE In 16ch (VB-Audio Virtual Cable)", "multi");
    const stereo = device("audiooutput", "CABLE Input (VB-Audio Virtual Cable)", "stereo");
    const preferred = (outputs: MediaDeviceInfo[]) => preferredBaseCable(findVirtualAudioCandidates(outputs, "win32"));
    expect(preferred(other)).toBeNull();
    expect(preferred([...other, multi])?.outputDeviceId).toBe("multi");
    expect(preferred([multi, ...other, stereo])?.outputDeviceId).toBe("stereo");
    const duplicate = device("audiooutput", stereo.label, "second");
    expect(preferred([duplicate, stereo, multi])).toBeNull();
    expect(preferred([stereo, multi, duplicate])).toBeNull();
    expect(preferred([multi, device("audiooutput", multi.label, "other-multi")])).toBeNull();
  });

  it("follows the Windows speaker name even when both playback devices are renamed", () => {
    const speaker = device("audiooutput", "My Mix (VB-Audio Virtual Cable)", "stereo");
    const multi = device("audiooutput", "CABLE In 16ch (VB-Audio Virtual Cable)", "multi");
    const renamed = device("audiooutput", "CABLE Input (VB-Audio Virtual Cable)", "multi");
    const routes = (...outputs: MediaDeviceInfo[]) => findVirtualAudioCandidates(outputs, "win32");
    expect(preferredBaseCable(routes(multi, speaker))?.outputDeviceId).toBe("stereo");
    expect(preferredBaseCable(routes(renamed, speaker), speaker.label)?.outputDeviceId).toBe("stereo");
    expect(preferredBaseCable(routes(renamed, multi), speaker.label)).toBeNull();
    expect(preferredBaseCable(routes(speaker, { ...renamed, label: speaker.label }), speaker.label)).toBeNull();
  });

  it("pairs lettered VB-Audio endpoints and preserves the standard cable as the first choice", () => {
    const cableB = "CABLE-B Input (VB-Audio Cable B)";
    const standard = "CABLE In 16ch (VB-Audio Virtual Cable)";
    expect(vbCableCaptureName("CABLE Input (USB Audio)")).toBeNull();
    expect(vbCableCaptureName("Microphone (VB-Audio VoiceMeeter VAIO)")).toBeNull();
    expect(vbCableCaptureName("Studio feed (VB-Audio Cable A)")).toBe("CABLE-A Output");
    const routes = findVirtualAudioCandidates([device("audiooutput", cableB), device("audiooutput", standard)], "win32");
    expect(routes.map(route => [route.outputLabel, route.expectedInputLabel])).toEqual([
      [standard, "CABLE Output"], [cableB, "CABLE-B Output"]
    ]);
  });

  it("keeps the Windows VB-CABLE compatibility helper", () => {
    const devices = [
      device("audiooutput", "Speakers"),
      device("audiooutput", "CABLE Input (VB-Audio Virtual Cable)", "cable")
    ];

    expect(findCableInputDeviceId(devices)).toBe("cable");
  });

  it("returns an empty cable id when there is no Windows VB-CABLE output", () => {
    const devices = [
      device("audiooutput", "Speakers", "speakers"),
      device("audioinput", "CABLE Output", "cable-output")
    ];

    expect(findCableInputDeviceId(devices)).toBe("");
  });

  it("falls back to Windows VB-CABLE matching for unknown platforms", () => {
    const devices = [
      device("audiooutput", "Speakers", "speakers"),
      device("audiooutput", "CABLE Input (VB-Audio Virtual Cable)", "cable")
    ];

    expect(findVirtualAudioCandidates(devices, "freebsd")).toEqual([
      {
        platform: "win32",
        backend: "windows-vbcable",
        outputDeviceId: "cable",
        outputLabel: "CABLE Input (VB-Audio Virtual Cable)",
        expectedInputLabel: "CABLE Output",
        confidence: "managed",
        recommended: true
      }
    ]);
  });

  it("recommends bundled BlackHole 2ch on macOS", () => {
    const devices = [
      device("audiooutput", "MacBook Pro Speakers", "speaker"),
      device("audiooutput", "BlackHole 2ch", "blackhole")
    ];

    expect(findVirtualAudioCandidates(devices, "darwin")).toEqual([
      {
        platform: "darwin",
        backend: "macos-bundled-blackhole",
        outputDeviceId: "blackhole",
        outputLabel: "BlackHole 2ch",
        expectedInputLabel: "BlackHole 2ch",
        confidence: "managed",
        recommended: true
      }
    ]);
  });

  it("recommends bundled BlackHole 2ch when Chromium reports the virtual suffix on macOS", () => {
    const devices = [
      device("audiooutput", "MacBook Pro Speakers", "speaker"),
      device("audiooutput", "BlackHole 2ch (Virtual)", "blackhole")
    ];

    expect(findVirtualAudioCandidates(devices, "darwin")).toEqual([
      {
        platform: "darwin",
        backend: "macos-bundled-blackhole",
        outputDeviceId: "blackhole",
        outputLabel: "BlackHole 2ch (Virtual)",
        expectedInputLabel: "BlackHole 2ch (Virtual)",
        confidence: "managed",
        recommended: true
      }
    ]);
  });

  it("reports non-2ch BlackHole devices without recommending them for managed macOS", () => {
    const devices = [device("audiooutput", "BlackHole 16ch", "blackhole-16")];

    expect(findVirtualAudioCandidates(devices, "darwin")).toEqual([
      expect.objectContaining({
        outputDeviceId: "blackhole-16",
        confidence: "known",
        recommended: false
      })
    ]);
  });

  it("recommends the managed SoundDeck sink on Linux", () => {
    const devices = [
      device("audiooutput", "Built-in Audio", "speakers"),
      device("audiooutput", "SoundDeck Sink", "sounddeck-sink")
    ];

    expect(findVirtualAudioCandidates(devices, "linux")).toEqual([
      {
        platform: "linux",
        backend: "linux-managed-pactl",
        outputDeviceId: "sounddeck-sink",
        outputLabel: "SoundDeck Sink",
        expectedInputLabel: "SoundDeck Mic",
        confidence: "managed",
        recommended: true
      }
    ]);
  });

  it("ignores unrelated Linux output labels", () => {
    const devices = [
      device("audiooutput", "Built-in Audio", "speakers"),
      device("audiooutput", "SoundDeck Monitor", "sounddeck-monitor")
    ];

    expect(findVirtualAudioCandidates(devices, "linux")).toEqual([]);
  });
});

describe("device labels and role ids", () => {
  it("uses the system default when the monitor device is the virtual sink", () => {
    expect(normalizeMonitorDeviceId("cable", "cable")).toBe("");
    expect(normalizeMonitorDeviceId("headphones", "cable")).toBe("headphones");
    expect(normalizeMonitorDeviceId("default", "cable")).toBe("");
  });

  it("strips default device prefixes from labels", () => {
    expect(getDefaultDeviceLabel([
      device("audiooutput", "Default - Speakers (Realtek)", "default")
    ], "audiooutput")).toBe("Speakers (Realtek)");
    expect(getDefaultDeviceLabel([
      device("audioinput", "Default: Something", "default")
    ], "audioinput")).toBe("Something");
    expect(getDefaultDeviceLabel([], "audiooutput")).toBe("");
  });

  it("recognizes browser role device ids case-insensitively", () => {
    expect(isRoleDeviceId("default")).toBe(true);
    expect(isRoleDeviceId("DEFAULT")).toBe(true);
    expect(isRoleDeviceId("communications")).toBe(true);
    expect(isRoleDeviceId("abc")).toBe(false);
    expect(isRoleDeviceId(null)).toBe(false);
    expect(isRoleDeviceId(undefined)).toBe(false);
  });

  it("filters browser role devices from selectable media devices", () => {
    expect(isSelectableMediaDevice(device("audiooutput", "Default", "default"))).toBe(false);
    expect(isSelectableMediaDevice(device("audiooutput", "Default", "DEFAULT"))).toBe(false);
    expect(isSelectableMediaDevice(device("audioinput", "Communications", "communications"))).toBe(false);
    expect(isSelectableMediaDevice(device("audioinput", "Mic", "abc"))).toBe(true);
  });
});

describe("Linux mixer device selection", () => {
  const sink = device("audiooutput", "SoundDeck Sink", "send");
  const mic = device("audioinput", "SoundDeck Mic", "return");
  const voice = device("audioinput", "Headset", "voice");

  it("requires an unambiguous visible pair, ignoring default aliases", () => {
    expect(linuxVirtualOutput([sink, mic, device("audioinput", "SoundDeck Mic", "default")])?.outputDeviceId).toBe("send");
    for (const list of [[sink], [mic], [sink, sink, mic], [sink, mic, mic], [sink, { ...mic, deviceId: "" }]]) {
      expect(linuxVirtualOutput(list)).toBeNull();
    }
  });

  it("pins a unique default, respects explicit devices and excludes the return path", () => {
    const list = [sink, mic, voice, device("audioinput", "Monitor of SoundDeck Sink", "monitor")];
    expect(linuxDevice(list, "audioinput", "", "Headset")).toBe("voice");
    expect(linuxDevice(list, "audioinput", "voice", "SoundDeck Mic")).toBe("voice");
    expect(linuxDevice([...list, voice], "audioinput", "", "Headset")).toBe("");
    for (const id of ["return", "monitor", "absent", ""]) expect(linuxDevice(list, "audioinput", id, "SoundDeck Mic")).toBe("");
    expect(linuxDevice(list, "audiooutput", "", "SoundDeck Sink")).toBe("");
  });
});
