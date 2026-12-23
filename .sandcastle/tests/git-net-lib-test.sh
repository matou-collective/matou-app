#!/usr/bin/env bash
# tests/git-net-lib-test.sh — offline test for git-net-lib.sh (#393): every git
# network call the harness makes carries a stall timeout.
# Run: bash tests/git-net-lib-test.sh
#
# The hazard: the harness set NO network timeout on git, so a forge that
# accepted a connection and then stopped answering held `git fetch` forever.
# On 2026-11-28 two push-mode runs sat for 40+ minutes inside verify's
# `git fetch -q origin main` AFTER their workers had closed their tickets: the
# closes outlived unlanded commits, and each run held a host slot until the
# workflow's 180-minute limit killed it.
#
# The stall case is REAL, not a shim: a loopback server accepts the connection
# and never replies, and the real git must give up. No network beyond 127.0.0.1.
set -u
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$here/lib.sh"
sc="$here/.."
check "git-net-lib.sh exists beside the harness" "[ -f '$sc/git-net-lib.sh' ]"
# shellcheck source=../git-net-lib.sh
[ -f "$sc/git-net-lib.sh" ] && . "$sc/git-net-lib.sh"

cfg() { git config --get "$1" 2>/dev/null; }   # reads the env-injected config too

# --- the guard exports the stall config to every git child ---------------------
( unset GIT_CONFIG_COUNT; git_net_guard 2>/dev/null
  [ "$(cfg http.lowSpeedTime)" = 120 ] && [ "$(cfg http.lowSpeedLimit)" = 1000 ] ) \
  && pass=$((pass+1)) || { echo "FAIL: the guard must default to 120 s below 1000 B/s"; fail=$((fail+1)); }

( unset GIT_CONFIG_COUNT; GIT_NET_STALL_SECONDS=45 git_net_guard 2>/dev/null
  [ "$(cfg http.lowSpeedTime)" = 45 ] ) \
  && pass=$((pass+1)) || { echo "FAIL: GIT_NET_STALL_SECONDS must set the window"; fail=$((fail+1)); }

( unset GIT_CONFIG_COUNT; GIT_NET_STALL_SECONDS=soon git_net_guard 2>/dev/null
  [ "$(cfg http.lowSpeedTime)" = 120 ] ) \
  && pass=$((pass+1)) || { echo "FAIL: a non-numeric window must fall back to 120"; fail=$((fail+1)); }

# an existing env-injected config entry must survive (appended to, not replaced)
( export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=keepme
  git_net_guard 2>/dev/null
  [ "$(cfg user.name)" = keepme ] && [ "$(cfg http.lowSpeedTime)" = 120 ] ) \
  && pass=$((pass+1)) || { echo "FAIL: the guard must append to an existing GIT_CONFIG_COUNT"; fail=$((fail+1)); }

# calling it twice must not stack duplicate entries
( unset GIT_CONFIG_COUNT; git_net_guard 2>/dev/null; git_net_guard 2>/dev/null
  [ "${GIT_CONFIG_COUNT:-}" = 2 ] ) \
  && pass=$((pass+1)) || { echo "FAIL: the guard must be idempotent"; fail=$((fail+1)); }

# --- the entry points arm it ----------------------------------------------------
for f in run-swarm.sh session-runner.sh; do
  check "$f sources git-net-lib.sh and arms the guard" \
    "grep -q 'git-net-lib.sh' '$sc/$f' && grep -qE '^git_net_guard' '$sc/$f'"
done

# --- the real thing: a forge that accepts and never answers ---------------------
if command -v python3 >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1; then
  tmpd="$(mktemp -d)"; trap 'kill "$srv" 2>/dev/null; rm -rf "$tmpd"' EXIT
  python3 - "$tmpd/port" <<'PY' &
import socket, sys, time
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", 0)); s.listen(8)
open(sys.argv[1], "w").write(str(s.getsockname()[1]))
held = []
while True:
    c, _ = s.accept(); held.append(c)   # accept, read nothing, answer nothing
PY
  srv=$!
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$tmpd/port" ] && break; sleep 0.2; done
  port="$(cat "$tmpd/port" 2>/dev/null)"
  git init -q "$tmpd/repo"
  rc=0; start=$(date +%s)
  ( unset GIT_CONFIG_COUNT; export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 HOME="$tmpd"
    GIT_NET_STALL_SECONDS=3 git_net_guard 2>/dev/null
    timeout 30 git -C "$tmpd/repo" fetch -q "http://127.0.0.1:$port/x.git" main >/dev/null 2>&1 ) || rc=$?
  took=$(( $(date +%s) - start ))
  check "a fetch against a silent forge FAILS instead of hanging (rc=$rc after ${took}s)" \
    "[ '$rc' != 0 ] && [ '$rc' != 124 ] && [ '$took' -lt 25 ]"

  # --- #401: git_net's wall-clock ceiling ends a call the low-speed check cannot see.
  # git_net is a shell FUNCTION, so it cannot be the argument to an executable
  # `timeout`; a tiny runner sources the lib and calls it, and an OUTER timeout 30
  # is the test's own backstop. The PROOF that git_net worked is that the call
  # returns well under that 30 s backstop — git_net's own 3 s ceiling fired.
  runner="$tmpd/run-gitnet.sh"
  cat > "$runner" <<'SH'
