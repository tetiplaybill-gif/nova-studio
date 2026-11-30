#!/bin/bash
# Claude: read-only check of where Claude / Codex logins live. Prints field NAMES and flags only — never tokens.
cd "$(dirname "$0")" || exit 1
OUT="_claude/usage-diag.txt"; mkdir -p _claude; : >"$OUT"
say(){ echo "$@" | tee -a "$OUT"; }
say "== $(date '+%F %T')  macOS $(sw_vers -productVersion)"
say "== Claude Code CLI"; say "path: $(command -v claude || echo none)"; (claude --version 2>/dev/null || echo "no version") | head -1 | tee -a "$OUT"
say "CLAUDE_CONFIG_DIR=${CLAUDE_CONFIG_DIR:-<unset>}"
for f in "$HOME/.claude/.credentials.json" "$HOME/.claude.json" "${CLAUDE_CONFIG_DIR:-/nonexistent}/.credentials.json"; do
  if [ -f "$f" ]; then say "file $f: present, keys=$(/usr/bin/python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print(sorted(d.keys())[:12])' "$f" 2>/dev/null)"; else say "file $f: absent"; fi
done
say "== Keychain items named like 'Claude Code-credentials*' (attributes only)"
security dump-keychain 2>/dev/null | grep -A3 '"svce"<blob>="Claude Code-credentials' | grep -E 'svce|acct' | sed 's/^ *//' | tee -a "$OUT"
say "== Content shape of 'Claude Code-credentials' (macOS may ask to allow Terminal: click Allow)"
security find-generic-password -s "Claude Code-credentials" -w 2>/dev/null | /usr/bin/python3 -c '
import json,sys,time
raw=sys.stdin.read().strip()
if not raw: print("item: not readable or absent"); sys.exit()
try: d=json.loads(raw)
except Exception: print("item: not JSON"); sys.exit()
print("top-level keys:", sorted(d.keys()))
o=d.get("claudeAiOauth") or {}
exp=o.get("expiresAt")
print("claudeAiOauth:", "present" if o else "MISSING", "| accessToken:", bool(o.get("accessToken")), "| refreshToken:", bool(o.get("refreshToken")),
      "| expired:", (exp is not None and exp/1000 < time.time()), "| subscription:", o.get("subscriptionType"), "| scopes:", o.get("scopes"))
' | tee -a "$OUT"
say "== Claude Desktop"; ls -d /Applications/Claude.app >/dev/null 2>&1 && say "Claude.app: $(defaults read /Applications/Claude.app/Contents/Info CFBundleShortVersionString 2>/dev/null)" || say "Claude.app: absent"
[ -f "$HOME/Library/Application Support/Claude/Cookies" ] && say "Claude Desktop cookie store: present" || say "Claude Desktop cookie store: absent"
say "== Codex"; say "CODEX_HOME=${CODEX_HOME:-<unset>}"
[ -f "$HOME/.codex/auth.json" ] && say "auth.json keys: $(/usr/bin/python3 -c 'import json;d=json.load(open("'"$HOME"'/.codex/auth.json"));print(sorted(d.keys()), sorted((d.get("tokens") or {}).keys()))')" || say "auth.json: absent"
say "rollout files: sessions=$(find "$HOME/.codex/sessions" -name '*.jsonl' 2>/dev/null | wc -l | tr -d ' ') archived=$(find "$HOME/.codex/archived_sessions" -name '*.jsonl' 2>/dev/null | wc -l | tr -d ' ') forked=$(grep -l '"forked_from_id"' -r "$HOME/.codex/sessions" 2>/dev/null | wc -l | tr -d ' ')"
say "== done"; echo; echo "Done — you can close this window."
