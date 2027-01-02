// Keep each Web Audio mix on a silent context. Only the corresponding
// non-movable Pulse stream can play it, even when a device disappears.
export class LinuxOutput {
  readonly bus: GainNode;
  private tap?: AudioWorkletNode;
  private module?: Promise<void>;
  private token?: string;

  constructor(private context: AudioContext, private failed: () => void) {
    this.bus = context.createGain();
  }

  close() {
    this.token = undefined;
    if (!this.tap) return;
    this.tap.port.onmessage = null;
    this.tap.port.close();
    this.bus.disconnect(this.tap);
    this.tap = undefined;
  }

  async open(token?: string): Promise<"selected" | "failed"> {
    if (token !== this.token) this.close();
    if (!token) return "failed";
    this.token = token;
    try {
      this.module ??= this.context.audioWorklet.addModule(new URL("./linuxMixWorklet.js", import.meta.url));
      await this.module;
      if (this.token !== token) return "failed";
      if (this.tap) return "selected";
      const tap = new AudioWorkletNode(this.context, "sounddeck-linux-mix", {
        numberOfOutputs: 0, channelCount: 2, channelCountMode: "explicit"
      });
      tap.port.onmessage = ({ data }) => {
        if (this.tap !== tap) return;
        void window.sounddeck.sendLinuxMix(token, data).catch(() => {}).finally(() => tap.port.postMessage(null));
      };
      tap.onprocessorerror = () => {
        if (tap !== this.tap) return;
        this.close();
        this.failed();
      };
      this.bus.connect(tap);
      this.tap = tap;
      return "selected";
    } catch {
      this.module = undefined;
      return "failed";
    }
  }
}
