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
number='(0|[1-9][0-9]*)'
[[ $version =~ ^$number\.$number\.$number(-beta\.$number)?$ && $revision =~ ^[1-9][0-9]*$ ]] || {
  echo 'Expected x.y.z or x.y.z-beta.N and a positive integer PKGREL.' >&2
  exit 1
}
# Keep the Electron version and archive intact. Native comparators must put
# beta.9 before beta.10 and both before the final release.
native_version=${version/-beta./\~beta.}
arch_version=${version/-beta./beta}
archive=$name-$version-linux-x64.tar.gz
assets=$PWD/packaging/linux
root=$out/stage
app=$root/usr/lib/$name

prepare() {
  local hook
  hook=$(node -p "require('uiohook-napi/package.json').version")
  grep -Fq "/uiohook-napi-$hook.tgz" "$assets/$id.yml" || {
    echo "Update the Flatpak hook source and checksum for uiohook-napi $hook." >&2
    exit 1
  }
  pnpm run build
  pnpm exec electron-builder --config "$assets/electron-builder.cjs" --linux dir --x64 --publish never
  rm -rf "$root"
  mkdir -p "$root/usr/"{bin,lib}
  mv "$out/linux-unpacked" "$app"
  rm -f "$app/resources/app-update.yml"
  node scripts/verify-ytdlp-runtime.mjs "$app/$name" "$app/resources/native-tools/yt-dlp"
  sed -e "s/@VERSION@/$version/g" -e "s/@RELEASE@/$revision/g" "$assets/$name" >"$root/usr/bin/$name"
  chmod 755 "$root/usr/bin/$name"
  install -m644 "$assets/extract-update.py" "$app/"
  install -Dm644 "$assets/$id.desktop" "$root/usr/share/applications/$id.desktop"
  install -Dm644 docs/icon.png "$root/usr/share/icons/hicolor/128x128/apps/$id.png"
  install -Dm644 LICENSE "$root/usr/share/licenses/$name/LICENSE"
  install -m644 dist/licenses.md "$assets"/LICENSE-* "$root/usr/share/licenses/$name/"
  local notices=tmp/native-tools/linux-x64/THIRD_PARTY_LICENSES.txt expected tag
  tag=$(node -p "require('./config/native-tools.json').targets['linux-x64']['yt-dlp'].version")
  expected=$(node -p "require('./config/native-tools.json').targets['linux-x64']['yt-dlp'].noticesSha256")
  if [[ ! -f $notices ]] || ! echo "$expected  $notices" | sha256sum --check --status; then
    [[ ${SOUNDDECK_NATIVE_TOOLS_OFFLINE:-0} != 1 ]] || { echo "Missing verified $notices" >&2; exit 1; }
    curl --fail --location --retry 2 --silent --show-error -o "$notices" \
      "https://raw.githubusercontent.com/yt-dlp/yt-dlp/$tag/THIRD_PARTY_LICENSES.txt"
    echo "$expected  $notices" | sha256sum --check
  fi
  install -m644 "$notices" "$root/usr/share/licenses/$name/"
  ELECTRON_RUN_AS_NODE=1 "$root/usr/bin/$name" scripts/verify-linux-package.cjs "$version"
  chmod 644 "$app"/*.so*
  chmod -R go-w "$root"
  tar --sort=name --owner=0 --group=0 --mtime="@${SOURCE_DATE_EPOCH:-0}" -C "$root" -cf - usr | gzip -1n >"$out/$archive"
  local digest build_date
  digest=$(sha256sum "$out/$archive" | cut -d' ' -f1)
  build_date=$(date -u -d "@$build_time" "+%a %b %d %Y")
  for template in control "$name.spec" PKGBUILD "$id.yml"; do
    sed -e "s/@DATE@/$build_date/g" -e "s/@VERSION@/$version/g" \
      -e "s/@NATIVE_VERSION@/$native_version/g" -e "s/@ARCH_VERSION@/$arch_version/g" \
      -e "s/@RELEASE@/$revision/g" -e "s/@SHA256@/$digest/g" \
      "$assets/$template" >"$out/$template"
  done
}

deb() (
  cd "$out"
  mkdir -p stage/DEBIAN "stage/usr/share/doc/$name"
  cp control stage/DEBIAN/
  cp "$assets/copyright" "stage/usr/share/doc/$name/"
  gzip -9n >"stage/usr/share/doc/$name/changelog.Debian.gz" <<EOF
$name ($native_version-$revision) unstable; urgency=medium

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
  cp "rpmbuild/RPMS/x86_64/$name-$native_version-$revision.x86_64.rpm" "$name-$version-$revision.x86_64.rpm"
)

arch() (
  cd "$out"
  makepkg --force
  makepkg --printsrcinfo > .SRCINFO
)

bundle() (
  cd "$out"
  branch=stable
  if [[ $version == *-beta.* ]]; then branch=beta; fi
  flatpak-builder --force-clean --repo=repo --default-branch="$branch" flatpak-build "$id.yml"
  flatpak build-bundle --runtime-repo=https://flathub.org/repo/flathub.flatpakrepo repo "$id-$version-$revision.flatpak" "$id" "$branch"
)

if (( $# == 0 )); then set -- prepare; fi
for target in "$@"; do
  if [[ $target != prepare && ! -f "$out/$archive" ]]; then
    echo "Run pnpm dist:linux prepare for $version first." >&2
    exit 1
  fi
  if [[ $target != prepare ]] && ! grep -Fxq "Version: $native_version-$revision" "$out/control"; then
    echo "PKGREL changed. Run pnpm dist:linux prepare again." >&2
    exit 1
  fi
  case "$target" in
    prepare|deb|rpm|arch|bundle) "$target" ;;
    *) echo 'Usage: pnpm dist:linux [prepare] [deb] [rpm] [arch] [bundle]' >&2; exit 1 ;;
  esac
done
