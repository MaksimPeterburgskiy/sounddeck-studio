import type { AudioSettings, DirectMicConfig, DirectMicInput, DirectMicOutput, DirectMicStatus } from "../types";
import type { MicChain } from "./micChain";

const SAMPLES = 480 * 2;
const SILENCE = new Float32Array(SAMPLES);
// Allow one bounded IPC burst to reach the worklet, which can retire
// individual tickets. Flush the whole lane only if it stops responding.
const MAX_IN_FLIGHT = 8;
// The host has a 60 ms playback deadline, including both sides of IPC.
const MAX_AGE_MS = 45;
const modules = new WeakMap<AudioContext, Promise<void>>();
let nextPair = 0;

function loadModule(context: AudioContext) {
  let loading = modules.get(context);
  if (!loading) {
    if (context.sampleRate !== 48000) throw new Error("Direct microphone processing requires 48 kHz.");
    loading = context.audioWorklet.addModule(new URL("./directMicWorklet.js", import.meta.url));
    modules.set(context, loading);
    void loading.catch(() => modules.delete(context));
  }
  return loading;
}

export function directMicConfig(settings: AudioSettings, localDemand: boolean): DirectMicConfig {
  const lease = localDemand || settings.monitorMicToHeadphones || (settings.micPassthrough && settings.micPassthroughAlwaysOn);
  const voice = settings.micPassthrough && !settings.micVirtualMuted && settings.micVirtualVolume > 0;
  return {
    endpointId: settings.directMicEndpointId!,
    referenceId: settings.directMicReferenceId ?? "",
    active: true,
    capture: voice || lease,
    voice,
    clips: settings.soundboardToVirtualMic && !settings.soundboardVirtualMuted && settings.soundboardVirtualVolume > 0,
    echoCancellation: settings.echoCancellationEnabled,
    lease
  };
}

interface Block {
  id: number;
  samples: Float32Array;
}

// The worklet is a terminal (zero outputs). In particular, no mic return or
// clip send ever needs a connection to a physical playback destination.
class Tap {
  readonly input?: AudioWorkletNode;
  private readonly node: AudioWorkletNode;
  private outstanding = new Set<number>();
  private draining = false;
  private resetPending = false;
  private repeatReset = false;

  constructor(
    private readonly bus: GainNode,
    voice: boolean,
    receive: (block: Block) => void,
    failed: () => void
  ) {
    const context = bus.context;
    const processorOptions = { id: voice ? ++nextPair : 0 };
    if (voice) {
      this.input = new AudioWorkletNode(context, "sounddeck-direct-input", {
        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2], processorOptions
      });
      this.input.onprocessorerror = failed;
    }
    this.node = new AudioWorkletNode(context, "sounddeck-direct-return", {
      numberOfInputs: 1, numberOfOutputs: 0, channelCount: 2, channelCountMode: "explicit", processorOptions
    });
    this.node.onprocessorerror = failed;
    this.node.port.onmessage = ({ data }: MessageEvent<Block | null>) => {
      if (!data) {
        this.resetPending = false;
        if (this.repeatReset) {
          this.repeatReset = false;
          this.flush();
        } else this.draining = false;
        return;
      }
      if (this.outstanding.delete(data.id)) receive(data);
    };
    bus.connect(this.node);
  }

  request(id: number, input?: Float32Array, expiresAt?: number) {
    if (this.draining || this.bus.context.state !== "running") return false;
    if (this.outstanding.size >= MAX_IN_FLIGHT) {
      // Stop posting until a stalled render thread acknowledges the flush.
      this.draining = true;
      this.flush();
      return false;
    }
    this.outstanding.add(id);
    // Transfer only our own buffer; a preload may provide a view into a
    // larger allocation or keep using its original backing store.
    const samples = input?.slice() ?? new Float32Array(SAMPLES);
    this.node.port.postMessage({ id, samples, expiresAt }, [samples.buffer]);
    return true;
  }

  flush() {
    // One reset can be in flight at a time. If packets were posted behind
    // it, hold off until the worklet acknowledges the follow-up reset too.
    if (this.resetPending && this.outstanding.size) this.repeatReset = this.draining = true;
    this.outstanding.clear();
    if (this.resetPending) return;
    this.resetPending = true;
    this.node.port.postMessage(null);
  }

  dispose() {
    this.node.port.onmessage = null;
    this.node.onprocessorerror = null;
    this.node.port.postMessage(false);
    this.node.port.close();
    if (this.input) {
      this.input.onprocessorerror = null;
      this.input.port.close();
    }
    this.bus.disconnect(this.node);
  }
}

