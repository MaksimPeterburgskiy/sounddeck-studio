#!/usr/bin/env bash
set -euo pipefail
umask 022
export LC_ALL=C
build_time=${SOURCE_DATE_EPOCH:-$(date +%s)}
cd "$(dirname "$0")/.."
[[ $(uname -sm) == 'Linux x86_64' ]] || { echo 'Requires x86-64 Linux' >&2; exit 1; }
name=sounddeck-studio
id=com.sounddeck.studio
out=$PWD/release/linux
version=$(node -p "require('./package.json').version")
revision=${PKGREL:-1}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $revision =~ ^[1-9][0-9]*$ ]] || exit 1
archive=$name-$version-linux-x64.tar.gz
assets=$PWD/packaging/linux
root=$out/stage
app=$root/usr/lib/$name

prepare() {
  pnpm run build
  pnpm exec electron-builder --config "$assets/electron-builder.cjs" --linux dir --x64 --publish never
  rm -rf "$root"
  mkdir -p "$root/usr/"{bin,lib}
  mv "$out/linux-unpacked" "$app"
  rm -f "$app/resources/app-update.yml"
  ELECTRON_RUN_AS_NODE=1 "$app/$name" scripts/verify-linux-package.cjs
  node scripts/verify-ytdlp-runtime.mjs "$app/$name" "$app/resources/native-tools/yt-dlp"
  ln -s "../lib/$name/$name" "$root/usr/bin/$name"
  install -Dm644 "$assets/$id.desktop" "$root/usr/share/applications/$id.desktop"
  install -Dm644 docs/icon.png "$root/usr/share/icons/hicolor/128x128/apps/$id.png"
  install -Dm644 LICENSE "$root/usr/share/licenses/$name/LICENSE"
  install -m644 dist/licenses.md "$assets"/LICENSE-* "$root/usr/share/licenses/$name/"
  chmod 644 "$app"/*.so*
  chmod -R go-w "$root"
  tar --sort=name --owner=0 --group=0 --mtime="@${SOURCE_DATE_EPOCH:-0}" -C "$root" -cf - usr | gzip -1n >"$out/$archive"
  local digest build_date
  digest=$(sha256sum "$out/$archive" | cut -d' ' -f1)
  build_date=$(date -u -d "@$build_time" "+%a %b %d %Y")
  for template in control "$name.spec" PKGBUILD "$id.yml"; do
    sed -e "s/@DATE@/$build_date/g" -e "s/@VERSION@/$version/g" -e "s/@RELEASE@/$revision/g" -e "s/@SHA256@/$digest/g" \
      "$assets/$template" >"$out/$template"
  done
}

deb() (
  cd "$out"
  mkdir -p stage/DEBIAN "stage/usr/share/doc/$name"
  cp control stage/DEBIAN/
  cp "$assets/copyright" "stage/usr/share/doc/$name/"
  gzip -9n >"stage/usr/share/doc/$name/changelog.Debian.gz" <<EOF
$name ($version-$revision) unstable; urgency=medium

  * Package SoundDeck Studio for Linux.

 -- $(sed -n 's/^Maintainer: //p' control)  $(date -Ru -d "@$build_time")
EOF
  # Ubuntu restricts unprivileged user namespaces. Ship Chromium's fallback.
  trap 'chmod 755 "$app/chrome-sandbox"' EXIT
  chmod 4755 "$app/chrome-sandbox"
  dpkg-deb --root-owner-group -Zzstd -z5 --build stage "${name}_$version-${revision}_amd64.deb"
)

rpm() (
  cd "$out"
  rpmbuild -bb --define "_topdir $out/rpmbuild" --define "_sourcedir $out" "$name.spec"
  cp "rpmbuild/RPMS/x86_64/$name-$version-$revision.x86_64.rpm" .
)

arch() (
  cd "$out"
  makepkg --force
  makepkg --printsrcinfo > .SRCINFO
)

bundle() (
  cd "$out"
  flatpak-builder --force-clean --repo=repo --default-branch=stable flatpak-build "$id.yml"
  flatpak build-bundle --runtime-repo=https://flathub.org/repo/flathub.flatpakrepo repo "$id-$version.flatpak" "$id" stable
)

if (( $# == 0 )); then set -- prepare; fi
for target in "$@"; do
  if [[ $target != prepare && ! -f "$out/$archive" ]]; then
    echo "Run pnpm dist:linux prepare for $version first." >&2
    exit 1
  fi
  if [[ $target != prepare ]] && ! grep -Fxq "Version: $version-$revision" "$out/control"; then
    echo "PKGREL changed. Run pnpm dist:linux prepare again." >&2
    exit 1
  fi
  case "$target" in
    prepare|deb|rpm|arch|bundle) "$target" ;;
    *) echo 'Usage: pnpm dist:linux [prepare] [deb] [rpm] [arch] [bundle]' >&2; exit 1 ;;
  esac
done
