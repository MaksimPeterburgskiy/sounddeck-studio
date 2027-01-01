const fs = require("node:fs/promises");
const path = require("node:path");
const net = require("node:net");
const { userInfo } = require("node:os");
const { randomUUID } = require("node:crypto");
const { promisify } = require("node:util");
const execFile = promisify(require("node:child_process").execFile);
const { setTimeout: delay } = require("node:timers/promises");

// Pulse native sample format (pulse/sample.h), independent of host endianness.
const FLOAT32LE = 5;
const SINK = "sounddeck_sink";
const MIC = "sounddeck_mic";
const MONITOR = SINK + ".monitor";
const conflict = "Another audio device uses a SoundDeck name or connection. Rename or disconnect it, then repair.";
const offline = "Can't reach your audio service. Check that PipeWire with PulseAudio support or PulseAudio is running, then repair.";
const missing = "Install PulseAudio Utilities (pactl) with your software manager, then repair.";
const failed = "Couldn't set up SoundDeck Mic. Check that your audio service allows virtual devices, then repair.";

class SetupError extends Error {}

async function pactl(...args) {
  try {
    const { stdout } = await execFile("pactl", args, {
      timeout: 3000, killSignal: "SIGKILL", env: { ...process.env, LC_ALL: "C" }
    });
    return stdout.trim();
  } catch (error) {
    if (error.code === "ENOENT") throw new SetupError(missing);
    throw new SetupError(args.includes("load-module") ? failed : offline);
  }
}

// The Electron singleton is per profile. A second profile must never race a
// load, remove another live mix, or send a second copy of the microphone.
async function claimSession() {
  const server = net.createServer();
  server.maxConnections = 0; // Node 21+ drops all connections. Only the bind matters.
  return new Promise((resolve, reject) => {
    server.once("error", () => reject(new SetupError("Another SoundDeck window is managing the virtual mic. Close it, then repair.")));
    server.listen("\0sounddeck-mic-" + userInfo().uid, () => resolve(server.unref()));
  });
}

function moduleArgs(kind, pipewire, owner) {
  // WirePlumber gives devices without a session priority zero. Even 1
  // would promote our sink above an existing unconfigured output.
  const props = `sounddeck.owner=${owner} priority.session=-1`;
  if (kind === "sink") return ["module-null-sink", "sink_name=" + SINK,
    `sink_properties='device.description="SoundDeck Sink" ${props}'`];
  // PipeWire implements remap-source with a movable loopback. If the sink
  // disappears that can start broadcasting the default speaker monitor.
  // Expose the same source with the capture side pinned to our monitor.
  if (pipewire) return ["module-loopback", "source=" + MONITOR, "source_dont_move=true",
    "source_output_properties='node.dont-fallback=true node.passive=true'",
    `sink_input_properties='media.class=Audio/Source node.name=${MIC} device.class=filter device.description="SoundDeck Mic" ${props}'`];
  return ["module-remap-source", "master=" + MONITOR, "source_name=" + MIC,
    `source_properties='device.description="SoundDeck Mic" ${props}'`];
}

function endpoint(devices, name, label) {
  const matches = devices.filter(d => d.name === name || d.description?.trim().toLowerCase() === label.toLowerCase());
  if (!matches.length) return;
  if (matches.length !== 1 || matches[0].name !== name || matches[0].description !== label) throw new SetupError(conflict);
  return matches[0];
}

function inspect({ sinks, sources, outputs, modules }) {
  const sink = endpoint(sinks, SINK, "SoundDeck Sink");
  const mic = endpoint(sources, MIC, "SoundDeck Mic");
  const monitors = sources.filter(d => d.name === MONITOR);
  const monitor = monitors[0];
  if (!sink && monitor) throw new SetupError(conflict);
  if (sink && (modules.get(sink.module)?.name !== "module-null-sink" || monitors.length !== 1 ||
      monitor.module !== sink.module || monitor.monitor.index !== sink.index || sink.monitor.index !== monitor.index)) {
    throw new SetupError(conflict);
  }
  let link;
  if (mic) {
    const module = modules.get(mic.module);
    const links = outputs.filter(o => o.module === mic.module);
    const remap = module?.name === "module-remap-source" && /(?:^|\s)master=sounddeck_sink\.monitor(?:\s|$)/.test(module.args);
    const loopback = module?.name === "module-loopback" && module.args.startsWith("source=" + MONITOR + " source_dont_move=true ");
    if (!monitor || !(remap || loopback) || links.length !== 1 || links[0].source !== monitor.index) throw new SetupError(conflict);
    link = links[0].index;
  }
  return { sink, mic, link };
}

