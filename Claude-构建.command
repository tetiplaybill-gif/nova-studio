#!/bin/bash
# NOVA Guard v5 — Mac build + checks for Claude's fix pass.
# Builds a NEW app copy under _claude/; does not replace the installed app, change settings or the network.
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE" || exit 1
mkdir -p _claude
LOG="$HERE/_claude/build.log"; STATUS="$HERE/_claude/STATUS.txt"
: >"$LOG"; echo "RUNNING $(date '+%F %T')" >"$STATUS"
export CARGO_HOME="$HERE/../toolchain/cargo" RUSTUP_HOME="$HERE/../toolchain/rustup" CARGO_NET_OFFLINE=true
export PATH="$CARGO_HOME/bin:$PATH"
step() { echo "== $(date '+%T') $1" | tee -a "$LOG" >>"$STATUS"; }
fail() { echo "FAIL $1 $(date '+%F %T')" >>"$STATUS"; echo; echo "失败：$1（日志 _claude/build.log，告诉 Claude 即可）"; tail -25 "$LOG"; echo "Done — you can close this window."; exit 1; }
{ echo "== $(cargo --version 2>&1) / $(rustc --version 2>&1)"; mdfind "kMDItemCFBundleIdentifier == 'cc.cdkai.nova.guard*'" 2>/dev/null; } >>"$LOG" 2>&1

step "1 build app"
# Record new edges to already-locked crates (offline; no version changes).
cargo update --offline --workspace >>"$LOG" 2>&1 || fail "lockfile"
(cd crates/cg-gui && cargo update --offline --workspace) >>"$LOG" 2>&1 || fail "gui lockfile"
OUT="$HERE/_claude/build-$(date +%Y%m%d-%H%M%S)"
bash scripts/package-macos-preview.sh --native "$OUT" >>"$LOG" 2>&1 || fail "build"
APP="$OUT/NOVA Guard.app"; echo "APP $APP" >>"$STATUS"

step "2 helper startup timing (temporary COPY of settings in /private/tmp)"
T="$(mktemp -d /private/tmp/nova-probe.XXXXXX)"; mkdir -m 700 "$T/Engine"; chmod 700 "$T"
SRC="$HOME/Library/Application Support/NOVA Guard/Engine"
ls -la "$SRC" >>"$LOG" 2>&1
for f in "$SRC"/*.json "$SRC"/daemon.log "$SRC"/daemon.log.1; do [ -f "$f" ] && cp "$f" "$T/Engine/"; done
# The timing copy must never act on real apps: force monitor-only, no auto-exit, no kill.
python3 - "$T/Engine/config.json" >>"$LOG" 2>&1 <<'PY'
import json, sys, os
p=sys.argv[1]
if os.path.exists(p):
    c=json.load(open(p))
    c.update(monitor_only=True, mac_exit_gui_on_mismatch=False, mac_exit_cli_on_mismatch=False,
             kill_on_fail=False, kill_cli_on_fail=False, leak_trip=False, sweep_on_exit=False)
    json.dump(c, open(p,"w"))
    print("probe config: monitor-only copy")
PY
sleep 40 | NOVA_SYSTEM_COMPONENT=off NOVA_TRACE_STARTUP=1 "$APP/Contents/Helpers/nova-guard-macos" --data-dir "$T/Engine" >>"$LOG" 2>&1 &
python3 - "$T/Engine/control.sock" >>"$LOG" 2>&1 <<'PY'
import socket, sys, time
t=time.time()
while time.time()-t<38:
    try:
        s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); print("probe: socket connect ok at %.1fs"%(time.time()-t)); s.close(); break
    except OSError: time.sleep(0.05)
PY
wait
grep "nova-startup\|probe:" "$LOG" >>"$STATUS"

step "3 tests"
export NOVA_SYSTEM_COMPONENT=off
cargo test --offline --locked -p cg-daemon --lib -- daemon_log_round_trips mac_terminal_hook mac_system >>"$LOG" 2>&1 || fail "daemon unit tests"
cargo test --offline --locked -p cg-daemon --test macos_session >>"$LOG" 2>&1 || fail "macos_session"
cargo test --offline --locked -p cg-protocol >>"$LOG" 2>&1 || fail "protocol tests"
cargo test --offline --locked -p cg-platform --lib -- cleanroom macos_antigravity crypto >>"$LOG" 2>&1 || fail "platform tests"
cargo test --offline --locked -p cg-daemon --lib -- daemon_log_round_trips mac_terminal_hook:: mac_system:: mac_service:: >>"$LOG" 2>&1 || fail "daemon tests"
cargo test --offline --locked -p cg-core >>"$LOG" 2>&1 || fail "core tests"
cargo test --offline --locked --manifest-path crates/cg-gui/Cargo.toml --features gpui_platform/runtime_shaders --lib >>"$LOG" 2>&1 || fail "gui tests"
step "4 windows cross-check (compile only)"
MINGW="$HERE/../toolchain/llvm-mingw-20260908-ucrt-macos-universal/bin"
CC_x86_64_pc_windows_gnullvm="$MINGW/x86_64-w64-mingw32-clang" AR_x86_64_pc_windows_gnullvm="$MINGW/llvm-ar" \
  cargo check --offline --manifest-path crates/cg-gui/Cargo.toml --target x86_64-pc-windows-gnullvm --lib >>"$LOG" 2>&1 || fail "windows check"
grep -E "^test result" "$LOG" >>"$STATUS"
echo "PASS $(date '+%F %T')" >>"$STATUS"
echo; echo "完成。告诉 Claude「好了」。"; echo "Done — you can close this window."
