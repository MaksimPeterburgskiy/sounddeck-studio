const { spawn } = require("node:child_process");

// Fixed sizes and little-endian fields match native/host/protocol.h. The
// renderer only sees the current document's short-lived ticket, never an OS
// object name, native channel, process handle, or speaker reference.
const HEADER = 16;
const SAMPLES = 480 * 2;
const LANE = SAMPLES * Float32Array.BYTES_PER_ELEMENT;
const INPUT = 1, MIX = 2, CONFIGURE = 3, STATUS = 4, RESTORE = 5;
const captureEndpoint = /^\{0\.0\.1\.00000000\}\.\{[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\}$/i;
const renderEndpoint = /^\{0\.0\.0\.00000000\}\.\{[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\}$/i;
const problems = [
  undefined,
  "Check microphone access and the Windows account that set up this device.",
  "Waiting for your mic to reconnect.",
  "Can’t verify Direct. Apps may hear your original mic.",
  "This microphone is muted in Windows.",
  "Voice paused. Choose a mono or stereo output for echo cancellation.",
  "Audio is delayed. If it keeps cutting out, try VB-CABLE in Settings → Microphone mode."
];
const states = ["", "waiting", "active", "reconnecting", "unavailable"];
const flags = ["capture", "voice", "clips", "echoCancellation", "lease"];
function restoreConfig(endpointId) {
  return {
    active: true, endpointId, referenceId: "",
    capture: false, voice: false, clips: false, echoCancellation: false, lease: false
  };
}

function validConfig(value) {
  return value && typeof value.active === "boolean" && flags.every((key) => typeof value[key] === "boolean")
    && typeof value.endpointId === "string" && typeof value.referenceId === "string"
    && (!value.active || captureEndpoint.test(value.endpointId))
    && (!value.referenceId || renderEndpoint.test(value.referenceId));
}

function header(kind, revision, epoch = 0, seq = 0, size = HEADER) {
  const packet = Buffer.alloc(size);
  packet.writeUInt32LE(kind, 0);
  packet.writeUInt32LE(revision, 4);
  packet.writeUInt32LE(epoch, 8);
  packet.writeUInt32LE(seq, 12);
  return packet;
}

// The streaming worker can be killed without cleanup on a route change. Use
// the app's bundled host for the timer request so an old installed worker or
// a worker crash cannot leave the renderer pinned to high resolution.
function createRendererTimers(executable, spawnFn) {
  let wanted = 0, release;

  function start() {
    if (!wanted) return;
    let timer;
    try {
      timer = spawnFn(executable, ["--renderer-timers", String(wanted)],
        { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    } catch { return; }
    let closing = false;
    release = () => {
      if (closing) return;
      closing = true;
      timer.stdin.end();
    };
    // Timing is best effort. Never restart the microphone on a policy error.
    timer.on("error", () => {});
    timer.stdin.on("error", () => {});
    timer.once("close", () => {
      release = undefined;
      // Finish restoring the previous request before starting another one.
      if (closing) start();
    });
  }

  return (pid) => {
    if (wanted === pid) return;
    wanted = pid;
    if (release) release();
    else start();
  };
}

function createDirectMic({ onStatus, onAudio, timerHost, rendererPid = () => 0, spawnFn = spawn }) {
  const setRendererTimers = createRendererTimers(timerHost, spawnFn);
  let cableFilterTimers = false;
  let workerPath = "";
  let endpoint = "";
  let desired = null;
  let child = null;
  let starting = false;
  let restorePending = false;
  let retry, watchdog;
  let revision = 0, generation = 0, epoch = 0, lastInput = -1;
  let captureFrom = 0, voiceFrom = 0, clipsFrom = 0;
  let statusSerial = 0;
  let backoff = 250;
  let blocked = false;
  let status = { state: "off", listening: false, endpointId: "", echoCancellation: "disabled" };
  let acknowledgement = null;
  const pending = new Map();

  function clearTickets() {
    pending.clear();
    lastInput = -1;
    epoch = 0;
    generation++;
  }

  // Direct and VB-CABLE can briefly overlap during a mode change. Both
  // silent contexts need the same timer policy on the same renderer.
  function syncRendererTimers(state = status.state) {
    const processing = state === "active" && (desired.capture || desired.clips);
    setRendererTimers(processing || cableFilterTimers ? rendererPid() : 0);
  }

  function update(state, message, bits = 0, problem = 0) {
    syncRendererTimers(state);
    const next = {
      state, message, endpointId: desired?.endpointId || "", listening: Boolean(bits & 8),
      muted: problem === 4, effectUnverified: problem === 3,
      echoCancellation: bits & 16 ? "active" : bits & 32 ? "unavailable" : "disabled"
    };
    if (Object.keys(next).some((key) => next[key] !== status[key])) {
      status = { ...next, serial: ++statusSerial };
      onStatus(status);
    }
    return status;
  }

  function waitForStatus() {
    // One pipe read can contain both the acknowledgement and a newer status.
    const promise = new Promise(resolve => { acknowledgement = { resolve }; }).then(() => status);
    acknowledgement.promise = promise;
    return promise;
  }

  function acknowledge() {
    acknowledgement?.resolve(status);
    acknowledgement = null;
  }

  function retire(restore = false) {
    clearTimeout(watchdog);
    clearTimeout(retry);
    watchdog = retry = undefined;
    clearTickets();
    blocked = false;
    const old = child;
    child = null;
    starting = false;
    if (!old || old.killed) return false;
    if (restore && old.stdin.writable) {
      // An unopened, disconnected or locked worker cannot release the latch.
      // Only a normal host exit after a successful release confirms it.
      return new Promise(resolve => {
        const timeout = setTimeout(() => {
          resolve(false);
          old.kill();
        }, 2000);
        timeout.unref();
        old.once("close", code => {
          clearTimeout(timeout);
          resolve(code === 0);
        });
        try { old.stdin.end(header(RESTORE, revision)); }
        catch { old.kill(); resolve(false); }
      });
    }
    // Pipe loss leaves the microphone armed and silent. Only a normal exit,
    // recovery or route change may restore the original voice.
    old.kill();
    return false;
  }

  function fail() {
    retire();
    if (!desired) return;
    update("reconnecting", "Reconnecting to the microphone. The outgoing mix is unavailable.");
    acknowledge();
    retry = setTimeout(start, backoff);
    retry.unref();
    backoff = Math.min(5000, backoff * 2);
  }

  function deadline() {
    clearTimeout(watchdog);
    watchdog = setTimeout(fail, 4000);
    watchdog.unref();
  }

  function accept(buffer) {
    const from = buffer.readUInt32LE(4);
    if (!from || from > revision || !desired) return;
    const word = buffer.readUInt32LE(8), seq = buffer.readUInt32LE(12);
    if (buffer.readUInt32LE(0) === STATUS) {
      if (from !== revision) return;
      const state = states[word & 7];
      if (!state || seq >= problems.length) return fail();
      starting = false;
      deadline();
      backoff = 250;
      update(state, problems[seq], word, seq);
      acknowledge();
      return;
    }
    if (!word || word < epoch) return;
    if (epoch !== word) {
      clearTickets();
      epoch = word;
    }
    if (seq <= lastInput) return;
    lastInput = seq;
    // Receiving a frame and returning a mix are separate events. A worklet
    // starting up can drop requests without stalling the rest of the stream.
    // Electron bounds the IPC queue separately, even across generation changes.
    const receivedAtMs = Number(buffer.readBigUInt64LE(HEADER + LANE));
    if (Math.abs(Date.now() - receivedAtMs) > 45) return;
    const now = performance.now();
    for (const [ticket, entry] of pending) {
      if (pending.size < 12 && now - entry.started <= 150) break;
      pending.delete(ticket);
    }
    pending.set(seq, { started: now, from });
    const samples = new Float32Array(SAMPLES);
    if (desired.capture && from >= captureFrom) buffer.copy(Buffer.from(samples.buffer), 0, HEADER, HEADER + LANE);
    if (onAudio({ generation, sequence: seq, samples, receivedAtMs }) === false) pending.delete(seq);
  }

  function write(buffer) {
    if (!child || !child.stdin.writable) { fail(); return; }
    try {
      if (!child.stdin.write(buffer)) blocked = true;
    } catch { fail(); }
  }

  function sendConfiguration() {
    const bits = flags.reduce((value, key, i) => value | (desired[key] ? 1 << i : 0), 0);
    const config = header(CONFIGURE, revision, bits, 0, 80);
    config.write(desired.referenceId, HEADER, 64, "ascii");
    deadline();
    write(config);
  }

  function start() {
    retry = undefined;
    if (!desired || child) return;
    if (!workerPath || desired.endpointId !== endpoint) {
      update("unavailable", "Choose a microphone in Devices.");
      acknowledge();
      return;
    }
    // The native latch outlives the worker, even across renderer resets.
    restorePending = true;
    let running;
    try {
      running = spawnFn(workerPath, ["--stream", endpoint], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    } catch { fail(); return; }
    child = running;
    starting = true;
    let partial = Buffer.alloc(0);
    const lost = () => { if (child === running) fail(); };
    running.once("error", lost);
    running.once("close", lost);
    running.stdout.on("error", lost);
    running.stdout.on("end", lost);
    running.stdin.on("error", lost);
    running.stdin.on("drain", () => { if (child === running) blocked = false; });
    running.stdout.on("data", (chunk) => {
      if (child !== running) return;
      let current = partial.length ? Buffer.concat([partial, chunk]) : chunk;
      while (current.length >= HEADER) {
        const kind = current.readUInt32LE(0);
        if (kind !== INPUT && kind !== STATUS) return fail();
        const size = kind === STATUS ? HEADER : HEADER + LANE + 8;
        if (current.length < size) break;
        accept(current.subarray(0, size));
        if (child !== running) return;
        current = current.subarray(size);
      }
      partial = current;
    });
    sendConfiguration();
  }

  function stop(restore = false) {
    if (restore && restorePending && !child) {
      // Reacquire the mic once for Quit without reopening any sends.
      clearTimeout(retry);
      desired = restoreConfig(endpoint);
      start();
    }
    if (restore && starting) {
      // CONFIGURE and RESTORE can arrive in one pipe read, before the host
      // opens the transport. Its first status follows that open attempt.
      const request = desired;
      const ready = acknowledgement?.promise ?? waitForStatus();
      return ready.then(() => desired === request && finishStop(true));
    }
    return finishStop(restore);
  }

  function finishStop(restore) {
    const outcome = retire(restore);
    if (restore) restorePending = false;
    desired = null;
    backoff = 250;
    update("off");
    acknowledge();
    return outcome;
  }

  return {
    setCableFilterTimers(active) {
      cableFilterTimers = active;
      syncRendererTimers();
    },
    select(path, id) {
      if (workerPath === path && endpoint === id) return;
      if (desired) stop();
      restorePending = false;
      workerPath = path;
      endpoint = id;
    },
    getStatus: () => status,
    configure(value) {
      if (!validConfig(value)) throw new Error("Invalid microphone configuration");
      if (!value.active) { stop(); return Promise.resolve(status); }
      if (!workerPath || value.endpointId !== endpoint) {
        stop();
        return Promise.resolve(update("unavailable", "Choose a microphone in Devices."));
      }
      if (desired && desired.endpointId === value.endpointId && desired.referenceId === value.referenceId &&
          flags.every((key) => desired[key] === value[key])) return acknowledgement?.promise || Promise.resolve(status);
      acknowledge();
      revision = (revision + 1) >>> 0 || 1;
      // A local lease can start or end without changing either send. Keep
      // tickets for the uninterrupted lanes, including old pipe messages
      // that arrive after a mute/unmute pair or a speaker switch.
      if (revision === 1 || !desired) {
        clearTickets();
        captureFrom = voiceFrom = clipsFrom = revision;
      } else {
        if (desired.capture !== value.capture || desired.echoCancellation !== value.echoCancellation ||
            (value.echoCancellation && desired.referenceId !== value.referenceId)) captureFrom = voiceFrom = revision;
        if (desired.voice !== value.voice) voiceFrom = revision;
        if (desired.clips !== value.clips) clipsFrom = revision;
      }
      desired = { ...value };
      const promise = waitForStatus();
      clearTimeout(retry);
      if (child) sendConfiguration();
      else start();
      return promise;
    },
    mix(packet) {
      if (!desired || !child || packet?.generation !== generation || !pending.has(packet.sequence)) return false;
      const { sequence, voice, clips } = packet;
      const { started, from } = pending.get(sequence);
      pending.delete(sequence);
      if (blocked || performance.now() - started > 150 ||
          !(voice instanceof Float32Array) || voice.length !== SAMPLES ||
          !(clips instanceof Float32Array) || clips.length !== SAMPLES) return false;
      const bytes = header(MIX, revision, epoch, sequence, HEADER + LANE * 2);
      if (desired.capture && desired.voice && from >= voiceFrom) Buffer.from(voice.buffer, voice.byteOffset, LANE).copy(bytes, HEADER);
      if (desired.clips && from >= clipsFrom) Buffer.from(clips.buffer, clips.byteOffset, LANE).copy(bytes, HEADER + LANE);
      write(bytes);
      return true;
    },
    stop
  };
}

module.exports = { createDirectMic, captureEndpoint, renderEndpoint, validConfig, restoreConfig };
