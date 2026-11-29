#!/bin/bash
# Claude: fast compile check (Mac + Windows cross-check) of NOVA Guard. No app is built or changed.
HERE="$(cd "$(dirname "$0")" && pwd)"; cd "$HERE" || exit 1
mkdir -p _claude; OUT="$HERE/_claude/CHECK.txt"; : >"$OUT"
export CARGO_HOME="$HERE/../toolchain/cargo" RUSTUP_HOME="$HERE/../toolchain/rustup" CARGO_NET_OFFLINE=true PATH="$HERE/../toolchain/cargo/bin:$PATH"
MINGW="$HERE/../toolchain/llvm-mingw-20260908-ucrt-macos-universal/bin"
export CC_x86_64_pc_windows_gnullvm="$MINGW/x86_64-w64-mingw32-clang" AR_x86_64_pc_windows_gnullvm="$MINGW/llvm-ar"
echo "== $(date '+%T') lockfile" >>"$OUT"
(cd crates/cg-gui && cargo update --offline --workspace) >>"$OUT" 2>&1
echo "== mac check" >>"$OUT"
cargo check --offline --manifest-path crates/cg-gui/Cargo.toml --features gpui_platform/runtime_shaders --lib --tests --message-format short 2>&1 | grep -E "error|warning" | head -80 >>"$OUT"
echo "== mac test account" >>"$OUT"
cargo test --offline --manifest-path crates/cg-gui/Cargo.toml --features gpui_platform/runtime_shaders --lib -- account usage 2>&1 | grep -E "^test |test result|error" | head -30 >>"$OUT"
echo "== windows check" >>"$OUT"
cargo check --offline --manifest-path crates/cg-gui/Cargo.toml --target x86_64-pc-windows-gnullvm --lib --message-format short 2>&1 | grep -E "error|warning" | head -60 >>"$OUT"
echo "== done $(date '+%T')" >>"$OUT"
echo "Done — you can close this window."
