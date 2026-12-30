import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createWindowsAudio } from "./windowsAudio.cjs";

const id = "{0.0.1.00000000}.{12345678-abcd-4567-bbbb-000000000001}";
const headset = { id: id.replace("001}", "002}"), label: "Headset" };
const config = { active: true, endpointId: id, referenceId: "", capture: true, voice: true, clips: true, echoCancellation: true, lease: false };
const worker = "C:\\Program Files\\SoundDeck Studio Audio\\SoundDeckHost.exe";
const valid = () => true;
const state = { backend: "windows-apo", endpointId: id, worker, microphones: [{ label: "USB", id }], references: [] };
const withHeadset = { ...state, placement: "GFX", microphones: [...state.microphones, headset] };
const cable = { ...state, backend: "windows-vbcable", endpointId: "", cableInstalled: true, cableReady: true };
const result = (data = state) => ({ stdout: JSON.stringify(data) });

function fixture(overrides = {}) {
  const run = vi.fn(async () => result());
  const direct = {
    configure: vi.fn(() => ({ state: "active" })), select: vi.fn(),
    getStatus: vi.fn(() => ({ state: "off" })), stop: vi.fn()
  };
  const host = createWindowsAudio({ platform: "win32", arch: "x64", executable: "host", portable: false, direct, run, ...overrides });
  function setupExit(code, before = state, after = before) {
    run.mockResolvedValueOnce(result(before)).mockRejectedValueOnce({ code }).mockResolvedValueOnce(result(after));
  }
  return { host, run, direct, setupExit };
}

