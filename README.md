<div align="center">

<img src="docs/icon.png" alt="SoundDeck Studio" width="96" height="96" />

# SoundDeck Studio

A soundboard for Windows and macOS. Play clips with global hotkeys or Corsair G-keys and mix them with your microphone in Discord, OBS, or games.

[![Latest release](https://img.shields.io/github/v/release/MaksimPeterburgskiy/sounddeck-studio?label=download&color=1db7a6)](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/latest)
[![CI](https://github.com/MaksimPeterburgskiy/sounddeck-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/MaksimPeterburgskiy/sounddeck-studio/actions/workflows/ci.yml)
[![Latest downloads](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2FMaksimPeterburgskiy%2Fsounddeck-studio%2Fmain%2Fdocs%2Fdownloads-badge.json)](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/latest)
[![License: GPLv3](https://img.shields.io/badge/license-GPLv3-blue.svg)](LICENSE)

[Download](#download) · [Audio setup](#play-sounds-in-a-call) · [Stream Deck](streamdeck-plugin/README.md) · [Control API](docs/control-api.md) · [Feature requests](#feature-requests)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://github.com/user-attachments/assets/a45f3eec-d4c5-451d-97a9-62407d88d205" />
  <img src="https://github.com/user-attachments/assets/5629a9c2-176a-43ee-b760-435b25f2f235" alt="SoundDeck Studio with eight sounds, their waveforms, and assigned hotkeys on the Stream board" />
</picture>

</div>

## Download

Choose [stable](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/latest) or [0.1.27-beta.7](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/tag/v0.1.27-beta.7). In the filenames below, `x.y.z` stands for the version, including any beta suffix.

| Platform | File | What it installs |
| --- | --- | --- |
| Windows 10 or 11 (64-bit) | `SoundDeck-Studio-Setup-x.y.z.exe` | Stable 0.1.26 includes [VB-CABLE](https://vb-audio.com/Cable/). The beta adds Direct and makes VB-CABLE optional. |
| macOS 13 Ventura or later | `SoundDeck.Studio-x.y.z.pkg` | The signed and notarized package installs SoundDeck in `/Applications` and includes BlackHole 2ch. |

Installed copies check for updates and apply them on restart. The portable Windows build (`SoundDeck-Studio-x.y.z.exe`) skips driver setup and automatic updates. Windows SmartScreen may warn you about unsigned builds.

## Play sounds in a call

### Windows with Direct (beta)

Fresh installs of the Windows beta use Direct. To switch from another mode, choose **Settings → Microphone mode → Switch to Direct**. Changing modes requires the installed app.

1. In **Devices → Direct microphone**, choose your mic. Approve the Windows administrator prompt. Audio may cut out briefly during setup.
2. Select the same microphone in Discord, OBS, or your game.
3. In **Devices**, choose whether to send your voice, soundboard clips, or both to other apps. For clips alone, turn off the microphone in SoundDeck and keep it unmuted in Windows.

**Use your mic's hardware mute for privacy.** Quitting SoundDeck or switching mics restores your original input. Apps using exclusive mode or disabled audio enhancements can bypass SoundDeck.

### Windows with VB-CABLE or macOS with BlackHole

- **SoundDeck 0.1.26 for Windows** installs VB-CABLE if missing and upgrades older drivers during setup or automatic updates. It keeps current and newer drivers.
- **SoundDeck 0.1.27-beta.7 for Windows** offers **VB-CABLE** in **Settings → Microphone mode** for apps that can't hear Direct.

Restart Windows after the first cable install or when prompted.

1. Open **Devices** and check that SoundDeck found VB-CABLE or BlackHole 2ch.
2. Choose whether to send your microphone, the soundboard, or both to the virtual mic.
3. In your call or recording app, select **CABLE Output** on Windows or **BlackHole 2ch** on macOS as the microphone.

To hear clips yourself, choose your headphones under **Devices → Headphones** and turn on soundboard playback.

### Troubleshooting

- **VB-CABLE disappeared after an update.** Restart Windows to finish any pending driver changes. Click **Refresh devices** in SoundDeck and reselect **CABLE Output** in your other app. Windows can assign new device IDs during an upgrade. If the driver is missing, run setup again on 0.1.26 or reinstall it under **Settings → Microphone mode** in the beta.
- **An app can't hear your voice through VB-CABLE.** SoundDeck normally opens your mic when an app listens to the cable. Mic monitoring, recording, and the level meters on the visible **Devices** page also activate it. Some ASIO and kernel streaming apps are hard to detect. In **Devices**, try keeping the microphone on between calls. This can prevent Windows from sleeping while SoundDeck runs.
- **Recording, mic passthrough, or hotkeys fail on macOS.** In **System Settings → Privacy & Security**, allow SoundDeck Studio under **Microphone** for audio or **Input Monitoring** for hotkeys.

## Boards and playback

- Choose a board in the sidebar. Drag in audio files or import a URL. SoundDeck copies `.wav`, `.mp3`, `.ogg`, `.flac`, `.m4a`, `.aac`, and `.webm` files into its library.
- **Recorder** saves clips to the active board. Open the clip editor to trim a recording or adjust its speed.
- Choose **Tap** to start a sound or **Hold** to play it until you release the key. In Tap mode, a second press can restart the sound, play another copy, or stop it.
- Assign keyboard shortcuts or Corsair G-keys (`G1`–`G20` through iCUE) to play sounds and switch boards. Sound hotkeys work on the active board, so you can reuse keys across boards. The default shortcut to stop all sounds is `Ctrl+Alt+Space`.
- Export a board as a `.sdboard` file to share its sounds and audio. **Importing replaces the active board.** Create an empty board first to keep your current one.

## Audio controls

Set separate mic and soundboard levels for your headphones and the mix other apps hear. Echo cancellation reduces speaker audio picked up by your mic.

Noise suppression runs locally with DeepFilterNet 3 (default), DPDFNet-2, DPDFNet-8, or FastEnhancer Medium. Drag filters before or after noise suppression to change the processing order. Filters include a high-pass filter, downward expander, de-esser, five-band EQ, compressor, limiter, and gain.

## Stream Deck and external control

1. In **Settings → External control**, turn on **Enable external control**. It's off by default.
2. Install the plugin from that section and confirm in Stream Deck. You can also open `SoundDeck-Studio-StreamDeck-x.y.z.streamDeckPlugin` from [Releases](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases).
3. The plugin connects automatically on the same computer. Follow the [Stream Deck guide](streamdeck-plugin/README.md) to set up keys, dials, and board slots.

**Update plugin** appears when a connected plugin identifies itself as a GitHub download and the bundled version is newer. SoundDeck skips this prompt for Marketplace installs and plugins that don't report their source. Dismissing the notice hides it for that version. Stream Deck may ask for confirmation or require you to remove the old plugin first.

For scripts and other clients, copy the port and token from Settings and see the [external control API](docs/control-api.md). Leave **Allow connections from other devices** off for local clients, including Stream Deck. Enabling it sends commands and the token over your network without encryption.

## Beta builds

In **Settings → Updates**, set **Update channel** to **Beta** or install a prerelease from [Releases](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases). Nightly builds run when `main` changes. A beta replaces the stable app in place.

Stable installs skip betas by default. Beta installs receive new betas until a newer stable release ships. Switching back early can install an older version that can't read boards or settings saved in the beta.

**On Windows**, the 0.1.27-beta.7 updater blocks 0.1.26 and earlier because they can't restore a Direct microphone. Switching to stable waits for a compatible release.

## Feature requests

Have an idea for SoundDeck? [Open an issue](https://github.com/MaksimPeterburgskiy/sounddeck-studio/issues/new?template=feature_request.yml) and tell us what problem it would solve and how it should work. We can't promise to take on every request.

## Development

See [Contributing](CONTRIBUTING.md) for setup, build commands, and release instructions. Open an issue before starting a feature or behavior change. Target `main` for pull requests.

Report vulnerabilities [privately](SECURITY.md).

## License

[GNU GPL v3](LICENSE) © Maksim Peterburgskiy
