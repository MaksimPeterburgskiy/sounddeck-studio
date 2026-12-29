const { makeReport, reportText, validTrials } = require("./directReportFormat.cjs");

// Only package metadata can select the destination. Never accept a URL,
// message, device name or report body from the renderer or a board backup.
function reportEndpoint(value) {
  if (!value || typeof value !== "string") return "";
  const url = new URL(value);
  // Windows packaging passes this public URL through the pnpm.cmd shim.
  // URL parsing alone also accepts punctuation with meaning to cmd.exe.
  if (url.protocol !== "https:" || url.port || !/^[a-z0-9.-]+$/.test(url.hostname) ||
      value !== url.origin + "/v1/direct") {
    throw new Error("Invalid Direct report endpoint");
  }
  return value;
}

function createDirectReports({ app, windows, endpoint, describe, readSettings, updateSettings, request = globalThis.fetch }) {
  // Packaging rejects invalid URLs. An incorrectly repackaged app can
  // still use the microphone and make local reports.
  let destination = "";
  try { destination = reportEndpoint(endpoint); } catch { /* Local only. */ }
  let sequence = 0;
  let current = null;

  async function reporting(enabled) {
    if (!destination) return null;
    // Consent for the old report did not include effect and mode IDs.
    if (enabled === undefined) return (await readSettings())?.directReportsV2 === destination;
    if (typeof enabled !== "boolean") throw new Error("Invalid reporting preference");
    await updateSettings(settings => ({ ...settings, directReportsV1: null, directReportsV2: enabled ? destination : null }));
    return enabled;
  }

  async function upload(entry) {
    if (entry.sending) return entry.sending;
    if (entry.status === "sent" || !destination || !entry.data || entry !== current) return;
    entry.sending = (async () => {
      try {
        const response = await request(destination, {
          method: "POST", redirect: "error", credentials: "omit", referrerPolicy: "no-referrer",
          headers: { "Content-Type": "application/json" }, body: JSON.stringify(entry.data),
          signal: AbortSignal.timeout(7000)
        });
        await response.body?.cancel();
        entry.status = response.status === 204 ? "sent" : "failed";
      } catch {
        entry.status = "failed";
      }
    })();
    await entry.sending;
    entry.sending = null;
  }

  function capture({ action, result, stdout, id, previous }) {
    // A blocked effects check has no trial digits. A later check can still
    // follow the +/- progress markers from the Windows Settings prompt.
    const output = stdout ?? "";
    if (typeof output !== "string") return;
    const trials = /^[+-]*$/.test(output) ? "" : /^[+-]*#([1-6]{1,4})\r?\n$/.exec(output)?.[1];
    if (!["Attach", "Repair"].includes(action) || !validTrials(result, trials)) return;
    const facts = { app, windows, action, result, trials, previous };
    if (!makeReport(facts)) return;
    const entry = { id: ++sequence, status: destination ? "ready" : "local" };
    current = entry;
    // Start independently of the route transaction. A disconnected device
    // or offline reporting service must never hold up restoring audio.
    entry.ready = (async () => {
      const [device, automatic] = await Promise.all([
        describe(id).catch(() => null), reporting().catch(() => false)
      ]);
      if (current !== entry) return;
      entry.data = makeReport(facts, device);
      if (automatic && await reporting().catch(() => false)) await upload(entry);
    })();
    return entry.id;
  }

  async function report(id, send) {
    const entry = current;
    if (!entry || entry.id !== id || typeof send !== "boolean") return null;
    await entry.ready;
    if (send) await upload(entry);
    if (entry !== current || !entry.data) return null;
    return { text: reportText(entry.data).body, status: entry.status };
  }

  return { capture, report, reporting, clear() { current = null; } };
}

module.exports = { createDirectReports, reportEndpoint };