#!/usr/bin/env bash
. "$SC/git-net-lib.sh"
[ "${ARM:-}" = 1 ] && git_net_guard
git_net "$@"   # a FUNCTION — not exec'able; call it so its own timeout wraps git
SH
  chmod +x "$runner"

  # (a) the SAME silent forge, but with NO low-speed guard set (ARM unset) — only
  #     git_net's wall-clock saves it (the real hang sat WITH the guard set and
  #     still never returned).
  rc=0; start=$(date +%s)
  env -u GIT_CONFIG_COUNT SC="$sc" GIT_NET_HARD_SECONDS=3 \
    GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 HOME="$tmpd" \
    timeout 30 bash "$runner" -C "$tmpd/repo" fetch -q "http://127.0.0.1:$port/x.git" main \
    >/dev/null 2>&1 || rc=$?
  took=$(( $(date +%s) - start ))
  # took >= 2: the call REACHED git_net's 3 s ceiling (it genuinely hung), not a
  # fast failure that would pass "rc != 0" for the wrong reason; took < 20: the
  # ceiling fired well before the outer 30 s test backstop.
  check "git_net ends a fetch against a silent forge with NO low-speed guard (rc=$rc after ${took}s)" \
    "[ '$rc' != 0 ] && [ '$took' -ge 2 ] && [ '$took' -lt 20 ]"

  # (b) a credential helper that BLOCKS. A server that answers 401 makes git seek
  #     a credential; the configured helper never returns, so git waits on the
  #     helper subprocess — no transfer in flight, nothing for the low-speed check
  #     to trip (ARM=1 sets it anyway, as in the real hang). git_net's wall-clock
  #     ceiling is the only thing that ends it.
  python3 - "$tmpd/port401" <<'PY' &
import socket, sys
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", 0)); s.listen(8)
open(sys.argv[1], "w").write(str(s.getsockname()[1]))
body = (b"HTTP/1.1 401 Unauthorized\r\n"
        b'WWW-Authenticate: Basic realm="git"\r\n'
        b"Content-Length: 0\r\n\r\n")
while True:
    c, _ = s.accept()
    try:
        c.recv(65536)            # drain the request
        c.sendall(body)          # challenge → git goes to the credential helper
    except OSError:
        pass
    finally:
        c.close()
PY
  srv401=$!; trap 'kill "$srv" "$srv401" 2>/dev/null; rm -rf "$tmpd"' EXIT
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$tmpd/port401" ] && break; sleep 0.2; done
  port401="$(cat "$tmpd/port401" 2>/dev/null)"
  cat > "$tmpd/cred-block" <<'SH'
#!/usr/bin/env bash
sleep 300   # a credential helper that never returns an answer
SH
  chmod +x "$tmpd/cred-block"
  rc=0; start=$(date +%s)
  env -u GIT_CONFIG_COUNT SC="$sc" ARM=1 GIT_NET_STALL_SECONDS=3 GIT_NET_HARD_SECONDS=3 \
    GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 HOME="$tmpd" \
    timeout 30 bash "$runner" -C "$tmpd/repo" -c credential.helper="$tmpd/cred-block" \
      fetch -q "http://127.0.0.1:$port401/x.git" main >/dev/null 2>&1 || rc=$?
  took=$(( $(date +%s) - start ))
  check "git_net ends a fetch blocked on a credential helper (rc=$rc after ${took}s)" \
    "[ '$rc' != 0 ] && [ '$took' -ge 2 ] && [ '$took' -lt 20 ]"
else
  echo "SKIP: python3/timeout absent — the live stall cases did not run"
fi

# --- git_net fails open when `timeout` is absent (the low-speed guard stays the backstop)
# A PATH holding only `git` (no `timeout`) exercises the real, already-sourced
# git_net down its else branch: it must run bare git and still work.
nolim="$(mktemp -d)"; ln -s "$(command -v git)" "$nolim/git"
( export PATH="$nolim"
  command -v timeout >/dev/null 2>&1 && exit 9   # the stripped PATH must really hide timeout
  command -v git     >/dev/null 2>&1 || exit 9   # …but still expose git
  git_net --version >/dev/null 2>&1 )
case $? in
  0) pass=$((pass+1)) ;;
  9) echo "SKIP: could not stage a timeout-free PATH — fail-open path not exercised" ;;
  *) echo "FAIL: git_net must fail open (run bare git) when timeout is absent"; fail=$((fail+1)) ;;
esac
rm -rf "$nolim"

echo "git-net-lib-test: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
