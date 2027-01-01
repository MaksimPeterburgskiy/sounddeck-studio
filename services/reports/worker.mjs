import { formats } from "./formats.mjs";
import { publish } from "./github.mjs";

const hour = 3_600_000;
const day = 24 * hour;
// Show the first repeat promptly. Batch further edits to limit GitHub writes.
const editDelay = submissions => submissions === 1 ? 5000 : hour;
const reply = status => new Response(null, { status, headers: { "Cache-Control": "no-store" } });
function configured(env) {
  return env.ENABLED === "true" && env.GITHUB_TOKEN &&
    /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/.test(env.REPORT_REPOSITORY);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const format = formats.get(url.pathname);
    if (!format || url.search || request.method !== "POST") return reply(404);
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
    return env.INBOX.getByName("reports-v1").fetch("https://inbox" + url.pathname, {
      method: "POST", body: JSON.stringify(data)
    });
  }
};

// All report types share one SQLite-backed inbox and one global daily limit.
// A 204 confirms intake, independent of the availability of GitHub.
export class ReportInbox {
  constructor(ctx, env) {
    this.env = env;
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS reports (
      signature TEXT PRIMARY KEY, reference TEXT, created INTEGER, expires INTEGER,
      payload TEXT, issue INTEGER, submissions INTEGER DEFAULT 1, due INTEGER, tries INTEGER DEFAULT 0
    )`);
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    const format = formats.get(path);
    const data = await request.json();
    const group = JSON.stringify([path, format.group(data)]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(group));
    const signature = this.env.REPORT_REPOSITORY.toLowerCase() + ":" + btoa(String.fromCharCode(...new Uint8Array(digest)));
    const now = Date.now();
    // No awaits between checking the limits and reserving this report.
    const [duplicate] = this.sql.exec("SELECT issue, due, submissions FROM reports WHERE signature = ?", signature);
    if (duplicate) {
      // A failed creation still reserves a daily slot but has no delivery pending.
      if (!duplicate.issue && duplicate.due === null) return reply(503);
      const scheduleEdit = duplicate.due === null;
      const due = scheduleEdit ? now + editDelay(duplicate.submissions) : null;
      this.sql.exec(`UPDATE reports SET submissions = submissions + 1,
        due = COALESCE(due, MIN(?, expires)) WHERE signature = ?`, due, signature);
      if (scheduleEdit) await this.schedule();
      return reply(204);
    }
    const [recent] = this.sql.exec("SELECT COUNT(*) AS count FROM reports WHERE created > ?", now - day);
    if (recent.count >= 10) return reply(429);
    this.sql.exec(`INSERT INTO reports (signature, reference, created, expires, payload, due)
      VALUES (?, ?, ?, ?, ?, ?)`, signature, crypto.randomUUID(), now, now + 30 * day,
      JSON.stringify(format.reportText(data)), now + 1000);
    await this.schedule();
    return reply(204);
  }

  async schedule(earliest = 0) {
    const [next] = this.sql.exec("SELECT MIN(COALESCE(due, expires)) AS time FROM reports");
    if (next.time) await this.storage.setAlarm(Math.max(earliest, next.time));
  }

  async alarm() {
    const now = Date.now();
    this.sql.exec("DELETE FROM reports WHERE due IS NULL AND expires <= ?", now);
    const [job] = this.sql.exec("SELECT * FROM reports WHERE due <= ? ORDER BY due LIMIT 1", now);
    if (job) {
      const active = configured(this.env) && job.signature.startsWith(this.env.REPORT_REPOSITORY.toLowerCase() + ":");
      let issue;
      if (active) {
        // Persist the attempt so even an interrupted POST is checked on retry.
        this.sql.exec("UPDATE reports SET tries = tries + 1 WHERE signature = ?", job.signature);
        try { issue = await publish(this.env, job); }
        catch { /* Do not log network exceptions or payloads. */ }
      }
      const delay = [60_000, 10 * 60_000, hour][job.tries];
      if (issue) {
        // New submissions can arrive while GitHub is responding. Purge the
        // diagnostics and keep just enough state to update the same issue.
        this.sql.exec(`UPDATE reports SET payload = NULL, issue = ?, tries = 0,
          due = CASE WHEN submissions > ? THEN MIN(?, expires) END WHERE signature = ?`,
          issue, job.submissions, Date.now() + editDelay(job.submissions), job.signature);
      } else if (active && now < job.expires && (delay || job.issue)) {
        // Once an issue exists we can retry the count without retaining diagnostics.
        this.sql.exec("UPDATE reports SET due = MIN(?, expires) WHERE signature = ?",
          now + (delay ?? hour), job.signature);
      } else {
        // A failed count edit must never turn into a second issue.
        this.sql.exec(`UPDATE reports SET payload = NULL, tries = 0, due = NULL,
          expires = CASE WHEN issue IS NULL THEN created + ? ELSE expires END WHERE signature = ?`,
          day, job.signature);
      }
    }
    // Space out GitHub writes when a batch of count updates comes due.
    await this.schedule(Date.now() + 2000);
  }
}
