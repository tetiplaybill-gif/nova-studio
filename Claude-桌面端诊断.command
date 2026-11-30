#!/bin/bash
# Claude: read-only facts about the Claude Desktop app's local session store, for NOVA Guard's usage card.
# Prints names, lengths and format markers ONLY — never a cookie value, key or token.
cd "$(dirname "$0")" || exit 1
OUT="_claude/desktop-diag.txt"; mkdir -p _claude; : >"$OUT"
say(){ echo "$@" | tee -a "$OUT"; }
say "== $(date '+%F %T')  macOS $(sw_vers -productVersion)"
APP=/Applications/Claude.app
say "Claude.app: $(defaults read "$APP/Contents/Info" CFBundleShortVersionString 2>/dev/null || echo absent)  bundle id: $(defaults read "$APP/Contents/Info" CFBundleIdentifier 2>/dev/null)"
D="$HOME/Library/Application Support/Claude"
say "== Session store files"
for f in Cookies Network/Cookies "Local State"; do [ -e "$D/$f" ] && say "  $f: present ($(stat -f%z "$D/$f") bytes)" || say "  $f: absent"; done
say "== Keychain items whose service mentions Claude (attributes only)"
security dump-keychain 2>/dev/null | grep -E '"svce"<blob>=".*[Cc]laude' -A0 | sed 's/^ *//' | sort -u | tee -a "$OUT"
security dump-keychain 2>/dev/null | awk '/"svce"<blob>=".*[Cc]laude/{s=$0} /"acct"<blob>/{if(s){print "  acct for " s ": " $0; s=""}}' | sed 's/  *"/ "/g' | sort -u | tee -a "$OUT"
DB=""; for f in "$D/Cookies" "$D/Network/Cookies"; do [ -f "$f" ] && DB="$f" && break; done
if [ -n "$DB" ]; then
  T="$(mktemp -d)"; cp "$DB" "$T/c.db"; [ -f "$DB-wal" ] && cp "$DB-wal" "$T/c.db-wal"
  say "== Cookie DB: $DB"
  say "meta: $(sqlite3 -readonly "$T/c.db" "select key||'='||value from meta where key in ('version','last_compatible_version')" 2>&1 | tr '\n' ' ')"
  say "cookies columns: $(sqlite3 -readonly "$T/c.db" "select group_concat(name,',') from pragma_table_info('cookies')" 2>&1)"
  say "claude hosts (cookie names only):"
  sqlite3 -readonly "$T/c.db" "select host_key, group_concat(name,' ') from cookies where host_key like '%claude.ai' or host_key like '%anthropic.com' group by host_key" 2>&1 | sed 's/^/  /' | tee -a "$OUT"
  say "sessionKey cookie shape (prefix + byte length, no value):"
  sqlite3 -readonly "$T/c.db" "select host_key, substr(cast(encrypted_value as text),1,3), length(encrypted_value), length(value), expires_utc from cookies where name='sessionKey'" 2>&1 | sed 's/^/  /' | tee -a "$OUT"
  rm -rf "$T"
fi
say "== done"; echo; echo "Done — you can close this window."
