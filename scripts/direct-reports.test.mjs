import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { ReportInbox } from "../services/reports/worker.mjs";
import { makeReport, maxReportBytes } from "../electron/directReportFormat.cjs";

const sample = makeReport({ app: "0.1.26", windows: 26100, action: "Attach", result: 6,
  trials: "1123", previous: "retained" }, { usb: "ABCD:1001", form: 4, channels: 2, bits: 24, rate: 48000 });
const repo = { private: true, visibility: "private", has_issues: true, full_name: "Owner/Triage" };
const base = "https://api.github.com/repos/owner/triage";
let db, inbox, env, github, alarm, issues;
beforeEach(() => {
  vi.useFakeTimers();
  alarm = undefined;
  db = new DatabaseSync(":memory:");
  const storage = {
    sql: { exec: (query, ...args) => db.prepare(query).all(...args) },
    setAlarm: async time => { alarm = time; }
  };
  env = {
    ENABLED: "true", GITHUB_TOKEN: "test-key", REPORT_REPOSITORY: repo.full_name.toLowerCase(),
    RATE: { limit: vi.fn(async () => ({ success: true })) },
    INBOX: { getByName: () => ({ fetch: (url, init) => inbox.fetch(new Request(url, init)) }) }
  };
  inbox = new ReportInbox({ storage }, env);
  issues = [];
  github = vi.fn(async (url, init) => {
    if (url === base) return Response.json(repo);
    if (url.startsWith(base + "/issues?")) return Response.json(issues);
    if (url === base + "/issues" && init.method === "POST") {
      const issue = { ...JSON.parse(init.body), number: issues.length + 1 };
      issues.push(issue);
      return Response.json(issue, { status: 201 });
    }
    const issue = issues.find(item => url === base + "/issues/" + item.number);
    if (!issue) return new Response(null, { status: 404 });
    if (init.method === "PATCH") Object.assign(issue, JSON.parse(init.body));
    return Response.json(issue);
  });
  vi.stubGlobal("fetch", github);
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function post(value, headers = {}) {
  const body = JSON.stringify(value);
  const request = new Request("https://relay.example.org/v1/direct", {
    method: "POST", body, headers: { "Content-Length": String(Buffer.byteLength(body)),
      "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.71", "Cookie": "private-cookie", ...headers }
  });
  return (await worker.fetch(request, env)).status;
}

async function deliver() {
  vi.setSystemTime(alarm);
  alarm = undefined;
  await inbox.alarm();
}

describe("Private Direct report relay", () => {
  it("rejects free text, additional fields, oversize requests and abusive senders before queueing", async () => {
    for (const bad of [{ name: "private" }, { usb: "ABCD:0123\\SERIAL" }, { action: "@mention" },
      { driver: "C:\\Windows" }, { app: "1.2.3-beta.user" }, { trials: "1112" }, { form: {} }, { rate: 100 }]) {
      expect(await post({ ...sample, ...bad })).toBe(400);
    }
    expect(await post("x".repeat(maxReportBytes))).toBe(413);
    expect(await post(sample, { "Content-Type": "text/plain" })).toBe(415);
    env.RATE.limit.mockResolvedValueOnce({ success: false });
    expect(await post(sample)).toBe(429);
    env.ENABLED = "false";
    expect(await post(sample)).toBe(503);
    expect(alarm).toBeUndefined();
    expect(github).not.toHaveBeenCalled();
  });

  it("accepts old clients and groups blocked setups by effect configuration regardless of key order", async () => {
    const { effects: unused, ...legacy } = sample;
    expect(await post({ ...legacy, schema: 1 })).toBe(204);
    const setup = { ...sample, result: 8, trials: "" };
    const effects = { endpoint: "on", store: "unset", provider: "device", compositeSFX: ["MultiString",
      "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}", "{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}"] };
    expect(await post({ ...setup, effects })).toBe(204);
    expect(await post({ ...setup, effects: { compositeSFX: effects.compositeSFX, ...effects } })).toBe(204);
    expect(await post({ ...setup, effects: { ...effects, EFX: ["String"],
      fallbackModes: ["MultiString", "{C18E2F7E-933D-4965-B7D1-1EEF228D2AF3}"] } })).toBe(204);
    expect(await post({ ...setup, result: 7, effects: { ...effects, endpoint: "off" } })).toBe(204);
    // Deliver the distinct issues, then run the scheduled expiry.
    for (let i = 0; i < 5; ++i) await deliver();
    expect(alarm).toBeUndefined();
    expect(issues).toHaveLength(4);
    expect(issues.filter(issue => issue.body.includes("Composite SFX (MultiString)"))).toHaveLength(3);
    expect(issues.some(issue => issue.body.includes("EFX (String) · empty"))).toBe(true);
    expect(issues.some(issue => issue.body.includes("Software fallback modes (MultiString) · {C18E2F7E-933D-4965-B7D1-1EEF228D2AF3}"))).toBe(true);
  });

  it("rejects unrecognized effect fields, arbitrary registry values and impossible trial histories", async () => {
    const effects = { endpoint: "on", store: "unset", provider: "device" };
    for (const bad of [{ name: "private" }, { provider: "Alice" }, { otherModes: 1 }, { EFX: ["String", "path"] },
      { MFXModes: ["MultiString", ...Array(9).fill("invalid")] }, { GFX: ["String", "invalid", "invalid"] }]) {
      expect(await post({ ...sample, effects: { ...effects, ...bad } })).toBe(400);
    }
    expect(await post({ ...sample, result: 7 })).toBe(400);
    expect(await post({ ...sample, trials: "" })).toBe(400);
    expect(alarm).toBeUndefined();
  });

  it("counts concurrent failures, batches later edits and starts fresh after 30 days", async () => {
    const start = Date.now();
    expect(await Promise.all([post(sample), post(sample)])).toEqual([204, 204]);
    expect(github).not.toHaveBeenCalled();
    await deliver();
    expect(github).toHaveBeenCalledTimes(2);
    const [url, init] = github.mock.calls[1];
    expect(url).toBe(base + "/issues");
    expect(init).toMatchObject({ method: "POST", redirect: "manual", headers: { Authorization: "Bearer test-key" } });
    expect(JSON.stringify(init)).not.toMatch(/192\.0\.2\.71|private-cookie/);
    expect(issues[0].title).toMatch(/ABCD:1001.* · 2 reports$/);
    expect(issues[0].body).toContain("Retried EFX after Device Default Effects");
    expect(db.prepare("SELECT payload FROM reports").get().payload).toBeNull();
    issues[0].title = "Edited title · 2 reports";
    issues[0].body += "\nTriage notes";
    issues[0].state = "closed";
    expect(await post({ ...sample, previous: "none" })).toBe(204);
    const scheduled = alarm;
    vi.advanceTimersByTime(30_000);
    expect(await post(sample)).toBe(204);
    expect(alarm).toBe(scheduled);
    await deliver();
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ title: "Edited title · 4 reports", state: "closed",
      body: expect.stringContaining("Triage notes") });
    expect(github.mock.calls.filter(([, init]) => init.method === "PATCH")).toHaveLength(1);
    expect(alarm).toBe(start + 30 * 86_400_000);
    await deliver();
    expect(alarm).toBeUndefined();
    expect(await post(sample)).toBe(204);
    await deliver();
    expect(issues).toHaveLength(2);
    expect(issues[1].title).toMatch(/ · 1 report$/);
  });

  it("keeps submissions arriving during delivery and recovers a lost count update", async () => {
    await post(sample);
    github.mockImplementationOnce(async () => {
      await post(sample);
      return Response.json(repo);
    });
    await deliver();
    expect(issues[0].title).toMatch(/ · 1 report$/);
    const send = github.getMockImplementation();
    github.mockImplementation(async (url, init) => {
      const response = await send(url, init);
      if (init.method === "PATCH") throw new Error("lost acknowledgement");
      return response;
    });
    await deliver();
    await deliver();
    expect(issues[0].title).toMatch(/ · 2 reports$/);
    expect(github.mock.calls.filter(([, init]) => init.method === "PATCH")).toHaveLength(1);
    expect(issues).toHaveLength(1);
  });

  it("catches up after a long GitHub outage without waiting for another submission", async () => {
    await post(sample);
    await deliver();
    await post(sample);
    for (let attempt = 0; attempt < 4; attempt++) {
      github.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await deliver();
    }
    expect(issues[0].title).toMatch(/ · 1 report$/);
    await deliver();
    expect(issues[0].title).toMatch(/ · 2 reports$/);
    expect(issues).toHaveLength(1);
  });

  it("never applies a count to a different issue or public repository", async () => {
    await post(sample);
    await deliver();
    await post(sample);
    github.mockResolvedValueOnce(Response.json({ ...repo, private: false }));
    await deliver();
    expect(github.mock.lastCall[0]).toBe(base);
    issues[0].body = "Unrelated issue";
    await deliver();
    expect(github.mock.calls.filter(([, init]) => init.method !== "GET")).toHaveLength(1);
  });

  it("refuses public, internal or renamed repositories and stops outstanding deliveries when disabled", async () => {
    await post(sample);
    github.mockResolvedValueOnce(Response.json({ ...repo, private: false }));
    await deliver();
    github.mockResolvedValueOnce(Response.json({ ...repo, visibility: "internal" }));
    await deliver();
    github.mockResolvedValueOnce(Response.json({ ...repo, full_name: "owner/different" }));
    await deliver();
    env.ENABLED = "false";
    await deliver();
    expect(github.mock.calls.map(([url]) => url)).toEqual([base, base, base]);
  });

  it("checks for a previously accepted issue before repeating a timed-out POST", async () => {
    await post(sample);
    github.mockResolvedValueOnce(Response.json(repo)).mockRejectedValueOnce(new Error("lost acknowledgement"));
    await deliver();
    issues.push({ ...JSON.parse(github.mock.calls[1][1].body), number: 17 });
    await post(sample);
    await deliver();
    expect(github.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
    expect(issues[0].title).toMatch(/ · 2 reports$/);
    expect(github.mock.lastCall[0]).toBe(base + "/issues/17");
  });

  it("reserves at most ten new groups per rolling day across all request sources", async () => {
    const codes = await Promise.all(Array.from({ length: 11 }, (_, i) => post({ ...sample, windows: 26000 + i })));
    expect(codes.filter(code => code === 204)).toHaveLength(10);
    expect(codes).toContain(429);
  });

  it("does not acknowledge a duplicate after the original delivery exhausted its retries", async () => {
    github.mockImplementation(async () => new Response(null, { status: 503 }));
    await post(sample);
    for (let attempt = 0; attempt < 4; attempt++) await deliver();
    expect(await post(sample)).toBe(503);
    await deliver(); // Daily reservation expires.
    expect(await post(sample)).toBe(204);
  });
});
