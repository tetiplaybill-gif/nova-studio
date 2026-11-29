#!/bin/bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
name="NOVA Guard 预览"
identifier="cc.cdkai.nova.guard.preview"
default_out="$root/target/preview"
if [[ "${1:-}" == "--native" ]]; then
  shift
  name="NOVA Guard"
  identifier="cc.cdkai.nova.guard"
  default_out="$root/target/macos"
fi
features="gpui_platform/runtime_shaders"
if [[ "${1:-}" == "--local-usage" ]]; then
  shift
  features+=",local-codex-usage"
fi
output="${1:-$default_out}"
target="${CARGO_TARGET_DIR:-$root/crates/cg-gui/target}"
version="$(sed -n 's/^version = "\(.*\)"$/\1/p' crates/cg-gui/Cargo.toml | head -1)"
app="$output/$name.app"
if [[ -e "$app" ]]; then
  echo "目标已经有同名应用包，请指定一个新的输出目录。" >&2
  exit 1
fi
cargo build --release --locked --manifest-path crates/cg-gui/Cargo.toml \
  --features "$features" --target-dir "$target"
cargo build --release --locked --manifest-path "$root/Cargo.toml" -p cg-daemon --bin nova-guard-macos --target-dir "$root/target"
mkdir -p "$output"
stage="$(mktemp -d "$output/.mac-preview.XXXXXXXX")"
bundle="$stage/$name.app"
contents="$bundle/Contents"
mkdir -p "$contents/Helpers" "$contents/MacOS" "$contents/Resources/licenses" "$stage/NOVA.iconset"
mkdir -p "$contents/Resources/terminal"
for client in codex claude-code; do
  install -m 755 scripts/macos-guarded-terminal.command "$contents/Resources/terminal/$client.command"
done
install -m 755 "$target/release/nova-guard-gui" "$contents/MacOS/nova-guard-gui"
install -m 755 "$root/target/release/nova-guard-macos" "$contents/Helpers/nova-guard-macos"
codesign --force --sign - "$contents/Helpers/nova-guard-macos"
cp LICENSE LICENSES/Apache-2.0.txt NOTICE "$contents/Resources/licenses/"
for size in 16 32 128 256 512; do
  for scale in 1 2; do
    suffix=""
    if [[ $scale == 2 ]]; then suffix="@2x"; fi
    pixels=$((size * scale))
    sips -s format png -z "$pixels" "$pixels" assets/nova.svg \
      --out "$stage/NOVA.iconset/icon_${size}x${size}${suffix}.png" >/dev/null
  done
done
iconutil -c icns "$stage/NOVA.iconset" -o "$contents/Resources/NOVA.icns"
cat >"$contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>$identifier</string>
<key>CFBundleName</key><string>$name</string>
<key>CFBundleDisplayName</key><string>$name</string>
<key>CFBundleExecutable</key><string>nova-guard-gui</string>
<key>CFBundleIconFile</key><string>NOVA.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>$version</string>
<key>CFBundleShortVersionString</key><string>$version</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSAppSleepDisabled</key><true/>
<key>LSApplicationCategoryType</key><string>public.app-category.utilities</string>
</dict></plist>
PLIST
plutil -lint "$contents/Info.plist" >/dev/null
codesign --force --sign - "$bundle"
codesign --verify --strict --deep "$bundle"
mv "$bundle" "$app"
for icon in "$stage"/NOVA.iconset/icon_*.png; do unlink "$icon"; done
rmdir "$stage/NOVA.iconset" "$stage"
printf '%s\n' "$app"