type Pending = Pick<DirectMicOutput, "generation" | "sequence"> & Partial<Pick<DirectMicOutput, "voice" | "clips">> & { at: number };
type Lane = "voice" | "clips";

/** One verified endpoint. The host owns activation, capture permissions and final send gates. */
export class DirectMicBridge {
  private config?: DirectMicConfig;
  private status?: DirectMicStatus;
  private revision = 0;
  private configuring?: Promise<void>;
  private disposed = false;
  private clip?: Tap;
  private mic?: { chain: MicChain; tap: Tap; gain: GainNode };
  private micFailed = false;
  private unsubscribers: Array<() => void>;
  private generation = -1;
  private sequence = -1;
  private serial = 0;
  private pending = new Map<number, Pending>();
  private lastAt = 0;
  private guardFrames = 0;
  private deadlineTimer?: ReturnType<typeof setTimeout>;
  private clipTime = -1;
  private clipAdvancedAt = 0;
  private nextClipRestart = 0;
  private captureWaiters = new Set<() => void>();

  constructor(
    readonly endpointId: string,
    private readonly clipBus: GainNode,
    private readonly changed: () => void,
    private readonly resetFilters: () => void,
    private readonly restartClipClock: () => void
  ) {
    this.unsubscribers = [
      window.sounddeck.onDirectMicStatus((status) => {
        if (this.disposed || (status.endpointId !== this.endpointId && !(status.state === "off" && !status.endpointId))) return;
        if (!this.updateStatus(status) || this.configuring) return;
        this.changed();
        this.notifyWaiters();
      }),
      window.sounddeck.onDirectMicAudio((packet) => this.receive(packet))
    ];
  }

  private updateStatus(status: DirectMicStatus) {
    const previous = this.status;
    if (previous?.serial !== undefined && status.serial !== undefined && status.serial < previous.serial) return false;
    this.status = status;
    if (!previous) return true;
    if (previous.state !== status.state || previous.muted !== status.muted ||
        (previous.listening !== status.listening && !this.config?.lease)) {
      this.flush();
    } else if (previous.echoCancellation !== status.echoCancellation) {
      this.retireVoice(true);
    } else if (previous.listening === status.listening) return false;
    return true;
  }

  get available() {
    return !this.disposed && (this.status?.state === "active" || this.status?.state === "waiting");
  }

  get ready() { return this.available && Boolean(this.clip); }
  get live() { return !this.disposed && this.status?.state === "active"; }
  get wantsClips() { return Boolean(this.live && this.clip && this.config?.clips); }
  get echoCancellation() { return this.live ? this.status!.echoCancellation : "disabled"; }
  get micGain() { return this.mic?.gain; }
  get micReady() { return this.wantsCapture && Boolean(this.mic); }
  get busy() { return Boolean(this.configuring); }

  get wantsCapture() {
    return Boolean(this.available && this.config?.capture && (this.config.lease || this.status?.listening || this.live));
  }

  private notifyWaiters() {
    for (const check of this.captureWaiters) check();
  }

  // A recording-only lease can be the first client to wake the effect.
  // Wait for real activation rather than handing out an inert stream.
  waitForCapture() {
    return new Promise<boolean>((resolve) => {
      const finish = (ready: boolean) => {
        clearTimeout(timer);
        this.captureWaiters.delete(check);
        resolve(ready);
      };
      const check = () => {
        if (this.disposed || this.status?.muted || (!this.busy && !this.micReady)) finish(false);
        else if (this.live && (!this.config?.echoCancellation || this.echoCancellation === "active")) finish(true);
      };
      const timer = setTimeout(() => finish(false), 2000);
      this.captureWaiters.add(check);
      check();
    });
  }

