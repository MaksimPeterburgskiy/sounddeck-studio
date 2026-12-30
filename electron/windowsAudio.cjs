const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { captureEndpoint, renderEndpoint, validConfig, restoreConfig } = require("./directMic.cjs");
const { createDirectReports } = require("./directReports.cjs");
const { maxReportBytes } = require("./directReportFormat.cjs");

// Operation names are the entire setup API. No executable, file path, shell
// command, token, script argument, registry value or user SID comes from IPC.
const actions = new Set(["Attach", "Detach", "Repair", "Recover", "InstallCable", "RemoveCable", "UseDirect"]);
const errors = new Map([
  [2, "Windows couldn’t open this microphone. Check the input and its shared audio format."],
  [4, "Windows couldn’t identify a single VB-CABLE device. Your selection hasn’t changed."],
  [5, "Enable VB-CABLE, CABLE Input and CABLE Output in Windows Sound settings before switching."],
  [6, "Windows couldn’t verify Direct in any available mode for this mic."],
  [7, "Turn on audio enhancements for this input in Windows Sound settings, then try again."],
  [8, "This input has other audio effects or unsupported processing modes. SoundDeck left them in place."],
  [9, "Close the other apps using this microphone, then try again."],
  [11, "Windows Audio failed to restart during setup. Check your microphone before trying again."],
  [12, "During setup, choose Device Default Effects under Audio enhancements, or use VB-CABLE."],
  [13, "Restart Windows before changing VB-CABLE."],
  [1223, "Windows audio setup was cancelled."]
]);
const failed = "Windows audio setup failed. Close recording apps and try again.";
const fallback = {
  backend: "windows-apo", endpointId: "", microphones: [], references: [],
  armed: false, otherUser: false, setupAvailable: false, cableInstalled: false
};

function setupError(code, state, action, initial, target) {
  if ([2, 6, 7, 8, 9, 12].includes(code) && target && state.endpointId === initial.endpointId &&
      state.endpointId && state.endpointId !== target.id) {
    return `Couldn’t switch to ${target.label || "the new input"}. ${errors.get(code)} Your previous mic is still selected.`;
  }
  if (code !== 3) return errors.get(code) || failed;
  if (state.backend === "windows-vbcable") {
    return "VB-CABLE is still selected. Run the SoundDeck installer again to repair Direct.";
  }
  if ((state.endpointId || state.otherUser) && action !== "Recover" && action !== "Detach") {
    return "The microphone setup changed. Choose Restore original mic in Settings and try again.";
  }
  return "Can’t verify the microphone setup. Run the SoundDeck installer again.";
}

function endpoints(list, pattern) {
  if (!Array.isArray(list)) return [];
  return list.filter((item) => item && typeof item.id === "string" && pattern.test(item.id) && typeof item.label === "string")
    .map(({ id, label, communications }) => ({ id, label, communications: communications === true }));
}

