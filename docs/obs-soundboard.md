# Record your voice and soundboard in OBS Studio

Use one **Mic/Aux** input to record your voice and clips together across all scenes. If you haven’t set up SoundDeck yet, follow the [Windows](windows-soundboard.md), [macOS](mac-soundboard.md) or [Linux](linux-packaging.md#desktop-and-audio) guide first.

## Connect SoundDeck to OBS

1. In SoundDeck, open **Devices**. Choose your physical microphone and turn on both **Send microphone** and **Send soundboard**.
2. In OBS, open **Settings → Audio → Global Audio Devices**.
3. Set **Mic/Auxiliary Audio** to the input below, then click **OK**.

| SoundDeck setup | OBS input |
| --- | --- |
| Windows with Direct | The same microphone you selected in SoundDeck |
| Windows with VB-CABLE | **CABLE Output** |
| macOS | **BlackHole 2ch** |
| Linux with PipeWire-Pulse or PulseAudio | **SoundDeck Mic** |

**Only want sound in one scene?** Leave that input disabled in **Global Audio Devices**. In the scene, choose **Sources → + → Audio Input Capture** and select the same device. [Capturing it both ways can cause an echo](https://obsproject.com/kb/audio-sources/).

## Make a test recording

1. In SoundDeck, drag an audio file onto a board.
2. In OBS, click **Start Recording**. Speak, pause, then play the clip. The **Audio Mixer** meter for your input should move each time.
3. Click **Stop Recording** and play back the file. If the clip drowns out your voice, lower **Soundboard volume in apps** in SoundDeck’s **Devices** panel. The OBS fader changes both together.

## If you hear a clip twice

Play the clip while watching **Mic/Aux** and **Desktop Audio**. If both meters move, OBS may be recording the copy you hear in your headphones too.

In SoundDeck, turn off **Devices → Headphones → Hear soundboard in headphones** and record again. Leave **Send soundboard** on so the clip still reaches OBS through the mic input.

[SoundDeck Studio](../README.md) · [Discord setup](discord-soundboard.md)
