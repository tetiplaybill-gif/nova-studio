#!/bin/bash
# Claude: multi-account (Codex) compile + test check. Builds nothing to install, does not commit or push,
# and does not touch the installed app, its settings or the network guard.
HERE="$(cd "$(dirname "$0")" && pwd)"; cd "$HERE" || exit 1
mkdir -p _claude; LOG="$HERE/_claude/multi.log"; ST="$HERE/_claude/MULTI-STATUS.txt"; : >"$LOG"; echo "RUNNING $(date '+%F %T')" >"$ST"
export CARGO_HOME="$HERE/../toolchain/cargo" RUSTUP_HOME="$HERE/../toolchain/rustup" CARGO_NET_OFFLINE=true PATH="$HERE/../toolchain/cargo/bin:$PATH" NOVA_SYSTEM_COMPONENT=off
step(){ echo "== $(date '+%T') $1" | tee -a "$LOG" >>"$ST"; }
fail(){ echo "FAIL $1 $(date '+%F %T')" >>"$ST"; echo; echo "失败：$1（日志 _claude/multi.log，告诉 Claude 即可）"; tail -40 "$LOG"; echo "Done — you can close this window."; exit 1; }

step "1 format"
cargo fmt --all >>"$LOG" 2>&1 && cargo fmt --manifest-path crates/cg-gui/Cargo.toml >>"$LOG" 2>&1 || fail "fmt"

step "2 tests"
cargo test --offline --locked -p cg-protocol >>"$LOG" 2>&1 || fail "protocol tests"
cargo test --offline --locked -p cg-daemon --lib -- mac_terminal_hook:: mac_system:: mac_service:: >>"$LOG" 2>&1 || fail "daemon tests"
cargo test --offline --locked --manifest-path crates/cg-gui/Cargo.toml --features gpui_platform/runtime_shaders --lib >>"$LOG" 2>&1 || fail "gui tests (mac)"

step "3 windows compile check"
MINGW="$HERE/../toolchain/llvm-mingw-20260908-ucrt-macos-universal/bin"
export CC_x86_64_pc_windows_gnullvm="$MINGW/x86_64-w64-mingw32-clang" AR_x86_64_pc_windows_gnullvm="$MINGW/llvm-ar"
cargo check --offline -p cg-daemon --target x86_64-pc-windows-gnullvm --lib >>"$LOG" 2>&1 || fail "windows daemon check"
cargo check --offline --manifest-path crates/cg-gui/Cargo.toml --target x86_64-pc-windows-gnullvm --lib >>"$LOG" 2>&1 || fail "windows gui check"

grep -E "^test result" "$LOG" >>"$ST"
echo "OK $(date '+%F %T')" >>"$ST"
echo; echo "全部通过。"; echo "Done — you can close this window."
