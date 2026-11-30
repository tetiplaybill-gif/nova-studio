#!/bin/bash
# Claude: one-off check that NOVA Guard can decrypt this Mac's Claude Desktop session.
# Local only: no network, prints only lengths and a status code — never the session or key.
HERE="$(cd "$(dirname "$0")" && pwd)"; cd "$HERE" || exit 1
mkdir -p _claude; OUT="$HERE/_claude/desktop-real.txt"; : >"$OUT"
export CARGO_HOME="$HERE/../toolchain/cargo" RUSTUP_HOME="$HERE/../toolchain/rustup" CARGO_NET_OFFLINE=true PATH="$HERE/../toolchain/cargo/bin:$PATH"
echo "== $(date '+%F %T')  macOS 会询问一次是否允许测试程序访问「Claude Safe Storage」：请点「允许」（不要选「始终允许」）。"
perl -e 'alarm shift; exec @ARGV' 180 cargo test --offline --manifest-path crates/cg-gui/Cargo.toml --features gpui_platform/runtime_shaders --lib -- --ignored real_claude_desktop --nocapture 2>&1 \
  | grep -E "REAL_DESKTOP|panicked|^test result|^error" | tee -a "$OUT"
echo "== done $(date '+%T')" | tee -a "$OUT"; echo; echo "Done — you can close this window."
