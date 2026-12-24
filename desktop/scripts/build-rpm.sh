#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT_DIR="$(cd "$DESKTOP_DIR/.." && pwd)"

if [[ ! -f "$DESKTOP_DIR/out/main.cjs" || ! -f "$DESKTOP_DIR/renderer/index.html" ]]; then
  echo "Error: prebuilt desktop/out or desktop/renderer not found." >&2
  echo "Run 'pnpm --filter @bitchord/desktop build:app' in a Linux checkout (or build on Windows first)." >&2
  exit 1
fi

VERSION="$(node -p "require('$DESKTOP_DIR/package.json').version")"
if [[ -f "$DESKTOP_DIR/node_modules/electron/package.json" ]]; then
  ELECTRON_VER="$(node -p "require('$DESKTOP_DIR/node_modules/electron/package.json').version")"
else
  ELECTRON_VER="$(node -p "require('$DESKTOP_DIR/package.json').devDependencies.electron.replace(/^[^0-9]*/, '')")"
fi

ARCH="x86_64"
ELECTRON_ARCH="x64"
ZIP_NAME="electron-v${ELECTRON_VER}-linux-${ELECTRON_ARCH}.zip"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/bitchord-pc"
ZIP_PATH="$CACHE_DIR/$ZIP_NAME"
RELEASE_DIR="$DESKTOP_DIR/release"
OUT_RPM="$RELEASE_DIR/BitChord-${VERSION}-linux-${ELECTRON_ARCH}.rpm"

mkdir -p "$CACHE_DIR" "$RELEASE_DIR"

if [[ ! -f "$ZIP_PATH" ]] || ! unzip -tq "$ZIP_PATH" >/dev/null 2>&1; then
  echo "Downloading Electron v${ELECTRON_VER} (linux-${ELECTRON_ARCH})..."
  curl -fL --progress-bar \
    -o "${ZIP_PATH}.part" \
    "https://github.com/electron/electron/releases/download/v${ELECTRON_VER}/${ZIP_NAME}"
  unzip -tq "${ZIP_PATH}.part" >/dev/null
  mv -f "${ZIP_PATH}.part" "$ZIP_PATH"
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/bitchord-rpm.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

APP_ROOT="$WORK/payload/opt/BitChord"
RPM_TOP="$WORK/rpmbuild"
mkdir -p "$APP_ROOT" "$RPM_TOP"/{BUILD,BUILDROOT,RPMS,SOURCES,SPECS,SRPMS} \
  "$WORK/payload/usr/bin" \
  "$WORK/payload/usr/share/applications" \
  "$WORK/payload/usr/share/pixmaps" \
  "$WORK/payload/usr/share/icons/hicolor/512x512@2/apps"

echo "Extracting Electron runtime..."
unzip -q "$ZIP_PATH" -d "$APP_ROOT"
mv "$APP_ROOT/electron" "$APP_ROOT/bitchord"
chmod 0755 "$APP_ROOT/bitchord"

mkdir -p "$APP_ROOT/resources/app/out" "$APP_ROOT/resources/app/renderer" "$APP_ROOT/resources/app/build"
rm -rf "$APP_ROOT/resources/default_app.asar"

echo "Copying built app bundle..."
cp -a "$DESKTOP_DIR/out/." "$APP_ROOT/resources/app/out/"
rm -f "$APP_ROOT/resources/app/out/wasapi_exclusive.node" "$APP_ROOT/resources/app/out/"*.map
cp -a "$DESKTOP_DIR/renderer/." "$APP_ROOT/resources/app/renderer/"
cp -a "$DESKTOP_DIR/build/icon.png" "$DESKTOP_DIR/build/tray"*.png "$APP_ROOT/resources/app/build/"

node -e "
  const fs = require('fs');
  const pkg = JSON.parse(fs.readFileSync('$DESKTOP_DIR/package.json', 'utf8'));
  fs.writeFileSync('$APP_ROOT/resources/app/package.json', JSON.stringify({
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    author: pkg.author,
    homepage: pkg.homepage,
    main: pkg.main
  }, null, 2) + '\n');
"

ln -s /opt/BitChord/bitchord "$WORK/payload/usr/bin/bitchord"
cp -a "$DESKTOP_DIR/build/icon.png" "$WORK/payload/usr/share/pixmaps/bitchord.png"
cp -a "$DESKTOP_DIR/build/icon.png" "$WORK/payload/usr/share/icons/hicolor/512x512@2/apps/bitchord.png"

cat > "$WORK/payload/usr/share/applications/bitchord.desktop" <<'EOF'
[Desktop Entry]
Name=BitChord
Comment=Music player for YouTube Music
Exec=/opt/BitChord/bitchord %U
Terminal=false
Type=Application
Icon=bitchord
StartupWMClass=BitChord
Categories=AudioVideo;Audio;Player;
EOF

SPEC_FILE="$RPM_TOP/SPECS/bitchord.spec"
cat > "$SPEC_FILE" <<EOF
%global debug_package %{nil}
%define _build_id_links none
%define __os_install_post %{nil}
AutoReqProv: no

Name:           bitchord
Version:        ${VERSION}
Release:        1%{?dist}
Summary:        Music player for YouTube Music
License:        GPL-3.0-or-later
URL:            https://bitchord.in
BuildArch:      ${ARCH}
Requires:       gtk3 nss alsa-lib mesa-libgbm libXScrnSaver libXtst libnotify

%description
BitChord desktop client for Windows, macOS and Linux.

%install
rm -rf %{buildroot}
mkdir -p %{buildroot}
cp -a "$WORK/payload/." %{buildroot}/

%files
%defattr(-,root,root,-)
/opt/BitChord
%attr(4755,root,root) /opt/BitChord/chrome-sandbox
/usr/bin/bitchord
/usr/share/applications/bitchord.desktop
/usr/share/pixmaps/bitchord.png
/usr/share/icons/hicolor/512x512@2/apps/bitchord.png

%post
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi

%postun
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi
EOF

echo "Building RPM with rpmbuild..."
rpmbuild -bb --define "_topdir $RPM_TOP" "$SPEC_FILE"

BUILT_RPM="$(find "$RPM_TOP/RPMS" -name '*.rpm' -type f | head -n 1)"
if [[ -z "$BUILT_RPM" ]]; then
  echo "Error: rpmbuild produced no .rpm file." >&2
  exit 1
fi

cp -f "$BUILT_RPM" "$OUT_RPM"
echo "Built RPM: $OUT_RPM"