async function snapshot(client, run, status) {
  // pactl 17 omits module indices even in JSON. Its tab-separated short
  // listing has them. Device and stream indices come from the live connection.
  const [sinks, sources, outputs, info] = await Promise.all([
    client.getAllSinks(), client.getAllSources(), client.getSourceOutputList(), client.getServerInfo()
  ]);
  // Local playback and recording still work when pactl is missing.
  Object.assign(status, defaults({ sinks, sources, info }));
  const lines = await run("list", "short", "modules");
  const modules = new Map();
  for (const line of lines.split("\n")) {
    const [index, name, args = ""] = line.split("\t");
    if (/^\d+$/.test(index)) modules.set(Number(index), { name, args });
  }
  if (!modules.size) throw new SetupError(offline);
  return { sinks, sources, outputs, modules, info };
}

function owned(device, record, graph) {
  if (!device || !record || record.cookie !== graph.info.cookie) return false;
  const module = graph.modules.get(device.module);
  return Boolean(record.owner && device.module === record.id && device.properties?.sounddeck?.owner === record.owner &&
    module?.name === record.name && module.args === record.args);
}

async function bounded(work, timeout = 4000) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new SetupError(offline)), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function localClient(run) {
  const uid = userInfo().uid;
  if (uid === 0) throw new SetupError("Open SoundDeck from your desktop account to set up the virtual mic.");
  let address;
  try {
    // The JSON format was added in pactl 16. LC_ALL=C also works on 15.
    const info = await run("info");
    address = /^Server String: (.+)$/m.exec(info)?.[1];
  } catch (error) {
    if (error.message !== missing) throw error;
    address = process.env.PULSE_SERVER || path.join(process.env.XDG_RUNTIME_DIR || "/run/user/" + uid, "pulse/native");
    if (!await fs.stat(address.replace(/^unix:/, "")).catch(() => null)) throw error;
  }
  const socket = address?.replace(/^unix:/, "");
  const stat = socket?.startsWith("/") && await fs.stat(socket);
  if (!stat || !stat.isSocket() || stat.uid !== uid) {
    throw new SetupError("Use your local desktop audio service, then repair.");
  }
  // This dependency uses process.getuid() at import time. Never import it on Windows.
  const { PulseAudio } = require("pulseaudio.js");
  return new PulseAudio({ name: "SoundDeck Studio" }, undefined, socket);
}

function defaults({ sources, sinks, info }) {
  return {
    defaultInput: sources.find(d => d.name === info.defaultSource)?.description,
    defaultOutput: sinks.find(d => d.name === info.defaultSink)?.description
  };
}

// Recheck the endpoint, owner nonce, module ID and complete arguments
// immediately before unloading, on the same server connection. A stored
// index alone is never authority, even within one PipeWire session.
async function remove(session, scan, state, kind) {
  const graph = await scan();
  const source = kind === "mic";
  const device = (source ? graph.sources : graph.sinks).find(d => d.name === (source ? MIC : SINK));
  if (!owned(device, state[kind], graph)) return;
  const busy = source
    ? (graph.info.defaultSource === MIC && graph.sources.some(d => d.name !== MIC && !d.monitor.name)) ||
      graph.outputs.some(o => o.source === device.index)
    : ((graph.info.defaultSink === SINK || graph.info.defaultSource === MONITOR) && graph.sinks.length > 1) ||
      graph.outputs.some(o => o.source === device.monitor.index) ||
      (await bounded(session.getSinkInputList())).some(i => i.sink === device.index);
  if (busy) throw new SetupError("SoundDeck audio is in use. Choose different system defaults and close apps using it, then retry removal.");
  const live = await bounded(source ? session.getSourceInfo(device.index) : session.getSinkInfo(device.index));
  if (live.name !== device.name || !owned(live, state[kind], graph)) throw new SetupError(conflict);
  await bounded(session.unloadModule(live.module));
}

