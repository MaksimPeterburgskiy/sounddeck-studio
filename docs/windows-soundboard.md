# Install SoundDeck Studio on Windows

On 64-bit Windows 10 or 11, **Direct** lets you play sounds through your usual microphone without a virtual audio cable.

## Install the app

1. Open the [latest release](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/latest) and download the **Windows installer**. Its filename contains **Setup** and ends in `.exe`.
2. Run the installer. If it asks you to restart Windows, do that before you set up your mic.

The portable `.exe` skips audio setup and automatic updates. If you’re updating an installation that uses VB-CABLE, SoundDeck keeps that choice.

## Set up Direct

1. Open **Devices → Direct microphone**. Under **Microphone input**, choose the microphone you use for calls.
2. Approve the Windows administrator prompt. Audio may cut out briefly while SoundDeck checks your mic, so do this before joining a call.
3. Turn on **Send microphone to apps** and **Send soundboard to apps**.
4. In your call app or game, select the same microphone by name. Keep SoundDeck running.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://github.com/user-attachments/assets/bb64d002-caee-4b40-8a55-6fbf3c4421ec" />
  <img src="https://github.com/user-attachments/assets/9126a12b-4d11-419b-a349-59a6d521620d" alt="Windows Direct microphone settings with both Send microphone to apps and Send soundboard to apps on" width="640" />
</picture>

If you see **Waiting for an app to use the mic**, SoundDeck is ready for a call. Drag an audio file onto a board, then [test your mic in Discord](discord-soundboard.md) or [record in OBS](obs-soundboard.md). Speak, then play the clip. You should hear both in the playback.

To send clips without your voice, turn off **Send microphone to apps** in SoundDeck. Keep the mic unmuted in Windows so the clips can still get through.

> [!IMPORTANT]
> Quitting SoundDeck or switching microphones restores the original input, even if you muted yourself in SoundDeck. Use your mic’s hardware mute for privacy.

## Use VB-CABLE instead

If you hear your voice but no clips, check that Windows audio enhancements are on for your mic. Apps that take exclusive control of the mic can bypass Direct. If that happens, try VB-CABLE.

1. Open **Settings → Microphone mode**. Under **VB-CABLE**, click **Install and switch** or **Switch to VB-CABLE** if it’s already installed.
2. Restart Windows if prompted. Open **Devices** and click **Refresh devices**.
3. Under **Microphone input**, select your physical mic. Turn on **Send microphone to virtual mic** and **Send soundboard to virtual mic**.
4. Select **CABLE Output** as the microphone in your call app. Keep your headphones as the output.

To go back, choose **Settings → Microphone mode → Switch to Direct**. Select your mic again in **Devices** and in your call app. VB-CABLE stays installed.

[SoundDeck Studio](../README.md) · [Discord setup](discord-soundboard.md) · [OBS Studio setup](obs-soundboard.md)
