import format from "../../electron/directReportFormat.cjs";

const day = 86_400_000;
const reply = status => new Response(null, { status, headers: { "Cache-Control": "no-store" } });
function configured(env) {
  return env.ENABLED === "true" && env.GITHUB_TOKEN &&
    /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/.test(env.REPORT_REPOSITORY);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/v1/direct" || url.search || request.method !== "POST") return reply(404);
    if (!configured(env)) return reply(503);
    if (request.headers.get("Content-Type") !== "application/json" || request.headers.has("Content-Encoding")) return reply(415);
    const size = Number(request.headers.get("Content-Length"));
    if (!Number.isInteger(size) || size < 1 || size > format.maxReportBytes) return reply(413);
    const limit = await env.RATE.limit({ key: request.headers.get("CF-Connecting-IP") || "unknown" });
    if (!limit.success) return reply(429);
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength !== size) return reply(400);
    let data;
    try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { return reply(400); }
    if (!format.validReport(data)) return reply(400);
    // Only a fresh serialization crosses this boundary. Never proxy headers.
    return env.INBOX.getByName("direct-v1").fetch("https://inbox/", {
      method: "POST", body: JSON.stringify(data)
    });
  }
};

// One SQLite-backed Durable Object serializes admissions across all regions.
// A 204 confirms intake, independent of the availability of GitHub.
export class ReportInbox {
  constructor(ctx, env) {
    this.env = env;
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS reports (
      signature TEXT PRIMARY KEY, created INTEGER, payload TEXT, due INTEGER, tries INTEGER DEFAULT 0
    )`);
  }

  async fetch(request) {
    const data = await request.json();
    const now = Date.now();
    // This hash groups compatibility failures, never people. It is generated
    // here so the desktop does not need a device or installation identifier.
    const fields = [data.app, data.windows, data.result, data.usb, data.driver,
      data.form, data.channels, data.rate, data.bits, data.trials];
    if (data.effects) fields.push(Object.keys(data.effects).sort().map(key => [key, data.effects[key]]));
    const group = JSON.stringify(fields);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(group));
    const signature = this.env.REPORT_REPOSITORY.toLowerCase() + ":" + btoa(String.fromCharCode(...new Uint8Array(digest)));
    // No awaits between checking the limits and reserving this report.
    const [duplicate] = this.sql.exec("SELECT 1 FROM reports WHERE signature = ?", signature);
    if (duplicate) return reply(204);
    const [recent] = this.sql.exec("SELECT COUNT(*) AS count FROM reports WHERE created > ?", now - day);
    if (recent.count >= 10) return reply(429);
    this.sql.exec("INSERT INTO reports (signature, created, payload, due) VALUES (?, ?, ?, ?)",
      signature, now, JSON.stringify(data), now + 1000);
    await this.storage.setAlarm(now + 1000);
    return reply(204);
  }

  // Run outside the caller's request context. No client IP, cookies or
  // user-agent are needed to file a report. Purge the payload on delivery.
  async alarm() {
    const now = Date.now();
    this.sql.exec("DELETE FROM reports WHERE payload IS NULL AND due <= ?", now);
    const [job] = this.sql.exec("SELECT * FROM reports WHERE payload IS NOT NULL AND due <= ? ORDER BY due LIMIT 1", now);
    if (job) {
      const active = configured(this.env) && job.signature.startsWith(this.env.REPORT_REPOSITORY.toLowerCase() + ":");
      let sent = false;
      if (active) {
        // Persist the attempt before contacting GitHub. After a worker
        // interruption the next alarm checks for an already-created issue.
        this.sql.exec("UPDATE reports SET tries = tries + 1 WHERE signature = ?", job.signature);
        try { sent = await submit(this.env, JSON.parse(job.payload), job.tries > 0); }
        catch { /* Do not log network exceptions or payloads. */ }
      }
      const delay = [60_000, 10 * 60_000, 60 * 60_000][job.tries];
      if (sent || !active || !delay) {
        this.sql.exec("UPDATE reports SET payload = NULL, due = ? WHERE signature = ?",
          job.created + (sent ? 30 : 1) * day, job.signature);
      } else {
        this.sql.exec("UPDATE reports SET due = ? WHERE signature = ?", now + delay, job.signature);
      }
    }
    const [next] = this.sql.exec("SELECT MIN(due) AS time FROM reports");
    if (next.time) await this.storage.setAlarm(Math.max(Date.now() + 2000, next.time));
  }
}

async function submit(env, data, retry) {
  const headers = {
    "Authorization": "Bearer " + env.GITHUB_TOKEN,
    "User-Agent": "SoundDeck-Direct-Reports",
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2026-03-10"
  };
  const root = "https://api.github.com/repos/" + env.REPORT_REPOSITORY;
  const get = async path => {
    const response = await fetch(root + path, { headers, redirect: "manual", signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error("GitHub unavailable");
    return response.json();
  };
  const repo = await get("");
  if (repo.private !== true || repo.visibility !== "private" ||
      repo.has_issues !== true || repo.full_name?.toLowerCase() !== env.REPORT_REPOSITORY.toLowerCase()) return false;
  const issue = format.reportText(data);
  issue.body = "```text\n" + issue.body + "\n```";
  // A previous POST may have succeeded despite a timeout on its response.
  if (retry) {
    const recent = await get("/issues?state=all&sort=created&direction=desc&per_page=100");
    if (recent.some(item => item.title === issue.title && item.body === issue.body)) return true;
  }
  const response = await fetch(root + "/issues", {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(issue), redirect: "manual", signal: AbortSignal.timeout(5000)
  });
  await response.body?.cancel();
  return response.status === 201;
}
