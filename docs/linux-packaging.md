# Linux packages (x86-64)

Use a stable app version, Node 24+, the pnpm version in package.json, Bash, GNU tar, curl, gzip and the [Electron runtime dependencies](../packaging/linux/control). The first build needs network access. From the repo root run

```sh
pnpm install --frozen-lockfile
pnpm dist:linux prepare
```

This builds the renderer, fetches the pinned audio assets, stages Electron, checks the packaged files and tests yt-dlp with Electron's Node runtime. It writes a common archive and rendered recipes to `release/linux/`. Use the generated recipes with their matching tarball. The ones in `packaging/linux/` contain placeholders.

## Choose a format

Run one of these commands after preparation on a matching build host. You can also combine steps, e.g. `pnpm dist:linux prepare deb`. For a packaging-only update set `export PKGREL=2` (or the next revision) before both commands. Set `SOURCE_DATE_EPOCH` for fixed archive and changelog timestamps.

| Command | Build requirements | Install from the output directory |
| --- | --- | --- |
| `pnpm dist:linux deb` | dpkg-deb with zstd support | `sudo apt install ./sounddeck-studio_*.deb` |
| `pnpm dist:linux rpm` | Fedora with rpm-build | `sudo dnf install ./sounddeck-studio-*.rpm` |
| `pnpm dist:linux arch` | Arch with base-devel and the PKGBUILD dependencies, as a regular user | `sudo pacman -U ./sounddeck-studio-bin-*.pkg.tar.zst` |
| `pnpm dist:linux bundle` | Flatpak and flatpak-builder | `flatpak install --user --or-update --bundle ./com.sounddeck.studio-*.flatpak` |

Keep only one version per glob. On separate Fedora or Arch builders, copy the archive and recipe to an empty directory and run the matching command there.

```sh
# Fedora
rpmbuild -bb --define "_sourcedir $PWD" --define "_topdir $PWD/rpmbuild" sounddeck-studio.spec
# Arch
makepkg --syncdeps
makepkg --printsrcinfo > .SRCINFO
```

The local PKGBUILD checks the archive's SHA-256. Before any AUR submission, add the maintainer, point the source at that exact archive on a versioned HTTPS release and regenerate .SRCINFO.

For Flatpak builders with Flathub configured, install `org.gnome.Platform//51`, `org.gnome.Sdk//51` and `org.electronjs.Electron2.BaseApp//26.08`. The manifest uses the SDK to build the X11 hook with Xinerama because the XRandR prebuild can hang under Zypak. Keep its source and Node headers in sync with uiohook-napi and Electron's Node version.

On SteamOS or Bazzite, install the bundle in Desktop Mode as your regular user. It needs the GNOME 51 runtime. Launch **SoundDeck Studio** from the applications menu or run `flatpak run com.sounddeck.studio`. Files selected through the portal and the app's own storage are accessible. Audio uses the PulseAudio socket, including on PipeWire-Pulse systems. The runtime provides FFmpeg and pactl. Native packages use distro dependencies and launch with `sounddeck-studio`. All formats include yt-dlp, leave updates to the package manager and omit Corsair and Stream Deck binaries. Local installs need a newer package or bundle to update.

The X11 hook only sees X11 apps under Xwayland. On desktops without a tray, relaunch SoundDeck to restore its window after closing it.

## Verify an installation

Use a disposable desktop session with its own profile, display, D-Bus and audio server. Run the matching check from the repo root as a normal user.

```sh
ELECTRON_RUN_AS_NODE=1 sounddeck-studio - < scripts/verify-linux-package.cjs
flatpak run --env=ELECTRON_RUN_AS_NODE=1 --command=/app/lib/sounddeck-studio/sounddeck-studio com.sounddeck.studio - < scripts/verify-linux-package.cjs
```

1. Check dependencies and metadata with the distro tools. Launch from the installed desktop entry without a development server. Keep Chromium's sandbox enabled. RPM and Arch use unprivileged user namespaces. The DEB also ships Chromium's setuid fallback for restricted Ubuntu systems.
2. If the private test server has no SoundDeck devices, create the fixtures below. Enable both sends in **Devices**. Select each noise model and wait for **Active**, then disable suppression.
3. Feed different tones to the input and a WAV pad. Check that the virtual mic receives both, headphones play the pad alone and the recorder captures the mic alone. Try cropping and importing from a local HTTP server.
4. Restart and upgrade. Verify both settings and the library. Remove the package, check the launcher disappears and reinstall without deleting the profile. Verify the library again.

```sh
# Only in the disposable audio session
pactl load-module module-null-sink sink_name=sounddeck_sink "sink_properties='device.description=\"SoundDeck Sink\"'"
pactl load-module module-remap-source master=sounddeck_sink.monitor source_name=sounddeck_mic "source_properties='device.description=\"SoundDeck Mic\"'"
```
