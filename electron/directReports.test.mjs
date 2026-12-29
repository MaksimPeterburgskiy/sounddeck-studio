import { describe, expect, it, vi } from "vitest";
import { createDirectReports, reportEndpoint } from "./directReports.cjs";

const endpoint = "https://reports.example.org/v1/direct";
const failure = { action: "Repair", result: 6, id: "private ID", stdout: "#312\r\n", previous: "retained" };
function fixture(overrides = {}) {
  let preferences = { theme: "existing" };
  const describe = vi.fn(async () => ({
    usb: "12ab:c0de", driver: "10.0.26100.1", channels: 2, rate: 48000, bits: 24, form: 4, serialNumber: "private serial"
  }));
  const request = vi.fn(async () => new Response(null, { status: 204 }));
  const reports = createDirectReports({
    endpoint, app: "0.1.26-beta.42", windows: 26100, describe, request,
    readSettings: async () => preferences, updateSettings: async update => { preferences = update(preferences); },
    ...overrides
  });
  return { reports, describe, request, settings: () => preferences };
}

describe("Direct setup reports", () => {
  it("rejects success, cancellation, mismatched probes, arbitrary logs and backup setup", () => {
    const { reports, describe } = fixture();
    for (const attempt of [
      { result: 0 }, { result: 1223 }, { result: 7 }, { result: 8, stdout: "logs" }, { result: 9 }, { result: 2, stdout: "" },
      { action: "InstallCable" }, { action: "UseDirect" }, { stdout: "#23\n" }, { stdout: "name#123\n" },
      { stdout: "#111\n" }, { stdout: "#456\n" }, { stdout: "#4123\n" }, { result: 12, stdout: "#33\n" }
    ]) expect(reports.capture({ ...failure, ...attempt })).toBeUndefined();
    expect(describe).not.toHaveBeenCalled();
  });

  it.each([[6, "1"], [6, "21"], [2, "45"], [2, "6"], [6, "31"], [6, "113"], [2, "614"]])(
    "reports a search limited by existing effects (result %i, probes %s)", async (result, trials) => {
      const { reports } = fixture();
      const id = reports.capture({ ...failure, result, stdout: "#" + trials + "\n" });
      const { text } = await reports.report(id, false);
      expect(text.includes("Retried EFX")).toBe(/1[14]/.test(trials));
      expect(text.includes("GFX")).toBe(/[25]/.test(trials));
    });

  it("prepares locally, sends once on request and permits no body or URL from the UI", async () => {
    const { reports, request } = fixture();
    const id = reports.capture(failure);
    expect(await reports.reporting()).toBe(false);
    expect((await reports.report(id, false)).status).toBe("ready");
    expect(await reports.report(id, "https://elsewhere.example")).toBeNull();
    expect(request).not.toHaveBeenCalled();
    await Promise.all([reports.report(id, true), reports.report(id, true)]);
    expect((await reports.report(id, true)).status).toBe("sent");
    expect(request).toHaveBeenCalledTimes(1);
    const [url, options] = request.mock.calls[0];
    expect(url).toBe(endpoint);
    expect(options).toMatchObject({ redirect: "error", credentials: "omit", method: "POST" });
    expect(JSON.parse(options.body)).toEqual({
      schema: 2, effects: null, app: "0.1.26-beta.42", windows: 26100, action: "Repair", result: 6, trials: "312", previous: "retained",
      usb: "12AB:C0DE", driver: "10.0.26100.1", channels: 2, rate: 48000, bits: 24, form: 4
    });
  });

  it("keeps expanded reports local until consent and still reports a blocked repair if metadata fails", async () => {
    const { reports, describe, request } = fixture({ readSettings: async () => ({ directReportsV1: endpoint }) });
    const attempt = { ...failure, result: 8, stdout: undefined };
    describe.mockResolvedValueOnce({ effects: { endpoint: "on", provider: "device", store: "unset", SFX: ["String", "private"] } });
    const id = reports.capture(attempt);
    expect(await reports.report(id, false)).toMatchObject({ status: "ready", text: expect.stringContaining("code 8") });
    expect(request).not.toHaveBeenCalled();
    await reports.report(id, true);
    expect(JSON.parse(request.mock.calls[0][1].body)).toMatchObject({ effects: null, result: 8, trials: "" });
    describe.mockRejectedValueOnce(new Error("unplugged"));
    const next = reports.capture({ ...attempt, result: 7 });
    expect((await reports.report(next, false)).text).toContain("Audio enhancements disabled (code 7)");
  });

  it("sends future failures only with consent for this destination and never retries a failed upload silently", async () => {
    const { reports, request, settings } = fixture();
    await expect(reports.reporting("yes")).rejects.toThrow();
    expect(await reports.reporting(true)).toBe(true);
    expect(settings().theme).toBe("existing");
    request.mockRejectedValueOnce(new Error("Offline"));
    const id = reports.capture({ ...failure, result: 12, stdout: "+-#21\n" });
    const report = await reports.report(id, false);
    expect(report).toMatchObject({ status: "failed", text: expect.stringMatching(/Timed out waiting/) });
    expect(await reports.report(id, false)).toEqual(report);
    expect(request).toHaveBeenCalledTimes(1);
    expect((await reports.report(id, true)).status).toBe("sent");
    const changed = fixture({ endpoint: "https://other.example.org/v1/direct", readSettings: async () => settings() });
    expect(await changed.reports.reporting()).toBe(false);
    expect(await reports.reporting(false)).toBe(false);
    const next = reports.capture({ ...failure, result: 2, stdout: "#456\n" });
    expect((await reports.report(next, false)).status).toBe("ready");
    expect(await reports.report(id, true)).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("rechecks consent after collecting metadata, ignores stale results and omits malformed hardware fields", async () => {
    const { reports, request, describe } = fixture();
    const description = Promise.withResolvers();
    describe.mockReturnValueOnce(description.promise);
    await reports.reporting(true);
    const id = reports.capture(failure);
    await reports.reporting(false);
    description.resolve({ usb: "ABCD:1234\\SERIAL", driver: "Alice", rate: "44100", channels: -1 });
    expect((await reports.report(id, false)).text).not.toMatch(/SERIAL|Alice|44100|USB/);
    expect(request).not.toHaveBeenCalled();
    describe.mockRejectedValueOnce(new Error("disconnected"));
    const next = reports.capture(failure);
    request.mockResolvedValueOnce(new Response("ignored", { status: 429 }));
    expect((await reports.report(next, true)).status).toBe("failed");
    reports.clear();
    expect(await reports.report(next, true)).toBeNull();
  });

  it("only allows a fixed HTTPS receiver and falls back to local reports for a broken package", async () => {
    expect(reportEndpoint()).toBe("");
    expect(reportEndpoint(endpoint)).toBe(endpoint);
    for (const url of ["http://reports.example.org/v1/direct", endpoint + "?token=anything",
      endpoint + "#here", "https://user@host/v1/direct", "https://example.org/v1/other",
      "https://invalid&hostname.example.org/v1/direct"]) {
      expect(() => reportEndpoint(url)).toThrow();
    }
    const { reports, request } = fixture({ endpoint: "malformed" });
    expect(await reports.reporting(true)).toBeNull();
    const id = reports.capture(failure);
    expect((await reports.report(id, true)).status).toBe("local");
    expect(request).not.toHaveBeenCalled();
  });
});