function createWindowsAudio({ platform, arch, portable, development = false, executable, direct, reportOptions, onEffectsChoice = () => {}, run = promisify(execFile) }) {
  const available = platform === "win32" && arch === "x64";
  let current = null, setup = null, suspended = false, scan = null;
  let requested = null, cableRestart = false;
  let requestNumber = 0;
  let waitingFor = "";
  const options = { windowsHide: true, encoding: "utf8", maxBuffer: 1024 * 1024 };
  const reports = available && !portable && reportOptions ? createDirectReports({
    ...reportOptions,
    async describe(id) {
      const { stdout } = await run(executable, ["--describe-input", id], { ...options, timeout: 3000, maxBuffer: maxReportBytes });
      return JSON.parse(stdout);
    }
  }) : null;

  async function query() {
    if (!available) return { ...fallback, message: "Direct microphone requires Windows x64." };
    try {
      const { stdout } = await run(executable, ["--list"], { ...options, timeout: 8000 });
      const info = JSON.parse(stdout);
      if (!info || !["windows-apo", "windows-vbcable"].includes(info.backend)) throw new Error("Invalid backend");
      if (info.audioUnavailable === true) {
        // Keep the last route during an outage. The renderer retries failed
        // scans and drops this live warning as soon as the service returns.
        return { ...(current || fallback), setupAvailable: false, scanFailed: true, audioUnavailable: true,
          message: "Start Windows Audio in Services or restart Windows." };
      }
      // Only the installed, protected sibling of the APO can stream. The
      // distribution's read-only copy resolves Program Files via Windows.
      const worker = typeof info.worker === "string" && path.win32.isAbsolute(info.worker) &&
        path.win32.basename(path.win32.dirname(info.worker)) === "SoundDeck Studio Audio" &&
        path.win32.basename(info.worker) === "SoundDeckHost.exe" ? info.worker : "";
      const endpointId = !info.otherUser && captureEndpoint.test(info.endpointId) ? info.endpointId : "";
      const standaloneCable = !worker && (portable || development);
      const backend = standaloneCable ? "windows-vbcable" : info.backend;
      const pendingCable = cableRestart || info.cableRestart === true;
      const restartMessage = info.packageRestart === true ? "Restart Windows to unload the previous SoundDeck microphone effect."
        : info.refreshRestart === true || (info.restart === true && !info.cableRestart) ? "Restart Windows to finish changing audio devices."
        : pendingCable && backend === "windows-vbcable" ? "Restart Windows to finish setting up VB-CABLE." : "";
      current = {
        backend, standaloneCable,
        endpointId: standaloneCable ? "" : endpointId,
        placement: !standaloneCable && endpointId && ["EFX", "GFX", "MFX"].includes(info.placement) ? info.placement : undefined,
        otherEffects: !standaloneCable && endpointId && ["legacy", "shared"].includes(info.otherEffects) ? info.otherEffects : undefined,
        microphones: endpoints(info.microphones, captureEndpoint),
        references: endpoints(info.references, renderEndpoint),
        setupAvailable: Boolean(worker && !portable),
        cableInstalled: info.cableInstalled === true, cableReady: info.cableReady === true, armed: info.armed === true,
        cableInputId: renderEndpoint.test(info.cableInputId) ? info.cableInputId : undefined,
        cableInputLabel: typeof info.cableInputLabel === "string" ? info.cableInputLabel : undefined,
        cableAmbiguous: info.cableAmbiguous === true,
        cableOpenFailed: info.cableOpenFailed === true,
        otherUser: info.otherUser === true, restart: Boolean(restartMessage), restartMessage, cableRestart: pendingCable,
        ...(!worker || portable ? { message: portable || standaloneCable ? "Use the Windows installer to manage audio components." :
          "Run the Windows installer to repair the audio components." } : {})
      };
      direct.select(worker, backend === "windows-apo" ? endpointId : "");
      return current;
    } catch (error) {
      // A development checkout can run with just the cable demand probe.
      // Packaged discovery failures and verified routes never take this path.
      if (development && !current && error.code === "ENOENT") {
        return { ...fallback, backend: "windows-vbcable", standaloneCable: true,
          message: "Use the Windows installer to manage audio components." };
      }
      // Failure to enumerate must not replace a working route, activate a
      // different microphone, or switch a user back to the cable.
      return { ...(current || fallback), setupAvailable: false, scanFailed: true,
        message: "Can’t read Windows audio settings. SoundDeck will retry automatically." };
    }
  }

  function inspect() {
    if (!scan) scan = query().finally(() => { scan = null; });
    return scan;
  }

  async function configure(config, validDocument) {
    if (!available) return direct.getStatus();
    if (!validConfig(config)) throw new Error("Invalid microphone configuration");
    const request = ++requestNumber;
    if (!current && config?.active) await inspect();
    if (request !== requestNumber || !validDocument()) return direct.getStatus();
    // Remember the latest sends while Windows is applying a change so
    // cancelled elevation cannot revive an old mute or unmute.
    requested = config.active ? config : null;
    if (suspended) return { state: "reconnecting", endpointId: "", listening: false, echoCancellation: "disabled" };
    return direct.configure(config);
  }

  async function cancelEffects(id) {
    if (!id || id !== waitingFor) return false;
    try {
      await run(executable, ["--cancel-effects", id], { ...options, timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }

  async function change(action, endpointId, validDocument) {
    if (!available || portable || !actions.has(action) || setup) return { ok: false, message: "Audio setup is unavailable." };
    if (typeof endpointId !== "string" || (action === "Attach" ? !captureEndpoint.test(endpointId) : endpointId !== "")) {
      return { ok: false, message: "Choose a microphone from the current device list." };
    }
    setup = applyChange(action, endpointId, validDocument);
    try {
      return await setup;
    } finally {
      setup = null;
    }
  }

  async function applyChange(action, endpointId, validDocument) {
    try {
      const initial = await inspect();
      const target = action === "Attach" && initial.microphones.find(item => item.id === endpointId);
      const invalidMic = action === "Attach" && (initial.otherUser || initial.backend !== "windows-apo" || !target);
      if (!initial.setupAvailable || invalidMic || !validDocument()) {
        return { ok: false, message: "Refresh devices and try again." };
      }
      if (action === "InstallCable" && initial.cableInstalled && !initial.cableReady) {
        const message = initial.cableOpenFailed ? "Windows couldn't open VB-CABLE. Close other apps using it, then try again."
          : initial.cableAmbiguous ? "Give the VB-CABLE playback devices different names in Windows Sound settings, then refresh devices."
          : errors.get(5);
        return { ok: false, message, state: initial };
      }
      // Keep the APO's crash latch set until setup has restored the original
      // endpoint. On cancellation or failed setup, restart the previous route.
      suspended = true;
      reports?.clear();
      direct.stop();
      let code = 0;
      let diagnostic;
      const mic = action === "Repair" ? initial.endpointId : target?.id;
      const progress = (chunk) => {
        for (const marker of String(chunk)) {
          if (marker !== "+" && marker !== "-") continue;
          waitingFor = marker === "+" ? mic : "";
          if (validDocument()) onEffectsChoice(waitingFor);
          else if (waitingFor) void cancelEffects(waitingFor);
        }
      };
      let output;
      try {
        const operation = run(executable, ["--setup", action, ...(endpointId ? [endpointId] : [])], options);
        if (mic && captureEndpoint.test(mic)) {
          output = operation.child?.stdout;
          output?.on("data", progress);
        }
        await operation;
      } catch (error) {
        code = Number.isInteger(error.code) ? error.code : 1;
        diagnostic = error.stdout;
      } finally {
        output?.off("data", progress);
        waitingFor = "";
      }
      // Machines without a boot ID still need a cable notice for this
      // session. A recovered service must never latch a restart in Electron.
      if (code === 3010 && (action === "InstallCable" || action === "RemoveCable")) cableRestart = true;
      if (scan) await scan;
      const state = await inspect();
      const chooseMicrophone = code === 10 && (action === "UseDirect" || action === "RemoveCable") &&
        state.backend === "windows-apo" && !state.endpointId && !state.scanFailed;
      const ok = !state.scanFailed && (code === 0 || code === 3010 || chooseMicrophone);
      const restart = state.restart || (code === 3010 && !cableRestart);
      const reportId = !ok && mic && captureEndpoint.test(mic) && validDocument() && !initial.otherUser
        ? reports?.capture({ action, result: code, stdout: diagnostic, id: mic,
            previous: state.scanFailed ? "unknown" : !initial.endpointId ? "none" :
              state.endpointId === initial.endpointId ? "retained" : "changed" })
        : undefined;
      return {
        ok, state, restart, reportId,
        offerCable: !state.scanFailed && state.backend === "windows-apo" &&
          (chooseMicrophone || (action === "Attach" || action === "Repair") && [2, 6, 7, 8, 12].includes(code)),
        message: state.scanFailed ? state.message : !ok ? setupError(code, state, action, initial, target) :
          restart ? state.restartMessage || "Restart Windows to finish changing audio devices." :
          chooseMicrophone ? "Direct is selected, but your previous mic couldn’t be restored. Choose another mic in Devices or use VB-CABLE." :
          action === "InstallCable" ? "VB-CABLE selected." :
          action === "Detach" || action === "Recover" ? "Your original microphone is restored." :
          state.endpointId ? "Direct microphone is set up." :
          "Direct selected. Choose a microphone in Devices."
      };
    } finally {
      const resume = suspended && requested && current?.backend === "windows-apo" && current.endpointId === requested.endpointId;
      suspended = false;
      if (resume) void direct.configure(requested);
    }
  }

  async function restoreAfterSetup() {
    // Setup retired the worker with the crash latch armed. Wait for the
    // final scan, since a rollback can bring back a different microphone.
    const { state } = await setup;
    if (!state || state.scanFailed) return false;
    if (state.backend !== "windows-apo" || !state.endpointId || !state.armed) return true;
    if (!state.setupAvailable) return false;
    // Reacquire the selected endpoint solely to release it on normal exit.
    await direct.configure(restoreConfig(state.endpointId));
    return direct.stop(true);
  }

  return { inspect, change, configure, cancelEffects, reports, reset(restore) {
    reports?.clear();
    requestNumber++;
    requested = null;
    if (waitingFor) void cancelEffects(waitingFor);
    if (restore && suspended) return restoreAfterSetup();
    return direct.stop(restore);
  } };
}

module.exports = { createWindowsAudio };