  async configure(config: DirectMicConfig) {
    this.micFailed = false;
    const previous = this.config;
    const unchanged = previous && (this.configuring || this.ready) &&
      (Object.keys(config) as Array<keyof DirectMicConfig>).every((key) => config[key] === previous[key]);
    if (!unchanged) {
      const revision = ++this.revision;
      this.config = config;
      if (!previous || !this.live) {
        this.status = undefined;
        this.flush();
      } else {
        const resetCapture = previous.capture !== config.capture ||
          previous.echoCancellation !== config.echoCancellation ||
          (config.echoCancellation && previous.referenceId !== config.referenceId);
        if (resetCapture || previous.voice !== config.voice) this.retireVoice(resetCapture);
        if (previous.clips !== config.clips) {
          this.clip?.flush();
          this.clipTime = -1;
          for (const packet of this.pending.values()) packet.clips = SILENCE;
        }
      }
      this.configuring = this.prepare(config, revision).finally(() => {
        if (revision === this.revision) {
          this.configuring = undefined;
          this.notifyWaiters();
        }
      });
    }
    // A settings update can supersede a still-opening recorder or meter.
    // Both callers need the current native route before attaching the graph.
    while (this.configuring && !this.disposed) await this.configuring;
  }

  private async prepare(config: DirectMicConfig, revision: number) {
    try {
      // Submit mutes synchronously, before any sink change or module load.
      await Promise.all([
        window.sounddeck.configureDirectMic(config).then((status) => {
          if (!this.disposed && revision === this.revision) {
            if (status.endpointId === this.endpointId) this.updateStatus(status);
            else this.status = undefined;
          }
        }),
        this.prepareClips(revision)
      ]);
    } catch (error) {
      if (this.disposed || revision !== this.revision) return;
      this.status = undefined;
      console.warn("Direct microphone could not be started", error);
    }
  }

  private async prepareClips(revision: number) {
    if (this.clip) return;
    try {
      await loadModule(this.clipBus.context as AudioContext);
      if (this.disposed || revision !== this.revision) return;
      this.clip = new Tap(this.clipBus, false, (block) => this.complete("clips", block), () => this.fail("clips"));
    } catch (error) {
      // A clip graph failure must leave voice, local meters and recording usable.
      if (!this.disposed && revision === this.revision) console.warn("Direct soundboard output could not be started", error);
    }
  }

  async attach(chain: MicChain, volume: number) {
    if (this.micFailed || this.mic?.chain === chain) return;
    await loadModule(chain.context);
    if (!this.wantsCapture || this.mic?.chain === chain || chain.isDisposed) return;
    this.detach();
    const gain = chain.context.createGain();
    gain.gain.value = this.config?.voice ? volume : 0;
    const tap = new Tap(gain, true, (block) => this.complete("voice", block), () => this.fail("voice"));
    chain.setSource(tap.input);
    chain.output.connect(gain);
    this.mic = { chain, tap, gain };
  }

  detach() {
    if (!this.mic) return;
    const { chain, gain, tap } = this.mic;
    this.mic = undefined;
    chain.setSource(undefined);
    chain.output.disconnect(gain);
    tap.dispose();
    gain.disconnect();
  }

  private fail(lane: Lane) {
    if (this.disposed) return;
    this.flush();
    if (lane === "voice") {
      this.micFailed = true;
      this.detach();
      this.resetFilters();
    } else {
      this.clip?.dispose();
      this.clip = undefined;
    }
    this.changed();
    this.notifyWaiters();
  }

  private flush() {
    clearTimeout(this.deadlineTimer);
    this.deadlineTimer = undefined;
    this.pending.clear();
    this.clipTime = -1;
    this.clip?.flush();
    this.retireVoice(true);
  }

  private retireVoice(resetCapture: boolean) {
    if (resetCapture) this.mic?.tap.flush();
    for (const packet of this.pending.values()) packet.voice = SILENCE;
    // A monitor or recorder can keep a delayed filter alive while the send
    // is muted. Do not let that audio through when the send reopens.
    this.guardFrames = Math.ceil((this.mic?.chain.latencyMs ?? 0) * 48);
  }

  private checkClipClock(now: number) {
    // Chromium's silent sink can report "running" and still stop rendering
    // after a listener disconnects. The port keeps processing messages, so a
    // reply alone doesn't tell us whether any graph frames were rendered.
    const time = this.clipBus.context.currentTime;
    if (time !== this.clipTime) {
      this.clipTime = time;
      this.clipAdvancedAt = now;
    } else if (now - this.clipAdvancedAt >= 120 && now >= this.nextClipRestart) {
      this.nextClipRestart = now + 1000;
      this.clip?.flush();
      this.restartClipClock();
    }
  }

