<div align="center">

<img src="docs/icon.png" alt="SoundDeck Studio" width="96" height="96" />

# SoundDeck Studio

SoundDeck Studio is a free, open-source soundboard for Windows, macOS and Linux.<br>
Use global hotkeys to play clips through your microphone in Discord, OBS Studio, and game voice chat.

[![Latest release](https://img.shields.io/github/v/release/MaksimPeterburgskiy/sounddeck-studio?label=download&color=1db7a6)](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/latest)
[![CI](https://github.com/MaksimPeterburgskiy/sounddeck-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/MaksimPeterburgskiy/sounddeck-studio/actions/workflows/ci.yml)
[![Latest downloads](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2FMaksimPeterburgskiy%2Fsounddeck-studio%2Fmain%2Fdocs%2Fdownloads-badge.json)](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/latest)
[![License: GPLv3](https://img.shields.io/badge/license-GPLv3-blue.svg)](LICENSE)

[Stable releases](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/latest) · [Beta builds](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases?q=beta+prerelease%3Atrue+draft%3Afalse) · [Linux packages](docs/linux-packaging.md) · [Quick start](#quick-start) · [Audio setup](#play-sounds-through-your-microphone) · [FAQ](#faq)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://github.com/user-attachments/assets/a45f3eec-d4c5-451d-97a9-62407d88d205" />
  <img src="https://github.com/user-attachments/assets/5629a9c2-176a-43ee-b760-435b25f2f235" alt="SoundDeck Studio with eight sounds, their waveforms, and assigned hotkeys on the Stream board" />
</picture>

</div>

## Quick start

1. [Download SoundDeck Studio](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/latest). Choose the **Setup** `.exe` for [Windows 10 or 11](docs/windows-soundboard.md) (64-bit) or the `.pkg` for [macOS 13 or later](docs/mac-soundboard.md). On **x86-64 Linux**, [choose a DEB, RPM, Arch package or Flatpak](docs/linux-packaging.md) when the release includes one.
2. Drag an audio file onto a board. Click **▶** on the pad to hear it.
3. Click the hotkey field at the bottom of the pad and press the keys you want to use.

## Play sounds through your microphone

Open **Devices** and choose your microphone. Turn on both **Send microphone** and **Send soundboard** so people can hear your voice and your clips.

| Your setup | Input to select in Discord, OBS, or your game |
| --- | --- |
| [Windows with Direct](docs/windows-soundboard.md) (default on new installs) | The same microphone you chose in SoundDeck |
| [Windows with VB-CABLE](docs/windows-soundboard.md#use-vb-cable-instead) | **CABLE Output** |
| [macOS](docs/mac-soundboard.md) | **BlackHole 2ch** |
| [Linux](docs/linux-packaging.md#desktop-and-audio) with PipeWire-Pulse or PulseAudio | **SoundDeck Mic** |

On Linux, both sends start off. Once **Devices** shows **SoundDeck Mic is ready**, enable the sends you want. Keep your headphones or speakers as the system output. Minimize SoundDeck to keep it running. Closing the window quits.

With Direct, quitting SoundDeck or switching mics restores the original input, even if you muted it in SoundDeck. Use your mic’s hardware mute for privacy.

[Set up Discord and test your mic](docs/discord-soundboard.md) · [Record a test clip in OBS Studio](docs/obs-soundboard.md)

## Features

- **Record your mic** or import audio from a URL. Trim clips, change their pitch or speed, and add reverb.
- **Play sounds and switch boards** with global hotkeys. Tap once, hold to play, or loop a clip. On Wayland, approve shortcuts through a supported desktop portal. Corsair G-keys and the [Stream Deck plugin](streamdeck-plugin/README.md) require Windows or macOS.
- **Mix your voice and clips** separately for your headphones and your call. Noise suppression and echo cancellation run on your device.
- **Share a board** and all its audio in one `.sdboard` file. Importing replaces the active board.
- **Automate playback** with the [HTTP and WebSocket API](docs/control-api.md).

## FAQ

### Do I need VB-CABLE on Windows?

No. The Windows **Setup** installer includes Direct, which sends clips through your usual mic. If your game or call app can’t hear them, [try VB-CABLE](docs/windows-soundboard.md#use-vb-cable-instead).

### How do I use the soundboard in Discord on a Mac?

The [macOS installer](docs/mac-soundboard.md) includes BlackHole 2ch. Choose your mic in SoundDeck and **BlackHole 2ch** in Discord’s **Voice & Video** settings. [Run a mic test](docs/discord-soundboard.md#test-what-others-hear) to check both your voice and the clip.

### How do I update on Linux?

DEB, RPM and Arch builds check for updates automatically. Choose **Restart to update** or **Later**. For Flatpak and older builds without a check button, [install the new package manually](docs/linux-packaging.md#updates-and-channels).

### Can I use SoundDeck Studio as a free Soundpad alternative?

Yes. You can assign hotkeys to your own audio files, play them in voice chat, and trim or adjust each clip on Windows, macOS and Linux.

## Feature requests

[Open an issue](https://github.com/MaksimPeterburgskiy/sounddeck-studio/issues/new?template=feature_request.yml) and tell us what you’d like to do.

---

[Contributing](CONTRIBUTING.md) · [Report a security issue](SECURITY.md) · [GNU GPL v3](LICENSE) © Maksim Peterburgskiy
