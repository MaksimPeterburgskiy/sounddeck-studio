# Microphone noise suppression

All models run locally in workers. DeepFilterNet 3 (DFN3) is the default. It uses libDF/Tract WASM and supports an attenuation limit of 6–30 dB or Unlimited (`100`, the default).

DPDFNet-2, DPDFNet-8, and FastEnhancer Medium run at full strength with ONNX Runtime Web (ORT) **1.31.1**. ORT uses single-threaded WASM on the CPU with proxy mode disabled.

## Fallback and recovery

The worklet delays raw audio by the model's algorithmic latency and crossfades between processed and raw audio over 5 ms. If an input sequence is missing, it discards stale queued and in-flight results, resets DSP and recurrent state, and waits for enough consecutive input to cover the delay.

ORT keeps its session. The bundled libDF binding has no reset function, so DFN3 rebuilds native state from the retained model bytes. It keeps the loaded WASM and attenuation setting.

## Assets and licenses

`pnpm run fetch:noise-models` checks downloaded and cached files against the URLs and SHA-256 hashes in [manifest.json](manifest.json). It copies ORT WASM from the pinned npm package, checks its hash, and writes verified assets atomically. `prebuild` runs this step for both `build` and `start`. Git ignores the binaries.

Windows, macOS and Linux packages include the assets alongside `deepfilter/`. `scripts/after-pack.cjs` verifies them again. Vite emits the local ORT Emscripten `.mjs`. Trusted IPC requires an explicit model ID from the catalog. No runtime downloads are needed.

- DPDFNet uses [Apache-2.0](LICENSE-DPDFNet).
- FastEnhancer and ONNX Runtime use MIT licenses ([FastEnhancer](LICENSE-FastEnhancer), [ONNX Runtime](LICENSE-ONNX-Runtime)).
- [NOTICE.txt](NOTICE.txt) lists sources, pinned revisions, and DSP port attribution. DFN3 licenses ship in `deepfilter/`.

## Delay at 48 kHz

| Model | Algorithmic delay | Worklet buffering | Total stage delay |
| --- | --- | --- | --- |
| DeepFilterNet 3 | 1,440 samples / 30 ms | 40 ms | 70 ms |
| DPDFNet-2 / DPDFNet-8 | 2,400 samples / 50 ms | 40 ms | 90 ms |
| FastEnhancer Medium | 704 samples / 14.67 ms | 26.67 ms | 41.33 ms |

Total delay includes the model's algorithmic delay and four hops of buffering (one assembled frame and three queued sequences). Device buffering adds to these totals.

Impulse measurements determine algorithmic delay. DFN3 needs a finite attenuation limit for this test because Unlimited suppresses the isolated impulse.

## DSP verification

The TypeScript DSP port and ORT WASM were compared with DPDFNet's Python streaming reference on a five-second, 48 kHz fixture.

| Model | Signal-to-noise ratio | Maximum sample error |
| --- | --- | --- |
| DPDFNet-2 | 112.10 dB | 2.98e-7 |
| DPDFNet-8 | 118.97 dB | 5.96e-7 |