  private receive({ generation, sequence, samples, receivedAtMs }: DirectMicInput) {
    if (this.disposed || !this.config || !Number.isSafeInteger(generation) || generation < 0 ||
      !Number.isSafeInteger(sequence) || sequence < 0 || !(samples instanceof Float32Array) ||
      samples.length !== SAMPLES || generation < this.generation ||
      (generation === this.generation && sequence <= this.sequence)) return;
    const now = performance.now();
    // Only wall time is shared with the host. Convert the IPC delay once, before
    // any queued speech can reach local monitoring or a recording.
    const queuedMs = receivedAtMs === undefined ? 0 : Date.now() - receivedAtMs;
    const expired = !Number.isFinite(queuedMs) || Math.abs(queuedMs) > MAX_AGE_MS;
    const gap = this.generation !== -1 &&
      (generation !== this.generation || sequence !== this.sequence + 1 || now - this.lastAt > MAX_AGE_MS);
    if (gap || (expired && this.pending.size)) {
      this.flush();
      if (this.mic) this.resetFilters();
    }
    this.lastAt = now;
    this.generation = generation;
    this.sequence = sequence;
    if (!this.live || expired) {
      window.sounddeck.sendDirectMicAudio({ generation, sequence, voice: SILENCE, clips: SILENCE });
      return;
    }
    const id = ++this.serial;
    const pending: Pending = { generation, sequence, at: now - Math.max(0, queuedMs) };
    this.pending.set(id, pending);
    const echoReady = !this.config.echoCancellation || this.echoCancellation === "active";
    const capturing = this.micReady && echoReady && this.mic!.tap.request(id, samples, (receivedAtMs ?? Date.now()) + MAX_AGE_MS);
    if (!capturing || !this.config.voice) pending.voice = SILENCE;
    if (this.wantsClips) this.checkClipClock(now);
    if (!this.config.clips || !this.clip?.request(id)) pending.clips = SILENCE;
    this.drain(now);
  }

  private complete(lane: Lane, { id, samples }: Block) {
    const pending = this.pending.get(id);
    if (!pending || pending[lane] || !(samples instanceof Float32Array) || samples.length !== SAMPLES) return;
    if (lane === "voice" && this.guardFrames > 0) {
      samples.fill(0, 0, this.guardFrames * 2);
      this.guardFrames = Math.max(0, this.guardFrames - SAMPLES / 2);
    }
    const now = performance.now();
    pending[lane] = now - pending.at <= MAX_AGE_MS ? samples : SILENCE;
    this.drain(now);
  }

  private drain(now: number) {
    // Both graphs reply independently. Publish in capture order, filling
    // a late or missing lane with silence instead of delaying the other.
    for (const [id, packet] of this.pending) {
      const age = now - packet.at;
      if ((!packet.voice || !packet.clips) && this.pending.size < MAX_IN_FLIGHT && age < MAX_AGE_MS) {
        // Once one lane is ready, the deadline must not depend on another
        // input arriving. Only the oldest packet needs a timer.
        const completed = packet.voice ?? packet.clips;
        if (completed && completed !== SILENCE && !this.deadlineTimer) {
          this.deadlineTimer = setTimeout(() => {
            this.deadlineTimer = undefined;
            this.drain(performance.now());
          }, Math.ceil(MAX_AGE_MS - age));
        }
        break;
      }
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = undefined;
      this.pending.delete(id);
      // A timer can fire a little late. Only completions that arrived on
      // time are eligible, and never replay a queue after a main-thread stall.
      const fresh = age < 50;
      window.sounddeck.sendDirectMicAudio({
        generation: packet.generation, sequence: packet.sequence,
        voice: fresh && this.config?.voice && packet.voice ? packet.voice : SILENCE,
        clips: fresh && this.config?.clips && packet.clips ? packet.clips : SILENCE
      });
    }
  }

  dispose() {
    this.disposed = true;
    this.notifyWaiters();
    this.revision++;
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    clearTimeout(this.deadlineTimer);
    this.pending.clear();
    this.detach();
    this.clip?.dispose();
  }
}
