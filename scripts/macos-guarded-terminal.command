#!/bin/sh
set -eu
client=${0##*/}
case "$client" in
  codex.command|claude-code.command) ;;
  *) exit 2 ;;
esac
contents=$(CDPATH= cd -P "$(dirname "$0")/../.." && pwd)
cd "$HOME"
exec "$contents/MacOS/nova-guard-gui" --mac-run "${client%.command}" "$@"
