// Shared by Electron and the report relay. Treat every field as untrusted.
// The wire format has no free text, identifiers for people or individual
// devices, error messages, URLs, user-editable names, logs or audio.
const version = /^\d{1,4}\.\d{1,4}\.\d{1,5}(?:-beta\.\d{1,9})?$/;
const text = (value, pattern) => typeof value === "string" && pattern.test(value);
const number = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
// Apply exactly the same allowlist when collecting and receiving device data.
const deviceFields = {
  usb: value => text(value, /^[\dA-F]{4}:[\dA-F]{4}$/),
  driver: value => text(value, /^\d{1,5}(?:\.\d{1,5}){3}$/),
  form: value => number(value, 0, 10),
  channels: value => number(value, 1, 32),
  rate: value => number(value, 8000, 768000),
  bits: value => [8, 16, 20, 24, 32, 64].includes(value)
};
const fields = ["schema", "app", "windows", "action", "result", "trials", "previous", ...Object.keys(deviceFields)];

// The helper records a digit for each failed trial. 1..3 opened without a
// verified effect, 4..6 could not reopen. EFX can be retried after Settings.
function validTrials(result, trials) {
  if (!text(trials, /^[1-6]{1,4}$/)) return false;
  const order = trials.replace(/[456]/g, digit => String(Number(digit) - 3));
  if (result === 12) return ["1", "21", "31"].includes(order) && trials.endsWith("1");
  if (!["123", "213", "312", "1123", "2113", "3112"].includes(order)) return false;
  if (trials.length === 4 && trials[order.indexOf("1")] !== "1") return false;
  // The final EFX result supersedes the first probe when selecting a provider.
  const final = trials.length === 4 ? trials.replace("1", "") : trials;
  return result === (/[123]/.test(final) ? 6 : 2);
}

function validReport(data) {
  return data !== null && typeof data === "object" && !Array.isArray(data) &&
    Object.keys(data).length === fields.length && fields.every(key => Object.hasOwn(data, key)) &&
    data.schema === 1 && text(data.app, version) && number(data.windows, 10000, 99999) &&
    ["Attach", "Repair"].includes(data.action) && validTrials(data.result, data.trials) &&
    ["none", "retained", "changed", "unknown"].includes(data.previous) &&
    Object.entries(deviceFields).every(([key, valid]) => data[key] === null || valid(data[key]));
}

function makeReport({ app, windows, action, result, trials, previous }, device) {
  const data = { schema: 1, app, windows, action, result, trials, previous };
  for (const [key, valid] of Object.entries(deviceFields)) {
    const value = key === "usb" && typeof device?.usb === "string" ? device.usb.toUpperCase() : device?.[key];
    data[key] = valid(value) ? value : null;
  }
  return validReport(data) ? data : null;
}

function reportText(data) {
  if (!validReport(data)) throw new Error("Invalid Direct report");
  const { app, windows, action, result, trials, previous, usb, driver, form, channels, rate, bits } = data;
  const reason = { 2: "Microphone did not reopen", 6: "No verified mode", 12: "Windows settings timed out" }[result];
  const kind = ["Remote", "Speakers", "Line", "Headphones", "Microphone", "Headset", "Handset",
    "Digital", "S/PDIF", "Display", "Other"][form] || "Input";
  const device = [kind, usb && "USB " + usb, driver && "Driver " + driver].filter(Boolean).join(" · ");
  const format = [channels && channels + " ch", bits && bits + " bit", rate && rate + " Hz"].filter(Boolean).join(" · ");
  const attempts = [...trials].map(digit => ["EFX", "GFX", "MFX"][(Number(digit) - 1) % 3] +
    (Number(digit) <= 3 ? " unverified" : " unavailable"));
  const provider = result === 12 ? "Timed out waiting for Device Default Effects" :
    trials.length === 4 ? "Retried EFX after Device Default Effects" : "";
  const route = { none: "No prior microphone", retained: "Previous mic still selected",
    changed: "Previous mic no longer selected", unknown: "Could not confirm selection" }[previous];
  return {
    title: "[Direct] " + (usb ? "USB " + usb : kind) + " · " + reason + " · Windows " + windows,
    body: ["SoundDeck " + app + " · Windows build " + windows,
      device, format, (action === "Attach" ? "Setup" : "Repair") + " · " + reason + " (code " + result + ")",
      attempts.join(" → "), provider, route]
      .filter(Boolean).join("\n")
  };
}

module.exports = { validTrials, validReport, makeReport, reportText };
