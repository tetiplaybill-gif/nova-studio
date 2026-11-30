#!/bin/bash
# Claude: NOVA Guard v5.0.1 (+ Claude Desktop usage source) — format, build, test, Windows compile check; then commit, push (starts Windows CI) and make the Mac DMG.
# Builds a NEW app copy under _claude/. Does not touch the installed app, its settings or the network guard.
HERE="$(cd "$(dirname "$0")" && pwd)"; cd "$HERE" || exit 1
mkdir -p _claude; LOG="$HERE/_claude/v501b.log"; ST="$HERE/_claude/V501B-STATUS.txt"; : >"$LOG"; echo "RUNNING $(date '+%F %T')" >"$ST"
export CARGO_HOME="$HERE/../toolchain/cargo" RUSTUP_HOME="$HERE/../toolchain/rustup" CARGO_NET_OFFLINE=true PATH="$HERE/../toolchain/cargo/bin:$PATH" NOVA_SYSTEM_COMPONENT=off
step(){ echo "== $(date '+%T') $1" | tee -a "$LOG" >>"$ST"; }
fail(){ echo "FAIL $1 $(date '+%F %T')" >>"$ST"; echo; echo "失败：$1（日志 _claude/v501b.log，告诉 Claude 即可）"; tail -30 "$LOG"; echo "Done — you can close this window."; exit 1; }
echo "$(cargo --version) / $(rustc --version)" >>"$LOG"

step "1 format"
cargo fmt --all >>"$LOG" 2>&1 && cargo fmt --manifest-path crates/cg-gui/Cargo.toml >>"$LOG" 2>&1 || fail "fmt"
cargo fmt --all --check >>"$LOG" 2>&1 && cargo fmt --manifest-path crates/cg-gui/Cargo.toml --check >>"$LOG" 2>&1 || fail "fmt check"

step "2 lockfiles (offline, workspace versions only)"
cargo update --offline --workspace >>"$LOG" 2>&1 || fail "lockfile"
(cd crates/cg-gui && cargo update --offline --workspace) >>"$LOG" 2>&1 || fail "gui lockfile"

step "3 build app"
OUT="$HERE/_claude/build-v501b-$(date +%Y%m%d-%H%M%S)"
bash scripts/package-macos-preview.sh --native "$OUT" >>"$LOG" 2>&1 || fail "build"
APP="$OUT/NOVA Guard.app"; echo "APP $APP" >>"$ST"
[ "$(defaults read "$APP/Contents/Info" CFBundleShortVersionString)" = "5.0.1" ] || fail "app version is not 5.0.1"

step "4 tests"
cargo test --offline --locked -p cg-protocol >>"$LOG" 2>&1 || fail "protocol tests"
cargo test --offline --locked -p cg-core >>"$LOG" 2>&1 || fail "core tests"
cargo test --offline --locked -p cg-platform --lib -- cleanroom macos_antigravity crypto mac_feed_tests update_check >>"$LOG" 2>&1 || fail "platform tests"
cargo test --offline --locked -p cg-daemon --lib -- daemon_log_round_trips mac_terminal_hook:: mac_system:: mac_service:: >>"$LOG" 2>&1 || fail "daemon tests"
cargo test --offline --locked -p cg-daemon --test macos_session >>"$LOG" 2>&1 || fail "macos_session"
cargo test --offline --locked --manifest-path crates/cg-gui/Cargo.toml --features gpui_platform/runtime_shaders --lib >>"$LOG" 2>&1 || fail "gui tests"
grep -E "^test result" "$LOG" >>"$ST"

step "4b Claude Desktop real-session check (local decrypt only, no network; macOS may ask once: click Allow)"
if perl -e 'alarm shift; exec @ARGV' 120 cargo test --offline --locked --manifest-path crates/cg-gui/Cargo.toml --features gpui_platform/runtime_shaders --lib -- --ignored real_claude_desktop --nocapture >>"$LOG" 2>&1; then
  grep -o "REAL_DESKTOP_OK[^)]*)" "$LOG" | tail -1 >>"$ST"
else
  echo "desktop check: not confirmed (prompt declined, timed out, or not signed in) — see log" >>"$ST"
fi

step "5 windows compile check"
MINGW="$HERE/../toolchain/llvm-mingw-20260908-ucrt-macos-universal/bin"
CC_x86_64_pc_windows_gnullvm="$MINGW/x86_64-w64-mingw32-clang" AR_x86_64_pc_windows_gnullvm="$MINGW/llvm-ar" \
  cargo check --offline --manifest-path crates/cg-gui/Cargo.toml --target x86_64-pc-windows-gnullvm --lib >>"$LOG" 2>&1 || fail "windows check"

step "6 commit + push (starts Windows CI)"
git add -- crates .github Cargo.lock >>"$LOG" 2>&1
git -c user.name="NOVA Guard" -c user.email="dev@cdkai.cc" commit -q -F - >>"$LOG" 2>&1 <<'MSG' || fail "commit"
v5.0.1: Claude usage through the Claude Desktop app

When this computer has no Claude Code login, the Claude card can read the
Claude Desktop app's own claude.ai session (CodexBar's desktop source):
organizations -> usage, plus account for email and plan.

- Opt-in only: the card asks first; declining the system prompt latches
  and is never retried on a timer; "停止读取" withdraws consent.
- macOS: the "Claude Safe Storage" key is read with SecItemCopyMatching from
  NOVA Guard itself, so "Always Allow" trusts only NOVA Guard. CommonCrypto
  for PBKDF2/AES-CBC; /usr/bin/sqlite3 on a private copy of the cookie DB.
- Windows: DPAPI-unwrapped Local State key, BCrypt AES-GCM, system
  winsqlite3.dll; MSIX and classic profile folders.
- The session lives in memory only, goes to claude.ai over the guard-verified
  route via curl stdin config, and is never logged or written to disk.
- Claude Code Keychain consent is asked only when that item exists
  (attribute probe, no prompt). No new crates (offline build).

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01NpKr1Yb8oHoM4nHGs63gyc
MSG
echo "HEAD $(git rev-parse HEAD)" >>"$ST"
GIT_TERMINAL_PROMPT=0 git push nova HEAD:codex/nova-guard-v5 >>"$LOG" 2>&1 && echo "push ok" >>"$ST" || echo "push FAILED (see log)" >>"$ST"

step "7 dmg"
REL="$HERE/../../outputs/NOVA-Guard-v5.0.1-release"; mkdir -p "$REL"; STG="$(mktemp -d /private/tmp/nova-dmg.XXXXXX)"
ditto "$APP" "$STG/NOVA Guard.app" && ln -s /Applications "$STG/Applications"
DMG="$REL/nova-v5.0.1-macos-arm64.dmg"
hdiutil create -volname "NOVA Guard" -srcfolder "$STG" -fs HFS+ -format UDZO -ov "$DMG" >>"$LOG" 2>&1 || fail "dmg"
codesign --verify --deep --strict "$APP" >>"$LOG" 2>&1 && echo "codesign ok" >>"$ST" || fail "codesign"
echo "DMG $(shasum -a 256 "$DMG" | cut -d' ' -f1) $(stat -f %z "$DMG")" >>"$ST"
echo "PASS $(date '+%F %T')" >>"$ST"
echo; echo "完成。告诉 Claude「好了」。"; echo "Done — you can close this window."
