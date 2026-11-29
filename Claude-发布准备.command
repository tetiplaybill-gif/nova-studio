#!/bin/bash
# Claude: format + push branch (starts the Windows CI build), make the Mac DMG, record the website's local frontend build manifest.
HERE="$(cd "$(dirname "$0")" && pwd)"; cd "$HERE" || exit 1
OUT="$HERE/_claude/RELEASE.txt"; : >"$OUT"; say(){ echo "$*" | tee -a "$OUT"; }
export CARGO_HOME="$HERE/../toolchain/cargo" RUSTUP_HOME="$HERE/../toolchain/rustup" CARGO_NET_OFFLINE=true PATH="$HERE/../toolchain/cargo/bin:$PATH"
say "== fmt"; cargo fmt --all >>"$OUT" 2>&1; cargo fmt --manifest-path crates/cg-gui/Cargo.toml >>"$OUT" 2>&1
cargo fmt --all --check >/dev/null 2>&1 && cargo fmt --manifest-path crates/cg-gui/Cargo.toml --check >/dev/null 2>&1 && say "fmt clean" || say "fmt NOT clean"
say "== quick re-check after fmt"; cargo check --offline --manifest-path crates/cg-gui/Cargo.toml --features gpui_platform/runtime_shaders --lib 2>&1 | tail -1 | tee -a "$OUT"
git add -A && git -c user.name="NOVA Guard" -c user.email="dev@cdkai.cc" commit -q -m "rustfmt

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01NpKr1Yb8oHoM4nHGs63gyc" >>"$OUT" 2>&1
say "HEAD $(git rev-parse HEAD)"
say "== push"; GIT_TERMINAL_PROMPT=0 git push nova HEAD:codex/nova-guard-v5 >>"$OUT" 2>&1 && say "push ok" || say "push FAILED"
say "== dmg"
APP="$(ls -dt "$HERE"/_claude/build-*/"NOVA Guard.app" | head -1)"; say "app $APP"
REL="$HERE/../../outputs/NOVA-Guard-v5.0.0-release"; mkdir -p "$REL"; ST="$(mktemp -d /private/tmp/nova-dmg.XXXXXX)"
ditto "$APP" "$ST/NOVA Guard.app" && ln -s /Applications "$ST/Applications"
rm -f "$REL/nova-v5.0.0-macos-arm64.dmg"
hdiutil create -volname "NOVA Guard" -srcfolder "$ST" -fs HFS+ -format UDZO -ov "$REL/nova-v5.0.0-macos-arm64.dmg" >>"$OUT" 2>&1 && say "dmg ok"
codesign --verify --deep --strict "$APP" >>"$OUT" 2>&1 && say "codesign ok"
shasum -a 256 "$REL/nova-v5.0.0-macos-arm64.dmg" | tee -a "$OUT"; stat -f "%z bytes" "$REL/nova-v5.0.0-macos-arm64.dmg" | tee -a "$OUT"
say "== website local manifest"
SITE="/Users/wang/Desktop/untitled folder 2"; NODE="$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node"; [ -x "$NODE" ] || NODE="$(command -v node)"
(cd "$SITE" && "$NODE" node_modules/vite/bin/vite.js build --outDir /private/tmp/nova-site-check --emptyOutDir >/dev/null 2>&1) && cp /private/tmp/nova-site-check/manifest.json "$SITE/Claude outputs/local-manifest.json" 2>/dev/null || cp /private/tmp/nova-site-check/.vite/manifest.json "$SITE/Claude outputs/local-manifest.json"
say "manifest copied"; say "DONE $(date '+%T')"
echo "Done — you can close this window."
