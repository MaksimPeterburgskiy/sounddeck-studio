# Play sounds through your microphone in Discord

SoundDeck mixes your voice and clips into one input for Discord. Start with the [Windows](windows-soundboard.md), [macOS](mac-soundboard.md) or [Linux](linux-packaging.md#desktop-and-audio) setup guide if you haven’t connected your mic yet.

## Choose the input in Discord

1. In SoundDeck, open **Devices**. Choose your physical microphone and turn on both **Send microphone** and **Send soundboard**.
2. In the Discord desktop app, click the gear next to your name. Open **Voice & Video → Voice**.
3. Set **Input Device** using the table below. Set **Output Device** to your headphones.

| SoundDeck setup | Discord input device |
| --- | --- |
| Windows with Direct | The same microphone you selected in SoundDeck |
| Windows with VB-CABLE | **CABLE Output** |
| macOS | **BlackHole 2ch** |
| Linux with PipeWire-Pulse or PulseAudio | **SoundDeck Mic** |

## Test what others hear

1. In SoundDeck, drag an audio file onto a board if you haven’t added one yet. Under **Devices → Headphones**, temporarily turn off **Hear soundboard in headphones** so you only hear Discord’s playback.
2. In Discord, go to **Voice & Video → Voice → Mic Test** and click **Let’s Check**.
3. Say a few words, then play the clip. Listen for your voice and the clip, then click **Stop Testing**.
4. Turn **Hear soundboard in headphones** back on if you want to hear your clips during calls.

## If a clip is missing or cuts out

- **Your voice comes through, but clips cut out.** Try turning off **Noise Suppression** in Discord. [Krisp](https://support.discord.com/hc/en-us/articles/360040843952-Krisp-FAQ) can filter out sounds that don’t resemble speech.
- **The test works, but the call is silent.** If you use **Push to Talk**, hold the key for the whole clip. The soundboard hotkey only starts playback.
- **Only one clip is missing.** Click the gear on its pad and check **Play through**. Choose **Headphones + Direct mic** or **Headphones + virtual mic** to send it to both places.

[SoundDeck Studio](../README.md) · [Discord’s mic test guide](https://support.discord.com/hc/en-us/articles/360020641332-Mic-Testing)
