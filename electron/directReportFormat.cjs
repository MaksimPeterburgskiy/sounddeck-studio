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
const maxReportBytes = 8192;
const slots = {
  LFX: "LFX", GFX: "GFX", SFX: "SFX", MFX: "MFX", EFX: "EFX",
  compositeSFX: "Composite SFX", compositeMFX: "Composite MFX", compositeEFX: "Composite EFX",
  SFXModes: "SFX modes", MFXModes: "MFX modes", EFXModes: "EFX modes",
  keywordSFXModes: "Keyword SFX modes", keywordMFXModes: "Keyword MFX modes", keywordEFXModes: "Keyword EFX modes",
  offloadSFXModes: "Offload SFX modes", offloadMFXModes: "Offload MFX modes", fallbackModes: "Software fallback modes"
};
const flags = ["on", "off", "unset", "unknown", "unavailable"];
const providers = { device: "Device Default Effects", voiceClarity: "Voice Clarity",
  unset: "unset", other: "other", unavailable: "unavailable" };
const guid = /^\{[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}\}$/;

// A present slot has its registry type followed by up to eight class or
// processing mode IDs. Empty values are distinct from absent properties.
function validSlot(value) {
  if (!Array.isArray(value)) return false;
  const [type, ...ids] = value;
  if (type === "unknown" || type === "truncated") return !ids.length;
  if (type !== "String" && type !== "MultiString") return false;
  if (type === "String" && ids.length > 1) return false;
  return ids.length <= 9 && ids.every((id, index) =>
    index === 8 ? id === "truncated" : id === "invalid" || text(id, guid));
}

function validEffects(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    flags.includes(value.endpoint) && (flags.includes(value.store) || value.store === "missing") &&
    typeof value.provider === "string" && Object.hasOwn(providers, value.provider) &&
    Object.keys(value).every(key => ["endpoint", "store", "provider"].includes(key) ||
      (["otherModes", "incomplete"].includes(key) && value[key] === true) ||
      (Object.hasOwn(slots, key) && validSlot(value[key])));
}

function effectLines(effects) {
  if (!effects) return ["Audio effect details unavailable"];
  const lines = [
    "Enhancements after setup · Endpoint " + effects.endpoint + " · Effects store " + effects.store,
    "Provider · " + providers[effects.provider]
  ];
  for (const [key, label] of Object.entries(slots)) {
    if (!effects[key]) continue;
    const [type, ...ids] = effects[key];
    if (!ids.length && ["String", "MultiString"].includes(type)) ids.push("empty");
    lines.push([label + " (" + type + ")", ...ids].join(" · "));
  }
  if (effects.otherModes) lines.push("Additional processing mode properties present");
  if (effects.incomplete) lines.push("Could not read all effect properties");
  return lines;
}

// The helper records a digit for each failed trial. 1..3 opened without a
// verified effect, 4..6 could not reopen. EFX can be retried after Settings.
function validTrials(result, trials) {
  if (result === 7 || result === 8) return trials === "";
  if (!text(trials, /^[1-6]{1,4}$/)) return false;
  const order = trials.replace(/[456]/g, digit => String(Number(digit) - 3));
  if (result === 12) return ["1", "21", "31"].includes(order) && trials.endsWith("1");
  // Existing effects can limit the search to EFX/GFX, EFX/MFX or one position.
  const retried = order.includes("11");
  if (!["123", "213", "312", "12", "21", "13", "31", "1", "3"].includes(order.replace("11", "1"))) return false;
  if (retried && trials[order.indexOf("1")] !== "1") return false;
  // The final EFX result supersedes the first probe when selecting a provider.
  const final = retried ? trials.replace("1", "") : trials;
  return result === (/[123]/.test(final) ? 6 : 2);
}

function validReport(data) {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return false;
  // Keep accepting older clients and queued reports during rollout.
  if (data.schema === 1) {
    if (Object.keys(data).length !== fields.length || ![2, 6, 12].includes(data.result)) return false;
  } else if (data.schema !== 2 || Object.keys(data).length !== fields.length + 1 ||
      !Object.hasOwn(data, "effects") || (data.effects !== null && !validEffects(data.effects))) return false;
  return fields.every(key => Object.hasOwn(data, key)) &&
    text(data.app, version) && number(data.windows, 10000, 99999) &&
    ["Attach", "Repair"].includes(data.action) && validTrials(data.result, data.trials) &&
    ["none", "retained", "changed", "unknown"].includes(data.previous) &&
    Object.entries(deviceFields).every(([key, valid]) => data[key] === null || valid(data[key]));
}

function makeReport({ app, windows, action, result, trials, previous }, device) {
  const data = { schema: 2, app, windows, action, result, trials, previous,
    effects: validEffects(device?.effects) ? device.effects : null };
  for (const [key, valid] of Object.entries(deviceFields)) {
    const value = key === "usb" && typeof device?.usb === "string" ? device.usb.toUpperCase() : device?.[key];
    data[key] = valid(value) ? value : null;
  }
  return validReport(data) ? data : null;
}

function reportText(data) {
  if (!validReport(data)) throw new Error("Invalid Direct report");
  const { app, windows, action, result, trials, previous, usb, driver, form, channels, rate, bits } = data;
  const reason = { 2: "Microphone did not reopen", 6: "No verified mode", 7: "Audio enhancements disabled",
    8: "Existing effects or unsupported processing modes", 12: "Windows settings timed out" }[result];
  const kind = ["Remote", "Speakers", "Line", "Headphones", "Microphone", "Headset", "Handset",
    "Digital", "S/PDIF", "Display", "Other"][form] || "Input";
  const device = [kind, usb && "USB " + usb, driver && "Driver " + driver].filter(Boolean).join(" · ");
  const format = [channels && channels + " ch", bits && bits + " bit", rate && rate + " Hz"].filter(Boolean).join(" · ");
  const attempts = [...trials].map(digit => ["EFX", "GFX", "MFX"][(Number(digit) - 1) % 3] +
    (Number(digit) <= 3 ? " unverified" : " unavailable"));
  const provider = result === 12 ? "Timed out waiting for Device Default Effects" :
    /1[14]/.test(trials) ? "Retried EFX after Device Default Effects" : "";
  const route = { none: "No prior microphone", retained: "Previous mic still selected",
    changed: "Previous mic no longer selected", unknown: "Could not confirm selection" }[previous];
  return {
    title: "[Direct] " + (usb ? "USB " + usb : kind) + " · " + reason + " · Windows " + windows,
    body: ["SoundDeck " + app + " · Windows build " + windows,
      device, format, (action === "Attach" ? "Setup" : "Repair") + " · " + reason + " (code " + result + ")",
      attempts.join(" → "), provider, route, ...(data.schema === 2 ? effectLines(data.effects) : [])]
      .filter(Boolean).join("\n")
  };
}

module.exports = { validTrials, validReport, makeReport, reportText, maxReportBytes };