function createLinuxAudio({ userData, changed, reconnect, run = pactl, claim = claimSession, connect = localClient }) {
  const file = path.join(userData, "linux-audio.json");
  let queue = Promise.resolve();
  let lock, client, playback, monitor, watch;
  let serverCookie;
  let state = {};

  async function save() {
    await fs.writeFile(file + ".tmp", JSON.stringify(state), { mode: 0o600 });
    await fs.rename(file + ".tmp", file);
  }

  function close() {
    clearTimeout(watch);
    const previous = client;
    client = playback = monitor = undefined;
    previous?.sock?.destroy();
  }

  async function openSession() {
    const connection = await connect(run);
    client = connection;
    connection.on("error", () => {
      if (connection !== client) return;
      // A pipewire-pulse restart leaves the core cookie unchanged but
      // disconnects Chromium just like a full server restart.
      serverCookie = null;
      close();
      changed();
    });
    await bounded(connection.connect());
    connection.on("event", ({ facility, operation, index }) => {
      if (client !== connection) return;
      // Chromium can miss hotplug events and migrate a live capture to
      // SoundDeck Mic. Invalidate old packets before rechecking the graph.
      const hotplug = (facility === "sink" || facility === "source") && operation !== "change";
      if (hotplug || facility === "server" || (facility === "source_output" && index === playback?.link)) {
        if (playback) playback.paused = true;
        if (operation === "remove" || facility === "server") {
          if (playback) playback.token = randomUUID();
          if (monitor) monitor.token = randomUUID();
        }
        clearTimeout(watch);
        watch = setTimeout(changed, 60);
      }
    });
  }

  // Chromium does not request PA_STREAM_DONT_MOVE. Both a virtual send
  // and live headphone monitoring can otherwise move to speakers on loss.
  async function openPinned(session, sink, name, current) {
    const stream = await bounded(session.createPlaybackStream({
      index: sink.index, noMove: true, adjustLatency: true,
      sampleSpec: { format: FLOAT32LE, channels: 2, rate: 48000 },
      targetLength: 15360, minimumRequest: 3840,
      properties: { "media.name": name, "node.dont-fallback": "true", "node.dont-reconnect": "true" }
    }));
    // pulseaudio.js 1.3.4 also applies the default buffer limit as a
    // lifetime byte limit. null means continuous playback (otherwise ~3h).
    stream.left = null;
    const lost = () => {
      if (session !== client) return;
      if (playback?.stream === stream) playback = undefined;
      else if (monitor?.stream === stream) monitor = undefined;
      else return;
      changed();
    };
    stream.on("error", lost).on("moved", lost).on("killed", lost);
    if (!current() || client !== session || stream.sink.name !== sink.name || stream.sink.index !== sink.index) {
      stream.destroy();
      throw new SetupError(conflict);
    }
    return { stream, sink: sink.index, token: randomUUID() };
  }

  async function selectMonitor(label, current) {
    const session = client;
    if (!session || !current()) return;
    try {
      if (label && monitor?.label === label) return monitor.token;
      const old = monitor;
      monitor = undefined;
      old?.stream.destroy();
      if (!label || typeof label !== "string" || label === "SoundDeck Sink") return;
      const matches = (await bounded(session.getAllSinks())).filter(s => s.description === label);
      if (matches.length !== 1 || matches[0].name === SINK) return;
      monitor = { ...await openPinned(session, matches[0], "SoundDeck Monitor", current), label };
      return monitor.token;
    } catch {
      return undefined;
    }
  }

  async function setup(action, current) {
    const disabling = action === "disable";
    if (disabling || action === "repair") close();
    const status = {};
    try {
      state = await fs.readFile(file, "utf8").then(JSON.parse).catch(error => {
        if (error.code === "ENOENT") return {};
        if (error instanceof SyntaxError && (action === "repair" || disabling)) return {};
        throw error;
      });
      if (!state || typeof state !== "object" || Array.isArray(state)) {
        if (action !== "repair" && !disabling) throw new SetupError(failed);
        state = {};
      }
      if (!current()) throw new SetupError(offline);
      if (disabling || action === "enable" || action === "repair") {
        if (action !== "repair") state.disabled = disabling;
        await save();
      }
      if (!client) await openSession();
      const session = client;
      const command = (...args) => run("--server=" + session.sockPath, ...args);
      const scan = () => bounded(snapshot(session, command, status));
      let graph = await scan();
      if (serverCookie !== undefined && serverCookie !== graph.info.cookie && current()) reconnect?.();
      serverCookie = graph.info.cookie;
      const pipewire = graph.info.name.includes("PipeWire");
      lock ??= await claim();

      const removeOwned = kind => remove(session, scan, state, kind);
      if (state.disabled) {
        if (disabling) {
          await removeOwned("mic");
          await removeOwned("sink");
        }
        const pending = !disabling && (graph.sources.some(d => owned(d, state.mic, graph)) ||
          graph.sinks.some(d => owned(d, state.sink, graph)));
        return { ...status, disabled: true, message: pending
          ? "SoundDeck devices are still installed. Close apps using them, then retry removal." : undefined };
      }

      async function load(kind) {
        if (client !== session || !current()) throw new SetupError(offline);
        const owner = randomUUID();
        const [name, ...args] = moduleArgs(kind, pipewire, owner);
        const result = await command("load-module", name, ...args);
        if (!/^\d+$/.test(result) || Number(result) >= 0xffffffff) throw new SetupError(failed);
        state[kind] = { owner, name, args: args.join(" "), id: Number(result), cookie: graph.info.cookie };
        await save();
        // WirePlumber can publish the endpoint before linking its ports.
        for (let i = 0; i < 6; i++) {
          await delay(50 * (i + 1));
          graph = await scan();
          try {
            const device = inspect(graph)[kind];
            if (owned(device, state[kind], graph)) return;
          } catch (error) {
            if (i === 5) throw error;
          }
        }
        throw new SetupError(failed);
      }

      let pair;
      try {
        pair = inspect(graph);
      } catch (error) {
        if (action !== "repair") throw error;
        await removeOwned("mic");
        graph = await scan();
        pair = inspect(graph);
      }
      try {
        if (!pair.sink) await load("sink");
        if (!pair.mic) await load("mic");
      } catch (error) {
        // Roll back only this attempt. In particular, never tear down a
        // pre-existing sink if the server refuses the second module.
        try {
          if (!pair.mic && client === session) await removeOwned("mic");
          if (!pair.sink && client === session) await removeOwned("sink");
        } catch { /* Leave busy or unverifiable devices in place. */ }
        throw error;
      }
      pair = inspect(graph);
      if (!pair.mic || !pair.sink || !current() || client !== session) throw new SetupError(failed);
      if (playback && (playback.sink !== pair.sink.index || playback.mic !== pair.mic.index || playback.link !== pair.link)) {
        close();
        return setup("check", current);
      }
      if (!playback) {
        const output = await openPinned(session, pair.sink, "SoundDeck Mix", current);
        playback = { ...output, mic: pair.mic.index, link: pair.link };
      }
      playback.paused = false;
      return { ...status, token: playback.token };
    } catch (error) {
      if (playback || !("defaultInput" in status)) close();
      if (error?.message === offline && serverCookie === undefined) serverCookie = null;
      const message = error instanceof SetupError ? error.message : failed;
      return { ...status, disabled: state?.disabled === true, message };
    }
  }

  return {
    sync(action, current = () => true) {
      if (!["check", "enable", "disable", "repair"].includes(action)) throw new Error("Unknown Linux audio action");
      queue = queue.then(() => setup(action, current));
      return queue;
    },
    monitor(label, current = () => true) {
      queue = queue.then(() => selectMonitor(label, current));
      return queue;
    },
    write(token, samples) {
      const output = monitor?.token === token ? monitor : playback;
      if (!output || output.paused || token !== output.token || !(samples instanceof Float32Array) || samples.length !== 960) return;
      const { stream } = output;
      // At most 40 ms in Node in addition to the server buffer.
      if (!stream.destroyed && stream.writableLength < 4 * samples.byteLength) {
        stream.write(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
      }
    },
    close
  };
}

module.exports = { createLinuxAudio };
