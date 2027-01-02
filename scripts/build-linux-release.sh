#!/usr/bin/env bash
# Run in a clean, disposable Ubuntu checkout and Flatpak user installation.
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p "require('./package.json').version")
[[ $version == "${1:?Expected release version}" ]] || { echo "Unexpected package.json version $version" >&2; exit 1; }
export PKGREL=1
out=$PWD/release/linux
mkdir -p release
[[ ! -L release ]]
mkdir "$out" # Reject stale packages, build state and symlinks.
pnpm dist:linux prepare deb

deb=sounddeck-studio_${version}-1_amd64.deb
rpm=sounddeck-studio-$version-1.x86_64.rpm
arch=sounddeck-studio-bin-${version/-beta./beta}-1-x86_64.pkg.tar.zst
bundle=com.sounddeck.studio-$version-1.flatpak
native=${version/-beta./\~beta.}
verify=$PWD/scripts/verify-linux-package.cjs
cd "$out"
[[ $(dpkg-deb -W "$deb") == $'sounddeck-studio\t'"$native-1" ]]
[[ $(dpkg-deb -f "$deb" Architecture) == amd64 ]]
apt-get install --simulate "./$deb"
dpkg-deb -x "$deb" extracted
ELECTRON_RUN_AS_NODE=1 extracted/usr/bin/sounddeck-studio "$verify" "$version"

# Use official Fedora 45 and Arch base images. Only the output directory is
# writable. Install with dependency checks enabled before exporting a package.
mkdir packages
mounts=(-v "$out:/src:ro" -v "$verify:/verify.cjs:ro" -v "$out/packages:/packages" -e "version=$version")
docker run --rm "${mounts[@]}" -e "native=$native" -e "rpm=$rpm" \
  fedora@sha256:a7d72ba2745b100a3351087472e5ee7b2450af7cf331e7673007e3817612839c bash -euc '
    dnf install -y --setopt=install_weak_deps=False rpm-build
    rpmbuild -bb --define "_sourcedir /src" --define "_topdir /tmp/rpmbuild" /src/sounddeck-studio.spec
    file=/tmp/rpmbuild/RPMS/x86_64/sounddeck-studio-$native-1.x86_64.rpm
    dnf install -y --setopt=install_weak_deps=False "$file"
    [[ $(rpm -q sounddeck-studio) == "sounddeck-studio-$native-1.x86_64" ]]
    ELECTRON_RUN_AS_NODE=1 sounddeck-studio /verify.cjs "$version"
    cp "$file" "/packages/$rpm"
  '
docker run --rm "${mounts[@]}" -e "arch=$arch" \
  archlinux@sha256:2ae190ae22928877ca9c8c3b6f4843db3462597fea2c376958402e05715f731c bash -euc '
    # The pinned image can predate the keys signing current Arch packages.
    pacman -Sy --noconfirm --needed archlinux-keyring
    pacman -Su --noconfirm --needed base-devel
    useradd -m maker
    cd /home/maker
    cp /src/PKGBUILD "/src/sounddeck-studio-$version-linux-x64.tar.gz" .
    runuser -u maker -- makepkg --nodeps
    pacman -U --noconfirm "./$arch"
    [[ $(pacman -Q sounddeck-studio-bin) == "sounddeck-studio-bin ${version/-beta./beta}-1" ]]
    ELECTRON_RUN_AS_NODE=1 sounddeck-studio /verify.cjs "$version"
    cp "$arch" /packages/
  '

# Flatpak's Unix socket paths can overflow sun_path under long checkouts or TMPDIR.
runtime=$(mktemp -d /tmp/sd-run.XXXXXXXX)
trap 'rm -rf -- "$runtime"' EXIT
export XDG_RUNTIME_DIR=$runtime HOME=$out/home FLATPAK_USER_DIR=$out/flatpak
mkdir -m700 "$HOME"
flatpak remote-add --user flathub https://flathub.org/repo/flathub.flatpakrepo
flatpak install --user --noninteractive --no-related flathub \
  org.gnome.Platform//51 org.gnome.Sdk//51 org.electronjs.Electron2.BaseApp//26.08
bash ../../scripts/dist-linux.sh bundle
branch=stable
if [[ $version == *-beta.* ]]; then branch=beta; fi
ref=app/com.sounddeck.studio/x86_64/$branch
flatpak install --user --noninteractive --no-deps --bundle "./$bundle"
[[ $(flatpak info --user --show-ref "$ref") == "$ref" ]]
flatpak run --user --env=ELECTRON_RUN_AS_NODE=1 --command=/app/lib/sounddeck-studio/sounddeck-studio \
  "$ref" - "$version" < "$verify"

# The native updater consumes the same archive as the package builders.
# Release metadata is signed on a separate runner after the package checks.
archive=sounddeck-studio-$version-linux-x64.tar.gz
mkdir staging
for file in "$deb" "packages/$rpm" "packages/$arch" "$bundle" "$archive"; do
  [[ -f $file && -s $file && ! -L $file ]]
  mv "$file" staging/
done
mv -T staging assets
if [[ -n ${GITHUB_OUTPUT:-} ]]; then
  cd assets
  digests=$(sha256sum "$deb" "$rpm" "$arch" "$bundle" "$archive" |
    jq -Rn -c '[inputs | split("  ") | {key: .[1], value: ("sha256:" + .[0])}] | from_entries')
  echo "size=$(stat -c %s "$archive")" >> "$GITHUB_OUTPUT"
  echo "digests=$digests" >> "$GITHUB_OUTPUT"
fi
