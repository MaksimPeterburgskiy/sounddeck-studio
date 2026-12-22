<div align="center">

<img src="docs/icon.png" alt="SoundDeck Studio" width="96" height="96" />

# SoundDeck Studio

A soundboard for Windows and macOS. Play clips in Discord, OBS, and games without switching apps.

[![Latest release](https://img.shields.io/github/v/release/MaksimPeterburgskiy/sounddeck-studio?label=download&color=1db7a6)](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/latest)
[![CI](https://github.com/MaksimPeterburgskiy/sounddeck-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/MaksimPeterburgskiy/sounddeck-studio/actions/workflows/ci.yml)
[![Latest downloads](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2FMaksimPeterburgskiy%2Fsounddeck-studio%2Fmain%2Fdocs%2Fdownloads-badge.json)](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/latest)
[![License: GPLv3](https://img.shields.io/badge/license-GPLv3-blue.svg)](LICENSE)

[Download](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/latest) · [Beta builds](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases?q=beta+prerelease%3Atrue+draft%3Afalse) · [Quick start](#quick-start) · [Audio setup](#play-sounds-in-a-call) · [Feature requests](#feature-requests)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://github.com/user-attachments/assets/a45f3eec-d4c5-451d-97a9-62407d88d205" />
  <img src="https://github.com/user-attachments/assets/5629a9c2-176a-43ee-b760-435b25f2f235" alt="SoundDeck Studio with eight sounds, their waveforms, and assigned hotkeys on the Stream board" />
</picture>

</div>

## Quick start

1. [Install SoundDeck](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/latest). Choose the **Setup** `.exe` for Windows 10 or 11 (64-bit) or the `.pkg` for macOS 13 or later.
2. Drag an audio file onto a board. Click **▶** on the pad to play it.
3. Click the hotkey field at the bottom of the pad, then press the keys you want to use.

## Features

- **Record your mic** or import audio from a URL. Trim clips, change their pitch or speed, and add reverb.
- **Play sounds and switch boards** with global hotkeys, Corsair G-keys, or a [Stream Deck](streamdeck-plugin/README.md). Tap once, hold to play, or loop a clip.
- **Mix your voice and clips** separately for your headphones and your call. Noise suppression and echo cancellation run on your device.
- **Share a board** and all its audio in one `.sdboard` file. Importing replaces the active board.
- **Automate playback** with the [HTTP and WebSocket API](docs/control-api.md).

## Play sounds in a call

In **Devices**, turn on the soundboard and your microphone. Then choose the matching input in Discord, OBS, or your game.

| Your setup | Microphone in the other app |
| --- | --- |
| Windows with Direct (beta) | The same mic you selected in **Devices** |
| Windows with VB-CABLE | **CABLE Output** |
| macOS | **BlackHole 2ch** |

With Direct, quitting SoundDeck restores your original mic. Use your mic’s hardware mute for privacy.

<details>
<summary>Audio setup and troubleshooting</summary>

- In the Windows beta, choose **Direct** or **VB-CABLE** under **Settings → Microphone mode**. For Direct, select your mic in **Devices** and approve setup.
- To send only clips through **Direct**, turn off the mic in SoundDeck and keep it unmuted in Windows.
- After installing **VB-CABLE**, restart Windows. Click **Refresh devices** in SoundDeck and reselect **CABLE Output** in your call app.
- On **macOS**, open **System Settings → Privacy & Security**. Allow **Microphone** for recording and **Input Monitoring** for global hotkeys.
- To hear your own clips, choose your headphones under **Devices → Headphones** and turn on soundboard playback.

</details>

## Feature requests

Have an idea? [Open an issue](https://github.com/MaksimPeterburgskiy/sounddeck-studio/issues/new?template=feature_request.yml) and tell us what you’d like to do and how it should work. We can’t promise to take on every request.

---

[Contributing](CONTRIBUTING.md) · [Report a security issue](SECURITY.md) · [GNU GPL v3](LICENSE) © Maksim Peterburgskiy
