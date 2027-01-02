# Contributing to SoundDeck Studio

## Reporting bugs

Use the [bug report template](https://github.com/MaksimPeterburgskiy/sounddeck-studio/issues/new/choose). Include your operating system, app version, and steps to reproduce. For security issues, use the private reporting process in [SECURITY.md](SECURITY.md).

## Pull requests

1. Open an issue before starting a feature or changing behavior.
2. Target `main` and keep each pull request to one logical change.
3. Add or update unit tests when you change logic in `src/lib/`.
4. Run `pnpm run build` and `pnpm test` locally. CI checks both.
5. Explain what changed and why. Include screenshots or a recording for UI changes.

A maintainer reviews each pull request before merging. Use a descriptive title because it becomes the squash commit message.

## Development setup

- Windows 10/11 (64-bit), macOS 13 Ventura or later, or [x86-64 Linux](docs/linux-packaging.md)
- Node.js 24.6+
- pnpm 12.26.0 (pinned in `package.json`)
- On Linux, install FFmpeg, pactl and the [Electron libraries](packaging/linux/control). Use `pnpm install --frozen-lockfile --ignore-scripts` in place of `pnpm install` below to skip building the unused Corsair SDK.
- For Windows packaging, CMake 3.15+ and a Windows x64 toolchain with C and C++17 support. For local development, CMake and C++17 are optional and enable cable detection.

```bash
git clone https://github.com/MaksimPeterburgskiy/sounddeck-studio.git
cd sounddeck-studio
pnpm install
pnpm start
```

| Command | What it does |
| --- | --- |
| `pnpm start` | Start Vite and Electron with hot reload. Use local FFmpeg and yt-dlp when available or fetch verified copies. |
| `pnpm test` | Run the Vitest unit tests |
| `pnpm run build:streamdeck` | Type-check and build the Stream Deck plugin |
| `pnpm run pack:streamdeck` | Build the plugin and pack a versioned installer in `streamdeck-plugin/dist/` |
| `pnpm --filter @sounddeck/streamdeck-plugin validate` | Validate the plugin with the Stream Deck CLI |
| `pnpm run build` | Type-check (tsc) and bundle the renderer |
| `pnpm run dist:win` | Build Direct, fetch VB-CABLE, and write the Windows installer and portable executable to `release/` |
| `pnpm run dist:mac` | Build the signed and notarized macOS package and updater artifacts into `release/` |
| `pnpm dist:linux` | Prepare the [Linux packages](docs/linux-packaging.md) in `release/linux/` |
| `pnpm run dist:mac:unsigned` | Build an unsigned macOS app for smoke tests |

Windows and macOS builds bundle the Stream Deck plugin. Packing stages its manifest in the ignored `streamdeck-plugin/dist/` directory and leaves tracked files unchanged. Stable versions map to `x.y.z.99999` and betas to `x.y.z.n`.

On Linux, [build and check the packages](docs/linux-packaging.md#build-from-source) in a disposable environment. Test hardware keys on the matching device. Test NSIS and [VB-CABLE](docs/windows-vbcable-provenance.md) on Windows, and BlackHole and notarized packages on macOS.

## Project layout

```
electron/   Main process (window, tray, hotkeys, library storage, Corsair, auto-update)
src/        Renderer (React + TypeScript)
src/lib/    Board model, audio engine, hotkey parsing, waveforms
native/     Windows microphone effect, audio host, and cable detection
build/      Packaging resources (icons, NSIS script, generated macOS package inputs)
streamdeck-plugin/ Stream Deck actions, property inspector, and packaging
scripts/    Build and packaging helpers
packaging/linux/  Linux package templates and desktop integration
```

## Releases

The installed Windows app can send Direct setup reports to a private tracker. See the [reporting service guide](services/reports/README.md) for deployment, verification and the release URL.

Target `main` for pull requests. Maintainers start the [Release workflow](.github/workflows/release.yml) to bump the version on `main` and fast-forward `prod`. The workflow creates a draft, builds the packages, and publishes automatically after checking the assets and update feeds. If validation fails, the release stays in draft.

The [Beta workflow](.github/workflows/beta.yml) publishes a prerelease each night if `main` has changed since the last build. Maintainers can also run it manually. It sets the version only in the build, leaving `prod` and `package.json` on `main` unchanged.

### Linux packages

Pull requests build and test all four formats with a temporary beta version and use disposable keys in signing tests. Stable and beta builds upload four installers and the native update archive from the version job’s commit. A separate runner signs the installer checksums and the native update manifest. Publication requires all nine Linux asset digests to match. A name collision fails the upload. After a partial upload, confirm the release is still a draft and remove only the assets produced by the failed job before rerunning it. If rebuilding packages, regenerate their signed metadata too.

Run both release workflows from `main`. Configure the GitHub Actions environment `linux-signing` to allow only the `main` branch. Its secret `LINUX_UPDATE_PRIVATE_KEY` holds a PKCS#8 PEM for ML-DSA-87. The signing job verifies both signatures against [the pinned public key](electron/linux-update-public.pem) before uploading. Never use the production key for local tests. To recover a lost secret, restore it from the secured backup and confirm the public key matches. Replacing the key requires a trust transition for installed clients. If the key is compromised, suspend publication and distribute a newly trusted installer independently.

Windows and macOS keep their updater feeds. The beta workflow skips already published builds, ignores release and badge commits for nightly freshness, and keeps five published betas.

### macOS compatibility

`build.mac.minimumSystemVersion` in `package.json` sets the minimum macOS version (`13.0.0`) for the app, installer, and BlackHole. `scripts/prepare-mac-release-assets.mjs` writes the matching Darwin kernel version (`22.0.0`) to update feeds because electron-updater compares it with `os.release()`. Keep these values in sync so older Macs don't receive incompatible updates.
