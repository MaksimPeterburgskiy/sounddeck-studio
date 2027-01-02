Name: sounddeck-studio
Version: @NATIVE_VERSION@
Release: @RELEASE@
Summary: Desktop soundboard with microphone mixing
License: GPL-3.0-only
URL: https://github.com/MaksimPeterburgskiy/sounddeck-studio
Source0: %{name}-@VERSION@-linux-x64.tar.gz
ExclusiveArch: x86_64
Requires: python3 pulseaudio-utils /usr/bin/ffmpeg xdg-utils ca-certificates
Requires: libpulse.so.0()(64bit) libatomic.so.1()(64bit)

# Keep Electron's private shared libraries local to the application.
%global __provides_exclude_from ^%{_prefix}/lib/sounddeck-studio/.*
%global __requires_exclude ^libffmpeg[.]so.*$
%global debug_package %{nil}
%global _binary_payload w5.zstdio
%global __brp_strip %{nil}
# Stripping ELF comments rewrites the checksum-pinned yt-dlp executable.
%global __brp_strip_comment_note %{nil}

%description
Play clips with hotkeys, record audio and route sounds to a virtual microphone.

%prep
%setup -q -c

%install
cp -a usr %{buildroot}/
rm %{buildroot}/usr/lib/sounddeck-studio/chrome-sandbox

%files
/usr/lib/sounddeck-studio
%{_bindir}/sounddeck-studio
%{_datadir}/applications/com.sounddeck.studio.desktop
%{_datadir}/icons/hicolor/128x128/apps/com.sounddeck.studio.png
%license %{_datadir}/licenses/sounddeck-studio

%changelog
* @DATE@ Maksim Peterburgskiy <MaksimPeterburgskiy@users.noreply.github.com> - @NATIVE_VERSION@-@RELEASE@
- Package SoundDeck Studio for Linux.
