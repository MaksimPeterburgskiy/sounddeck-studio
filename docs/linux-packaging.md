# Linux packages (x86-64)

## Install

Check the assets on the [latest stable release](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/latest) or a [beta prerelease](https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases?q=beta+prerelease%3Atrue+draft%3Afalse). Older releases may have no Linux files. If your format is missing, [build from source](#build-from-source).

Download **one installer**, `linux-SHA256SUMS` and `linux-SHA256SUMS.sig` from the same release into an empty directory. Skip the `.tar.gz` archive when installing manually. The signature covers the installer checksums. Package managers may still label individual files unsigned.

Save the [Linux signing public key](../electron/linux-update-public.pem) from a trusted checkout as `linux-update-public.pem`. Verify with OpenSSL 3.5 or newer. Run both commands from the download directory.

```sh
openssl pkeyutl -verify -pubin -inkey linux-update-public.pem -rawin -in linux-SHA256SUMS -sigfile linux-SHA256SUMS.sig
sha256sum --check --ignore-missing linux-SHA256SUMS
```

If your system OpenSSL predates 3.5, use Node.js 24.6 or newer with ML-DSA support for the first command, then run the same `sha256sum` check.

```sh
node --input-type=module <<'NODE'
import { verify } from "node:crypto";
import { readFileSync as read } from "node:fs";
if (!verify(null, read("linux-SHA256SUMS"), read("linux-update-public.pem"), read("linux-SHA256SUMS.sig"))) {
  throw new Error("Signature verification failed");
}
console.log("Signature verified");
NODE
```

Continue only if signature verification succeeds and your installer says `OK`. Older releases without a signature support only the checksum check. Choose a signed release for a new installation.

| System | Install or upgrade |
| --- | --- |
| Debian or Ubuntu | `sudo apt install ./sounddeck-studio_*.deb` |
| Fedora | `sudo dnf install ./sounddeck-studio-*.rpm` |
| Arch Linux | `sudo pacman -U ./sounddeck-studio-bin-*.pkg.tar.zst` |
| Flatpak, including immutable systems in Desktop Mode | `flatpak install --user --or-update --bundle ./com.sounddeck.studio-*.flatpak` |

Use the applications menu or run `sounddeck-studio`. For Flatpak, see the [branch launch commands](#updates-and-channels). Flatpak needs the GNOME 51 runtime. The bundle points to Flathub for runtime dependencies only. Select files through the desktop file picker so the sandbox can access them.

## Desktop and audio

- Use PipeWire with PulseAudio support or PulseAudio. In **Devices**, choose your physical microphone and headphones. SoundDeck sets up **SoundDeck Mic** automatically. Both sends start off. Enable **Send microphone** for voice and **Send soundboard** for clips. Choose **SoundDeck Mic** in Discord, OBS or your game. Keep the system output on your headphones or speakers. Making **SoundDeck Sink** the default could send other apps’ audio into the call.
- If the mic is missing, check microphone access and the audio service, then click **Repair**. Native packages depend on the system’s `pactl` and FFmpeg. Flatpak supplies them through its runtime. All formats include yt-dlp.
- Global hotkeys use the keyboard hook on X11. Wayland needs a desktop supporting the Global Shortcuts portal. Choose one key with optional modifiers and approve the shortcut. Your desktop can change or deny it. If the portal is unavailable, play pads in the app.
- Minimize to keep playing in the background. **Close quits**. Tray availability depends on the desktop. Native packages can start at sign-in on desktops that honor XDG autostart. Flatpak lacks sign-in registration.
- Corsair G-keys and the Stream Deck plugin are unavailable on Linux. SteamOS and Bazzite users can try Flatpak in Desktop Mode. Gaming Mode and physical handhelds are unverified.

### Sign-in after removal

Removing a DEB, RPM or Arch package leaves your profile and sign-in preference in place. Desktops that follow the [XDG autostart specification](https://specifications.freedesktop.org/autostart/latest/) skip SoundDeck while `/usr/bin/sounddeck-studio` is missing. Reinstalling restores the previous behavior, including minimized startup.

After upgrading from an older build, launch SoundDeck once in each account to update its old entry. If you already uninstalled, or your desktop ignores `TryExec`, you can remove just `${XDG_CONFIG_HOME:-$HOME/.config}/autostart/com.sounddeck.studio-autostart.desktop`. Turning off **Open at sign-in** before uninstalling also removes that file.

## Updates and channels

**DEB, RPM and Arch** builds check GitHub at startup and every four hours. You can also click **Check for updates** beside the version number. If your build has no check button, [install a recent package](#install) first. These packages do not add a system repository.

SoundDeck checks the ML-DSA-87 signature on the release metadata, then verifies the download's size and SHA-256 before unpacking it. Choose **Restart to update** to switch now or **Later** to use it the next time you launch SoundDeck. No administrator access is needed.

**Settings → Updates** lets you switch channels. Beta accepts newer betas and final releases. Switching from a beta to Stable can install an older version. If the latest stable has no signed Linux update, as with 0.1.29, SoundDeck saves your choice and waits for one. Back up your boards before downgrading.

The package manager owns the launcher and fallback app. Each user gets a private copy of updates in `$XDG_DATA_HOME/sounddeck-studio/updates` (normally `~/.local/share/sounddeck-studio/updates`). A new system package version or revision takes precedence. If an update fails during startup, launch SoundDeck again to return to the previous version. A manual check retries the failed update. To reset to the packaged app, quit completely and move the `updates` directory aside. This leaves your library and settings in place.

**Flatpak** bundles install separate `beta` and `stable` branches under the same app ID. They share app data. Updating the runtime with `flatpak update` won’t fetch new SoundDeck bundles.

1. Install the bundle for the branch you want.
2. **Quit SoundDeck completely.** If it’s running or minimized, launching either branch just brings the running version forward. Use `flatpak run com.sounddeck.studio//stable` or `flatpak run com.sounddeck.studio//beta` to open the version you chose.
3. To keep only stable, run `flatpak uninstall --user com.sounddeck.studio//beta`. To keep only beta, run `flatpak uninstall --user com.sounddeck.studio//stable`. Keep your data when uninstalling.

## Build from source

Use Node 24.6+, the pnpm version in package.json, Bash, GNU tar, curl, gzip and the [Electron runtime dependencies](../packaging/linux/control). The first build needs network access. From the repo root run

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm dist:linux prepare
```

This builds the renderer, verifies the pinned tools and models, stages Electron and tests yt-dlp with Electron’s Node runtime. Use the generated recipes in `release/linux/` with their matching archive. The files in `packaging/linux/` contain placeholders.

For a complete dry run, use a fresh checkout with no `release/linux/` directory. Install the [CI dependencies](../.github/workflows/ci.yml), Docker and jq. After the frozen install, run the following **instead of** `prepare`.

```sh
dbus-run-session -- bash scripts/build-linux-release.sh "$(node -p "require('./package.json').version")"
```

This uses Fedora and Arch containers, simulates the DEB install, checks its extracted files and tests Flatpak in a private installation. It checks each package with its own Electron runtime and stages four packages plus the native update archive in `release/linux/assets/`. It never uploads them.

To try a beta in a disposable checkout, run `npm version 1.2.3-beta.10 --no-git-tag-version` before building. Electron and the archive keep that version. DEB and RPM use `1.2.3~beta.10` internally and Arch uses `1.2.3beta10`. Each sorts after beta 9 and before 1.2.3. Flatpak uses the corresponding branch.

### Build one format

Run one of these commands after preparation on a matching build host. You can also combine steps, e.g. `pnpm dist:linux prepare deb`. For a packaging-only update set `export PKGREL=2` (or the next revision) before both commands. Set `SOURCE_DATE_EPOCH` for fixed archive and changelog timestamps.

| Command | Build requirements |
| --- | --- |
| `pnpm dist:linux deb` | dpkg-deb with zstd support |
| `pnpm dist:linux rpm` | Fedora with rpm-build |
| `pnpm dist:linux arch` | Arch with base-devel and the PKGBUILD dependencies, as a regular user |
| `pnpm dist:linux bundle` | Flatpak and flatpak-builder |

On separate Fedora or Arch builders, copy the archive and recipe to an empty directory and run the matching command there.

```sh
# Fedora
rpmbuild -bb --define "_sourcedir $PWD" --define "_topdir $PWD/rpmbuild" sounddeck-studio.spec
# Arch
makepkg --syncdeps
makepkg --printsrcinfo > .SRCINFO
```

The local PKGBUILD checks the archive's SHA-256. Before any AUR submission, add the maintainer, point the source at that exact archive on a versioned HTTPS release and regenerate .SRCINFO.

For Flatpak builders with Flathub configured, install `org.gnome.Platform//51`, `org.gnome.Sdk//51` and `org.electronjs.Electron2.BaseApp//26.08`. The manifest uses the SDK to build the X11 hook with Xinerama because the XRandR prebuild can hang under Zypak. Keep its source and Node headers in sync with uiohook-napi and Electron's Node version.

## Verify an installation

Use a disposable desktop session with its own profile, display, D-Bus and audio server. Run the matching check from the repo root as a normal user.

```sh
ELECTRON_RUN_AS_NODE=1 sounddeck-studio - < scripts/verify-linux-package.cjs
flatpak run --env=ELECTRON_RUN_AS_NODE=1 --command=/app/lib/sounddeck-studio/sounddeck-studio com.sounddeck.studio - < scripts/verify-linux-package.cjs
```

1. Check dependencies and metadata with the distro tools. Launch from the installed desktop entry without a development server. Keep Chromium's sandbox enabled. RPM and Arch use unprivileged user namespaces. The DEB also ships Chromium's setuid fallback for restricted Ubuntu systems.
2. Confirm that SoundDeck creates its virtual devices. Enable both sends in **Devices**. Select each noise model and wait for **Active**, then disable suppression.
3. Feed different tones to the input and a WAV pad. Check that the virtual mic receives both, headphones play the pad alone and the recorder captures the mic alone. Try cropping and importing from a local HTTP server.
4. Restart and upgrade. Verify both settings and the library. Remove the package, check the launcher disappears and reinstall without deleting the profile. Verify the library again.
