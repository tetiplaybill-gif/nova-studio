#!/bin/bash
# NOVA Guard — live checks (Claude). Cuts the network for ~8 s, then restores it locally.
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$HERE/_claude/LIVE.txt"; : >"$OUT"
log() { echo "$*" | tee -a "$OUT"; }
net() { curl -s -o /dev/null -m 5 -w '%{http_code}' https://www.apple.com/library/test/success.html || echo FAIL; }

log "== $(date '+%F %T') live checks"
log "net before: $(net)"
python3 - >>"$OUT" 2>&1 <<'PY'
import json, socket, time, subprocess
SOCK="/var/run/cc.cdkai.nova.guard.system.sock"
def call(req):
    s=socket.socket(socket.AF_UNIX); s.settimeout(20); s.connect(SOCK)
    s.sendall((json.dumps(req)+"\n").encode()); data=b""
    while not data.endswith(b"\n"):
        c=s.recv(65536)
        if not c: break
        data+=c
    return json.loads(data)
def net():
    r=subprocess.run(["curl","-s","-o","/dev/null","-m","5","-w","%{http_code}","https://www.apple.com/library/test/success.html"],capture_output=True,text=True)
    return r.stdout or "FAIL"
st=call({"op":"status"}); print("status:",json.dumps(st,ensure_ascii=False))
orig=st.get("applied",{})
try:
    cut=dict(orig); cut["cut"]=True
    print("cut:",call({"op":"filter","plan":cut}).get("ok"))
    time.sleep(1); print("net during cut (expect FAIL/000):",net())
    print("pf anchor:",subprocess.run(["pfctl","-a","com.apple/250.NovaGuard","-sr"],capture_output=True,text=True).stdout[:600])
finally:
    print("restore:",call({"op":"filter","plan":orig}).get("ok"))
time.sleep(1); print("net after restore (expect 200):",net())
PY
log "-- terminal hook"
zsh -i -c 'whence -w claude codex; whence -v claude' >>"$OUT" 2>&1
grep -c "NOVA Guard terminal protection" ~/.zshrc >>"$OUT" 2>&1
log "== done $(date '+%T')"
echo; echo "完成。告诉 Claude「好了」。Done — you can close this window."