describe("Windows route ownership and consent", () => {
  it("uses the installed choice, filters endpoints and keeps it when discovery fails", async () => {
    const { host, run, direct } = fixture();
    run.mockResolvedValueOnce(result({ ...state, backend: "windows-vbcable", cableInstalled: true, otherUser: true,
      microphones: [...state.microphones, { id: "garbage", label: "unusable" }], references: state.microphones }));
    const [a, b] = await Promise.all([host.inspect(), host.inspect()]);
    expect(a).toEqual(b);
    expect(run).toHaveBeenCalledTimes(1);
    expect(a).toMatchObject({ backend: "windows-vbcable", endpointId: "", microphones: [{ id }], references: [], cableInstalled: true });
    expect(direct.select).toHaveBeenCalledWith(worker, "");
    run.mockRejectedValueOnce(new Error("timeout"));
    expect(await host.inspect()).toMatchObject({ ...a, setupAvailable: false, scanFailed: true, message: expect.stringMatching(/retry/) });
    expect(direct.select).toHaveBeenCalledTimes(1);
  });

  it("limits actions to the current desktop and a fresh capture selection", async () => {
    const { host, run } = fixture();
    for (const [action, endpoint] of [["Install", ""], ["Attach", "C:\\other"], ["Repair", id], ["Attach", headset.id]]) {
      expect((await host.change(action, endpoint, valid)).ok).toBe(false);
    }
    let current = true;
    const pending = host.change("Attach", id, () => current);
    current = false;
    expect((await pending).ok).toBe(false);
    run.mockResolvedValueOnce(result({ ...state, otherUser: true }));
    expect((await host.change("Attach", id, valid)).ok).toBe(false);
    expect(run.mock.calls.every(([, args]) => args[0] === "--list")).toBe(true);

    run.mockResolvedValueOnce(result(withHeadset));
    expect((await host.change("Attach", headset.id, valid)).ok).toBe(true);
    expect(run).toHaveBeenCalledWith("host", ["--setup", "Attach", headset.id], expect.objectContaining({ windowsHide: true }));
  });

  it.each(["legacy", "shared"])("only flags %s effects on the selected Direct mic", async (otherEffects) => {
    const { host, run } = fixture();
    run.mockResolvedValueOnce(result({ ...state, otherEffects }))
      .mockResolvedValueOnce(result({ ...state, endpointId: "", otherEffects }));
    expect((await host.inspect()).otherEffects).toBe(otherEffects);
    expect((await host.inspect()).otherEffects).toBeUndefined();
  });

  it.each([[2, /open this microphone/], [6, /available mode/], [12, /Device Default Effects/]])(
    "offers the backup after failed switch %i and keeps the previous mic", async (code, message) => {
      const { host, run, direct, setupExit } = fixture();
      setupExit(code, withHeadset);
      const failed = await host.change("Attach", headset.id, valid);
      expect(failed).toMatchObject({ ok: false, offerCable: true, state: { backend: "windows-apo", endpointId: id, placement: "GFX" } });
      expect(failed.message).toMatch(/Headset.*previous mic is still selected/);
      expect(failed.message).toMatch(message);
      expect(run.mock.calls.map(([, args]) => args)).toEqual([["--list"], ["--setup", "Attach", headset.id], ["--list"]]);
      expect(direct.select).toHaveBeenLastCalledWith(worker, id);
    }
  );

  it("never claims a detached mic is still selected", async () => {
    const { host, setupExit } = fixture();
    setupExit(2, withHeadset, { ...state, endpointId: "" });
    expect((await host.change("Attach", headset.id, valid)).message).not.toMatch(/still selected/);
  });

  it.each([7, 8])("offers a report for effects error %i without a trial or a selected mic", async code => {
    const { host, run } = fixture({ reportOptions: { app: "0.1.28", windows: 26100 } });
    const before = result({ ...withHeadset, endpointId: "" });
    run.mockResolvedValueOnce(before).mockRejectedValueOnce({ code, stdout: "" })
      .mockResolvedValueOnce(before).mockResolvedValueOnce(result({
        usb: "1234:5678", effects: { endpoint: code === 7 ? "off" : "on", store: "unset", provider: "device",
          GFX: ["String", "{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}"],
          MFXModes: ["MultiString", "{C18E2F7E-933D-4965-B7D1-1EEF228D2AF3}"] }
      }));
    const failed = await host.change("Attach", headset.id, valid);
    expect(failed).toMatchObject({ ok: false, offerCable: true, state: { endpointId: "" }, reportId: expect.any(Number) });
    expect(run.mock.lastCall[1]).toEqual(["--describe-input", headset.id]);
    const { text, status } = await host.reports.report(failed.reportId, false);
    expect(status).toBe("local");
    expect(text).toContain("(code " + code + ")");
    expect(text).toContain(code === 7 ? "Endpoint off" : "Endpoint on");
    expect(text).toContain("GFX (String) · {CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}");
    expect(text).toContain("MFX modes (MultiString) · {C18E2F7E-933D-4965-B7D1-1EEF228D2AF3}");
    expect(text).not.toMatch(/unverified|Headset|12345678/);
  });

  it("describes the failed input after rollback without delaying the previous mic or exposing its name", async () => {
    const device = Promise.withResolvers();
    const request = vi.fn();
    const { host, run, direct } = fixture({ reportOptions: { app: "0.1.26", windows: 26100, request } });
    const target = { ...headset, label: "Alice’s personal microphone" };
    const before = result({ ...state, microphones: [...state.microphones, target] });
    await host.configure(config, valid);
    run.mockResolvedValueOnce(before).mockRejectedValueOnce({ code: 6, stdout: "+-#1153\r\n", stderr: target.label })
      .mockResolvedValueOnce(before).mockReturnValueOnce(device.promise);
    const failed = await host.change("Attach", target.id, valid);
    expect(failed).toMatchObject({ ok: false, offerCable: true, reportId: expect.any(Number) });
    expect(run.mock.lastCall[1]).toEqual(["--describe-input", target.id]);
    expect(direct.configure).toHaveBeenCalledTimes(2);
    device.resolve(result({ form: 4, rate: 48000, bits: 24, channels: 2, label: target.label, usb: "0abc:DEF1" }));
    const report = await host.reports.report(failed.reportId, false);
    expect(report.status).toBe("local");
    expect(report.text).toContain("USB 0ABC:DEF1");
    expect(report.text).toContain("EFX unverified → EFX unverified → GFX unavailable → MFX unverified");
    expect(report.text).toContain("Previous mic still selected");
    expect(report.text).not.toMatch(/Alice|12345678/);
    await host.reports.report(failed.reportId, true);
    expect(request).not.toHaveBeenCalled();
    host.reset(false);
    expect(await host.reports.report(failed.reportId, true)).toBeNull();
  });

  it("opens the Windows choice only for the pending microphone and lets setup finish rollback on cancel", async () => {
    const onEffectsChoice = vi.fn();
    const { host, run, direct } = fixture({ onEffectsChoice });
    const before = result(withHeadset);
    const stdout = new EventEmitter();
    const { promise, reject } = Promise.withResolvers();
    run.mockResolvedValueOnce(before).mockReturnValueOnce(Object.assign(promise, { child: { stdout } }))
      .mockResolvedValueOnce({}).mockResolvedValueOnce(before);
    const changing = host.change("Attach", headset.id, valid);
    await vi.waitFor(() => expect(stdout.listenerCount("data")).toBe(1));
    expect(await host.cancelEffects(headset.id)).toBe(false);
    stdout.emit("data", Buffer.from("+"));
    expect(onEffectsChoice).toHaveBeenCalledWith(headset.id);
    expect(await host.cancelEffects(id)).toBe(false);
    expect(await host.cancelEffects(headset.id)).toBe(true);
    expect(run).toHaveBeenLastCalledWith("host", ["--cancel-effects", headset.id], expect.anything());
    stdout.emit("data", "-");
    expect(onEffectsChoice).toHaveBeenLastCalledWith("");
    expect(await host.cancelEffects(headset.id)).toBe(false);
    reject({ code: 1223 });
    expect(await changing).toMatchObject({ ok: false, state: { endpointId: id }, message: expect.stringMatching(/cancelled/) });
    expect(direct.select).toHaveBeenLastCalledWith(worker, id);
    expect(stdout.listenerCount("data")).toBe(0);
  });

  it.each([
    [7, /enhancements/, true], [8, /left them in place/, true],
    [9, /Close the other apps/, false], [1223, /cancelled/, false]
  ])("explains repair failure %i and only offers the backup for incompatible inputs", async (code, message, offerCable) => {
    const { host, setupExit } = fixture();
    setupExit(code);
    expect(await host.change("Repair", "", valid)).toMatchObject({ ok: false, offerCable, message: expect.stringMatching(message) });
  });

  it("reports that Direct needs a new mic after a successful switch away from the cable", async () => {
    const { host, setupExit } = fixture();
    setupExit(10, cable, { ...cable, backend: "windows-apo" });
    expect(await host.change("UseDirect", "", valid)).toMatchObject({
      ok: true, offerCable: true, state: { backend: "windows-apo", endpointId: "" },
      message: expect.stringMatching(/previous mic.*Choose another/)
    });
  });

  it("resumes the current sends after Windows elevation is cancelled and rejects overlapping actions", async () => {
    const { host, direct, run } = fixture();
    await host.configure(config, valid);
    const noSends = { ...config, voice: false, clips: false };
    run.mockImplementation(async (_, args) => {
      if (args[0] === "--list") return result();
      expect(direct.stop).toHaveBeenCalledWith();
      expect((await host.change("Recover", "", valid)).ok).toBe(false);
      expect((await host.configure(noSends, valid)).state).toBe("reconnecting");
      expect(direct.configure).toHaveBeenLastCalledWith(config);
      throw { code: 1223 };
    });
    expect(await host.change("InstallCable", "", valid)).toMatchObject({ ok: false, message: expect.stringMatching(/cancelled/) });
    expect(direct.configure).toHaveBeenLastCalledWith(noSends);
  });

  it.each(["rollback", "success"])("releases the resulting mic on Quit during setup (%s) without reopening the sends", async outcome => {
    const { host, direct, run } = fixture();
    const before = { ...withHeadset, armed: true };
    const after = outcome === "success" ? { ...before, endpointId: headset.id } : before;
    const setup = Promise.withResolvers();
    const stdout = new EventEmitter();
    await host.configure(config, valid);
    direct.configure.mockClear();
    direct.stop.mockImplementation(restore => restore && Promise.resolve(true));
    run.mockResolvedValueOnce(result(before)).mockReturnValueOnce(Object.assign(setup.promise, { child: { stdout } }));
    const change = host.change("Attach", headset.id, valid);
    await vi.waitFor(() => expect(stdout.listenerCount("data")).toBe(1));
    if (outcome === "rollback") {
      stdout.emit("data", "+");
      run.mockResolvedValueOnce({});
    }
    run.mockResolvedValueOnce(result(after));
    const quit = host.reset(true);
    expect(direct.stop).not.toHaveBeenCalledWith(true);
    if (outcome === "rollback") {
      expect(run).toHaveBeenLastCalledWith("host", ["--cancel-effects", headset.id], expect.anything());
      setup.reject({ code: 1223 });
    } else setup.resolve({});
    await change;
    expect(await quit).toBe(true);
    expect(direct.configure).toHaveBeenCalledExactlyOnceWith({
      active: true, endpointId: after.endpointId, referenceId: "",
      capture: false, voice: false, clips: false, echoCancellation: false, lease: false
    });
    expect(direct.stop).toHaveBeenLastCalledWith(true);
  });

  it("never resurrects an old document after a scan or an interrupted setup", async () => {
    const { host, run, direct } = fixture();
    const pending = host.configure(config, valid);
    host.reset(false);
    await pending;
    expect(direct.configure).not.toHaveBeenCalled();
    await host.configure(config, valid);
    direct.configure.mockClear();
    run.mockResolvedValueOnce(result()).mockImplementationOnce(async () => { host.reset(false); throw { code: 3 }; });
    expect((await host.change("Repair", "", valid)).ok).toBe(false);
    expect(direct.configure).not.toHaveBeenCalled();
    await expect(host.configure({ ...config, voice: "yes" }, valid)).rejects.toThrow("Invalid");
  });

  it("switches to a verified backup across restart without starting another native stream", async () => {
    const { host, run, direct, setupExit } = fixture();
    await host.configure(config, valid);
    setupExit(3010, state, cable);
    const output = await host.change("InstallCable", "", valid);
    expect(output).toMatchObject({ ok: true, restart: true, state: { backend: "windows-vbcable", restart: true } });
    run.mockResolvedValueOnce(result(cable));
    expect((await host.inspect()).restart).toBe(true);
    expect(direct.configure).toHaveBeenCalledTimes(1);
    expect(direct.select).toHaveBeenLastCalledWith(worker, "");
    expect(output.message).toMatch(/Restart Windows.*VB-CABLE/);
  });

  it("replaces a stopped Windows Audio warning with the live GFX route after recovery", async () => {
    const { host, run, direct, setupExit } = fixture();
    const active = { ...state, placement: "GFX", restart: false };
    setupExit(11, active, { ...state, endpointId: "", microphones: [], audioUnavailable: true });
    const outage = await host.change("Repair", "", valid);
    expect(outage).toMatchObject({ ok: false, offerCable: false, message: expect.stringMatching(/Windows Audio.*Services/),
      state: { setupAvailable: false, scanFailed: true, audioUnavailable: true } });
    expect(direct.select).toHaveBeenCalledTimes(1);
    run.mockResolvedValueOnce(result(active));
    const live = await host.inspect();
    expect(live).toMatchObject({ setupAvailable: true, endpointId: id, placement: "GFX", restart: false });
    expect(live.message).toBeUndefined();
    expect(live.audioUnavailable).toBeFalsy();
  });

  it("keeps a cable reboot scoped to the backup when the Focusrite is active again", async () => {
    const { host, run } = fixture();
    const active = { ...state, placement: "GFX", restart: true, cableRestart: true, cableReady: true };
    run.mockResolvedValueOnce(result(cable)).mockResolvedValueOnce({}).mockResolvedValueOnce(result(active));
    expect(await host.change("UseDirect", "", valid)).toMatchObject({
      ok: true, restart: false, message: expect.stringMatching(/Direct microphone is set up/),
      state: { restart: false, cableRestart: true, placement: "GFX" }
    });
    run.mockResolvedValueOnce(result({ ...active, packageRestart: true }));
    expect(await host.inspect()).toMatchObject({ restart: true, restartMessage: expect.stringMatching(/previous SoundDeck/) });
  });

  it("retains portable and checkout cable discovery without weakening an installed first scan", async () => {
    for (const options of [{ portable: true }, { development: true }]) {
      const { host, run } = fixture(options);
      run.mockResolvedValueOnce(result({ ...state, worker: "", endpointId: "" }));
      expect(await host.inspect()).toMatchObject({ backend: "windows-vbcable", standaloneCable: true, setupAvailable: false });
    }
    for (const development of [true, false]) {
      const { host, run } = fixture({ development });
      run.mockRejectedValueOnce({ code: "ENOENT" });
      expect(await host.inspect()).toMatchObject(development
        ? { standaloneCable: true, backend: "windows-vbcable", setupAvailable: false }
        : { scanFailed: true, backend: "windows-apo", setupAvailable: false });
    }
    const { host, run } = fixture({ development: true });
    await host.inspect();
    run.mockRejectedValueOnce({ code: "ENOENT" });
    expect(await host.inspect()).toMatchObject({ scanFailed: true, backend: "windows-apo", endpointId: id });
  });

  it("offers installer repair if Direct cannot be verified while the backup is selected", async () => {
    const { host, direct, setupExit } = fixture();
    setupExit(3, cable);
    expect(await host.change("UseDirect", "", valid)).toMatchObject({
      ok: false, state: { backend: "windows-vbcable" }, message: expect.stringMatching(/VB-CABLE.*installer/)
    });
    expect(direct.configure).not.toHaveBeenCalled();
  });

  it("keeps the installed route when the cable is present but disabled", async () => {
    const { host, run } = fixture();
    run.mockResolvedValueOnce(result({ ...state, cableInstalled: true, cableReady: false }));
    expect(await host.change("InstallCable", "", valid)).toMatchObject({ ok: false, message: expect.stringMatching(/CABLE Output/) });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("leaves Direct attached when another program owns the cable, then allows another attempt", async () => {
    const { host, run, direct } = fixture();
    const available = { ...state, cableInstalled: true, cableReady: true };
    run.mockResolvedValueOnce(result({ ...available, cableReady: false, cableOpenFailed: true }));
    expect(await host.change("InstallCable", "", valid)).toMatchObject({
      ok: false, state: { backend: "windows-apo", cableOpenFailed: true }, message: expect.stringMatching(/Close other apps/)
    });
    expect(direct.stop).not.toHaveBeenCalled();
    run.mockResolvedValueOnce(result(available)).mockResolvedValueOnce(result()).mockResolvedValueOnce(result(cable));
    expect(await host.change("InstallCable", "", valid)).toMatchObject({
      ok: true, state: { backend: "windows-vbcable", cableOpenFailed: false }
    });
  });

  it("passes through a renamed cable and keeps Direct running when playback names collide", async () => {
    const { host, run, direct } = fixture();
    const cableInputLabel = "My Mix (VB-Audio Virtual Cable)";
    const cableInputId = id.replace("0.0.1.", "0.0.0.");
    run.mockResolvedValueOnce(result({ ...cable, cableInputLabel, cableInputId }));
    expect(await host.inspect()).toMatchObject({ cableReady: true, cableInputLabel, cableInputId });
    run.mockResolvedValueOnce(result({ ...state, cableInstalled: true, cableReady: false, cableAmbiguous: true }));
    expect(await host.change("InstallCable", "", valid)).toMatchObject({
      ok: false, state: { backend: "windows-apo", cableAmbiguous: true }, message: expect.stringMatching(/different names/)
    });
    expect(direct.stop).not.toHaveBeenCalled();
    expect(run.mock.calls.every(([, args]) => args[0] === "--list")).toBe(true);
  });

  it("leaves other platforms and portable installs out of elevated setup", async () => {
    const { host, run } = fixture({ platform: "linux" });
    expect((await host.inspect()).setupAvailable).toBe(false);
    expect((await host.change("InstallCable", "", valid)).ok).toBe(false);
    expect((await host.configure(config, valid)).state).toBe("off");
    expect(run).not.toHaveBeenCalled();
    expect((await fixture({ portable: true }).host.change("Attach", id, valid)).ok).toBe(false);
  });
});
