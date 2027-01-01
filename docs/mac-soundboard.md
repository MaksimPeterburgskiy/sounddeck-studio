# Install SoundDeck Studio on macOS

SoundDeck Studio runs on Apple silicon and Intel Macs with macOS 13 Ventura or later. The installer includes **BlackHole 2ch**, a virtual microphone that carries your voice and clips to other apps.

## Install the app and allow access

1. Download the **macOS installer** (`.pkg`) from the [latest release](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/latest). Run it, then open SoundDeck Studio from **Applications**.
2. Allow **Microphone** access when prompted so SoundDeck can record and send your voice.
3. To trigger clips while another app is in front, open **System Settings → Privacy & Security → Input Monitoring** and enable SoundDeck Studio. Reopen the app if macOS asks.

## Set up your microphone

1. In SoundDeck, open **Devices**. Under **Microphone input**, choose your Mac’s built-in mic, headset, or USB mic.
2. Under **Virtual mic**, turn on **Send microphone to virtual mic** and **Send soundboard to virtual mic**.
3. In your call app or game, select **BlackHole 2ch** as the input. Leave the output set to your headphones or speakers.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://github.com/user-attachments/assets/04fcdc83-bb8d-451a-a204-07389a69b760" />
  <img src="https://github.com/user-attachments/assets/b9acae47-6cb3-4608-8bca-d4c15ec323cf" alt="macOS Virtual mic settings with both sends on and BlackHole 2ch selected for other apps" width="640" />
</picture>

Drag an audio file onto a board. Start a [Discord mic test](discord-soundboard.md) or [make a short recording in OBS](obs-soundboard.md). Say a few words, then play the clip. Listen for both in the playback.

## Troubleshooting

**BlackHole 2ch is missing.** Run the `.pkg` installer again, then click **Refresh devices** in SoundDeck. Reopen your call app if its input list hasn’t updated.

**Clips play, but your voice is missing.** Check **System Settings → Privacy & Security → Microphone**. Allow SoundDeck Studio to use your mic, then check that **Microphone input** in SoundDeck names your physical mic.

**Hotkeys don’t work outside SoundDeck.** Check **Hotkeys → Enable global hotkeys**. If you see **Allow Input Monitoring**, click **Open System Settings** and allow SoundDeck Studio.

[SoundDeck Studio](../README.md) · [Discord setup](discord-soundboard.md) · [OBS Studio setup](obs-soundboard.md)
