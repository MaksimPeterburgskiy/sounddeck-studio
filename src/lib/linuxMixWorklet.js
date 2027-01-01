// A terminal tap on the existing Web Audio mix. Cap the number of packets
// waiting for the renderer so it can't replay old speech after a stall.
class LinuxMix extends AudioWorkletProcessor {
  constructor() {
    super();
    this.pending = 0;
    this.offset = 0;
    this.samples = new Float32Array(960);
    this.port.onmessage = () => this.pending--;
  }

  process([[left, right]]) {
    if (!left) return true;
    for (let i = 0; i < left.length; i++) {
      this.samples[this.offset++] = left[i];
      this.samples[this.offset++] = right[i];
      if (this.offset === this.samples.length) {
        if (this.pending < 5) {
          this.port.postMessage(this.samples);
          this.pending++;
        }
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("sounddeck-linux-mix", LinuxMix);
