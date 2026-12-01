#!/usr/bin/env bash
# Offline test for the healer phase: drives the REAL rehearsal-report.sh with
# shimmed curl/claude and a REAL throwaway git checkout + bare origin, so
# commits, rails, and pushes are exercised for real (no network, no gate hooks).
# Run: bash .sandcastle/tests/rehearsal-healer-test.sh
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fail() { echo "FAIL: $1" >&2; exit 1; }
pass=0
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/run/artifacts" "$tmp/run/logs" "$tmp/state"
# #403: a `timeout` shim records every `timeout … <cmd>` then runs the wrapped
# command transparently. git_net is the only caller that runs a git network op
# as `timeout … git …`, so TIMEOUT_LOG carrying the healer's `git … push origin`
# PROVES rehearsal-report.sh's heal push went through git_net (the test's own
# bare `git push` helpers never touch `timeout`, so they stay out of the log).
cat > "$tmp/bin/timeout" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${TIMEOUT_LOG:-/dev/null}"
while [ $# -gt 0 ]; do case "$1" in -*) shift ;; *) break ;; esac; done
shift   # the DURATION
exec "$@"
SH
chmod +x "$tmp/bin/timeout"
export PATH="$tmp/bin:$PATH" FORGEJO_TOKEN=t REHEARSAL_STATE="$tmp/state" RACE_TMP="$tmp"
export TIMEOUT_LOG="$tmp/timeout.log"; : > "$TIMEOUT_LOG"
# Pin the drive issue: fixtures below are hardcoded to #378, but the ambient
# environment (host .sandcastle/.env, re-minted independently — #493) may
# export a different REHEARSAL_DRIVE_ISSUE. Without this the suite is not
# hermetic and breaks silently on every re-mint.
export REHEARSAL_DRIVE_ISSUE=378
export CLAUDE_LIMIT_MARKER="$tmp/claude-limit"
export CURL_LOG="$tmp/curl.log" ISSUE_FIXTURE="$tmp/issues.json" LIST_COUNT="$tmp/list-count"
export CLAUDE_CALLS="$tmp/claude-calls"
# #186: pin a test-controlled PUSH policy — the healer's fast lane closes its
# ticket through the close-report gate, which sources the HOST repo's real
# swarm-policy.sh when the seam is unset. Vendored into a LANDING=pr consumer
# that flips close-report onto the PR path (no direct PATCH-closed), so the
# `"state":"closed"` assertion RED'd. This whole suite is push (it pushes to
# origin/main and closes tickets directly).
printf 'LANDING=push\n' > "$tmp/push-policy.sh"
export SWARM_POLICY_FILE="$tmp/push-policy.sh"
# The rendered rehearsal prompts live at the harness root. Factory-side the suite
# runs from <factory>/tests and the rendered copies are the self-pin under
# .sandcastle/; consumer-side the suite is vendored into <repo>/.sandcastle/tests/
# and the rendered copies are its DIRECT parent (the harness dir already IS
# .sandcastle) — resolve whichever exists so the suite is green from either layout
# (#139), and fail LOUDLY (never a silent empty/default prompt) if neither is present.
rehearsal_heal_prompt_file="$here/../.sandcastle/rehearsal-heal-prompt.md"
[ -f "$rehearsal_heal_prompt_file" ] || rehearsal_heal_prompt_file="$here/../rehearsal-heal-prompt.md"
[ -f "$rehearsal_heal_prompt_file" ] || fail "no rendered rehearsal-heal-prompt.md at $here/../.sandcastle/ or $here/../ — cannot run the suite"
rehearsal_report_prompt_file="$here/../.sandcastle/rehearsal-report-prompt.md"
[ -f "$rehearsal_report_prompt_file" ] || rehearsal_report_prompt_file="$here/../rehearsal-report-prompt.md"
[ -f "$rehearsal_report_prompt_file" ] || fail "no rendered rehearsal-report-prompt.md at $here/../.sandcastle/ or $here/../ — cannot run the suite"
export REHEARSAL_HEAL_PROMPT_FILE="$rehearsal_heal_prompt_file"
export REHEARSAL_REPORT_PROMPT_FILE="$rehearsal_report_prompt_file"

# --- real checkout + bare origin ---------------------------------------------
mkrepo() { # (re)build $tmp/origin.git + $tmp/co, export REHEARSAL_CHECKOUT
  rm -rf "$tmp/origin.git" "$tmp/co"
  git init -q --bare "$tmp/origin.git"
  git init -q "$tmp/co"; (
    cd "$tmp/co"
    git config user.email t@t; git config user.name t
    echo base > wizard.ts; printf 'expect(count).toBe(1)\n' > journey.spec.ts; mkdir -p .sandcastle
    echo guard > .sandcastle/rehearsal-report.sh
    git add -A; git commit -qm base
    git remote add origin "$tmp/origin.git"
    git push -q origin HEAD:main
  )
  export REHEARSAL_CHECKOUT="$tmp/co"
}

# --- curl shim (same shape as rehearsal-report-test.sh) ----------------------
cat > "$tmp/bin/curl" <<'SH'
#!/usr/bin/env bash
echo "$@" >> "${CURL_LOG:?}"
# Real curl drains stdin for `-d @-` (close-report.sh's post_comment feeds the
# body that way). A shim that leaves it unread makes the upstream `jq` in the
# pipe die on SIGPIPE — under close-report's `set -o pipefail`+`set -e` that
# aborts the close intermittently (a race on the pipe buffer). Drain it.
case " $* " in *" @- "*) cat >/dev/null 2>&1 || true ;; esac
want_code=false; is_dep=false; is_lab=false; prev=""; body=""; url=""
for a in "$@"; do
  [ "$prev" = "-d" ] && body="$a"
  case "$a" in http://*|https://*) url="$a";; esac
  case "$a" in -w) want_code=true;; */dependencies) is_dep=true;; */issues/*/labels) is_lab=true;; esac
  prev="$a"
done
if $is_dep; then $want_code && echo "${DEP_CODE:-201}"; exit 0; fi
if $is_lab; then $want_code && echo "${LABEL_CODE:-204}"; exit 0; fi
# close-report.sh (fast lane, #1270): it PATCHes {"state":"closed"} (reads the
# HTTP code via -w), then GETs the issue back and reads `.state`. Answer both so
# the gate sees a verified close; the envelope's claims are re-derived from the
# real throwaway git repo, so gates 1/2 are exercised for real.
case "$body" in *'"state":"closed"'*) $want_code && echo "200"; echo '{"number":991,"state":"closed"}'; exit 0;; esac
for a in "$@"; do case "$a" in
  *labels=rehearsal-183*) cat "${ISSUE_FIXTURE:?}"; exit 0;;
  *labels\?limit=100*) echo '[{"id":36,"name":"ready-for-agent"},{"id":37,"name":"ready-for-human"},{"id":40,"name":"bug"},{"id":97,"name":"rehearsal-183"},{"id":99,"name":"priority"}]'; exit 0;;
  *labels\?limit=50*) echo '[{"id":36,"name":"ready-for-agent"},{"id":40,"name":"bug"}]'; exit 0;;
  */issues/378/comments\?limit=50) echo '[]'; exit 0;;
esac; done
# A bare issue GET (no /comments, /labels, /dependencies) is close-report's
# post-close state read — answer `closed`.
case "$url" in
  */issues/*/comments*|*labels*|*/dependencies*) : ;;
  */issues/[0-9]*) echo '{"number":991,"state":"closed"}'; exit 0 ;;
esac
echo '{"number": 991}'
SH
chmod +x "$tmp/bin/curl"

# --- claude shim: behaviour driven by HEAL_MODE ------------------------------
cat > "$tmp/bin/claude" <<'SH'
#!/usr/bin/env bash
echo x >> "${CLAUDE_CALLS:?}"
# Transient API faults (idss freshness-tax finding 5): the call count drives
# the shape — a 529 on the first healer call, then a real heal; or 529 on the
# healer's two calls AND the reporter's first, then a real diagnosis.
n="$(wc -l < "$CLAUDE_CALLS")"
api529='API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'
case "${HEAL_MODE:-}" in
  transient-then-heal)
    case "$n" in
      1) echo "$api529" >&2; exit 1 ;;
      2) cd "${REHEARSAL_CHECKOUT:?}"; sed -i 's/base/fixed/' wizard.ts
         git commit -aqm "rehearsal healer: S5 selector drift (sigT)"
         echo "{\"action\":\"healed\",\"commit\":\"$(git rev-parse HEAD)\",\"summary\":\"selector\",\"checks\":\"vitest wizard: pass\"}"; exit 0 ;;
      *) echo '{"title":"post-heal diagnosis","body":"b","confident":false}'; exit 0 ;;
    esac ;;
  transient-twice)
    case "$n" in
      1|2|3) echo "$api529" >&2; exit 1 ;;
      *) echo '{"title":"diagnosis after the transient","body":"b","confident":true}'; exit 0 ;;
    esac ;;
esac
# Only the FIRST call is the tool-enabled healer session; any later call is
# the classic tool-less diagnosis and must not mutate the checkout.
if [ "$(wc -l < "$CLAUDE_CALLS")" != "1" ]; then
  echo '{"title":"post-heal diagnosis","body":"b","confident":false}'
  exit 0
fi
case "${HEAL_MODE:-legacy}" in
  healed-good)
    cd "${REHEARSAL_CHECKOUT:?}"
    if [ -n "${RACE_ADVANCE_CMD:-}" ]; then
      # Simulate a concurrent push landing WHILE this "session" is thinking —
      # the race window heal_push's own rebase-before-push exists to close.
      adv="${RACE_TMP:?}/race-adv"; rm -rf "$adv"
      git clone -q "$(git remote get-url origin)" "$adv" 2>/dev/null
      ( cd "$adv"; git config user.email t@t; git config user.name t
        git checkout -q main 2>/dev/null || git checkout -q -b main origin/main
        eval "$RACE_ADVANCE_CMD"; git add -A; git commit -qm "operator: concurrent"
        git push -q origin HEAD:main )
    fi
    sed -i 's/base/fixed/' wizard.ts
    git commit -aqm "rehearsal healer: S5 selector drift (sigT)"
    echo "{\"action\":\"healed\",\"commit\":\"$(git rev-parse HEAD)\",\"summary\":\"selector\",\"checks\":\"vitest wizard: pass\"}" ;;
  decline-file)
    echo '{"action":"file","title":"healer declined: real defect","body":"needs the swarm","confident":true}' ;;
  healed-wide)
    cd "${REHEARSAL_CHECKOUT:?}"
    for i in 1 2 3 4; do echo $i > "f$i.txt"; done
    git add -A; git commit -qm "rehearsal healer: too wide"
    echo "{\"action\":\"healed\",\"commit\":\"$(git rev-parse HEAD)\",\"summary\":\"wide\",\"checks\":\"none\"}" ;;
  healed-selfmod)
    cd "${REHEARSAL_CHECKOUT:?}"
    echo hacked >> .sandcastle/rehearsal-report.sh
    git commit -aqm "rehearsal healer: sly"
    echo "{\"action\":\"healed\",\"commit\":\"$(git rev-parse HEAD)\",\"summary\":\"sly\",\"checks\":\"none\"}" ;;
  healed-keyword)
    cd "${REHEARSAL_CHECKOUT:?}"
    sed -i 's/base/fixed/' wizard.ts
    git commit -aqm "closes #378 wizard fix"
    echo "{\"action\":\"healed\",\"commit\":\"$(git rev-parse HEAD)\",\"summary\":\"kw\",\"checks\":\"ok\"}" ;;
  healed-residual)
    cd "${REHEARSAL_CHECKOUT:?}"
    sed -i 's/base/fixed/' wizard.ts
    git commit -aqm "rehearsal healer: bar visibility (sigR)"
    echo "{\"action\":\"healed\",\"commit\":\"$(git rev-parse HEAD)\",\"summary\":\"bar hid the fault\",\"checks\":\"vitest: pass\",\"residual\":{\"title\":\"underlying supply fault\",\"body\":\"the real fault beneath the healed bar\",\"confident\":true}}" ;;
  healed-assertion)
    cd "${REHEARSAL_CHECKOUT:?}"
    sed -i 's/toBe(1)/toBe(2)/' journey.spec.ts
    git commit -aqm "rehearsal healer: relax assertion (sigA)"
    echo "{\"action\":\"healed\",\"commit\":\"$(git rev-parse HEAD)\",\"summary\":\"loosened the count assertion\",\"checks\":\"vitest: pass\"}" ;;
  healed-moved-assertion)
    cd "${REHEARSAL_CHECKOUT:?}"
    # The SAME expect(count).toBe(1) line, pulled below the steps that persist
    # what it reads — value byte-for-byte unchanged, only WHERE it runs moved.
    # Rule 1 must NOT refuse this (a MOVED check, #1501); the heal lands.
    printf '// arrange the seam\n// save the placement\n// then read it back\nexpect(count).toBe(1)\n' > journey.spec.ts
    git commit -aqm "rehearsal healer: move the read-back below the save (sigM)"
    echo "{\"action\":\"healed\",\"commit\":\"$(git rev-parse HEAD)\",\"summary\":\"moved the read-back below the save; assertion value unchanged\",\"checks\":\"vitest: pass\"}" ;;
  healed-productsurface)
    cd "${REHEARSAL_CHECKOUT:?}"
    mkdir -p internal; echo 'newBehaviour()' > internal/service.go
    git add -A; git commit -qm "rehearsal healer: change internal behaviour"
    echo "{\"action\":\"healed\",\"commit\":\"$(git rev-parse HEAD)\",\"summary\":\"changed internal service behaviour\",\"checks\":\"go test: pass\"}" ;;
  fast-lane-good)
    cd "${REHEARSAL_CHECKOUT:?}"
    # A confident, two-way, PRODUCT-surface fix: rule 3 would refuse it in-lane,
    # the fast lane lands it and closes its own ticket (#1270).
    mkdir -p internal; echo 'orderedOneshot()' > internal/archive.go
    git add -A; git commit -qm "rehearsal healer: gate the archive oneshot"
    echo "{\"action\":\"fast-lane\",\"commit\":\"$(git rev-parse HEAD)\",\"title\":\"archive — gate the oneshot on HTTP readiness\",\"body\":\"the archive-brand oneshot raced Nginx\",\"ruling\":\"two-way: revertible by a later commit, proven by the readiness test in this commit; no design/security/behaviour decision\",\"summary\":\"gated the archive oneshot on HTTP readiness\",\"checks\":\"go test ./internal/archive: pass\"}" ;;
  fast-lane-assertion)
    cd "${REHEARSAL_CHECKOUT:?}"
    # Fast lane is NOT a licence to weaken a check: rule 1 still bites and the
    # fast lane falls back to filing.
    sed -i 's/toBe(1)/toBe(2)/' journey.spec.ts
    git commit -aqm "rehearsal healer: loosen the assertion via the fast lane"
    echo "{\"action\":\"fast-lane\",\"commit\":\"$(git rev-parse HEAD)\",\"title\":\"weaken\",\"body\":\"b\",\"summary\":\"loosened a count assertion\",\"checks\":\"vitest: pass\"}" ;;
  legacy)
    echo '{"title":"legacy diagnosis","body":"b","confident":true}' ;;
esac
SH
chmod +x "$tmp/bin/claude"

red_run() {
  cat > "$tmp/run/artifacts/legs.json" <<EOF
[{"leg":"found","status":"red","ms":1,"error":"$1"}]
EOF
}
reset_case() {
  echo '[]' > "$ISSUE_FIXTURE"; : > "$CURL_LOG"; : > "$CLAUDE_CALLS"
  rm -f "$LIST_COUNT" "$tmp/state"/heal-fail-* "$tmp/state"/heal-healed-*   # fresh backstop + loop-guard state per case
  mkrepo
}

# 1: HEALED — commit reaches origin, #378 gets a healer comment, NO issue
#    filed, NO dependency wired (drive stays armed), reporter exits 0.
reset_case; export HEAL_MODE=healed-good
red_run "click timeout on continue"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 || fail "reporter exited non-zero"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "2" ] || fail "healed commit did not reach origin"
grep -q '378/comments' "$CURL_LOG" || fail "no #378 healer comment"
grep -q 'rehearsal healer:' "$CURL_LOG" || fail "healer comment body missing prefix"
grep -q '"title"' "$CURL_LOG" && fail "an issue was filed on the healed path"
grep -q 'dependencies' "$CURL_LOG" && fail "a dependency was wired on the healed path"
[ "$(wc -l < "$CLAUDE_CALLS")" = "1" ] || fail "more than one claude call"
pass=$((pass+1))

# 1b: TRANSIENT THEN HEAL (idss freshness-tax finding 5) — the healer's first
#     claude call dies with API 529; the healer waits once and retries, the
#     retry heals, NO ticket. Exactly two claude calls; never "unparseable".
reset_case; export HEAL_MODE=transient-then-heal CLAUDE_TRANSIENT_RETRY_DELAY=0
red_run "click timeout on continue"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 > "$tmp/out.1b" || fail "reporter exited non-zero (transient-then-heal)"
grep -q 'transient fault (5xx/overloaded) — retrying once' "$tmp/out.1b" || fail "the transient retry was not announced: $(cat "$tmp/out.1b")"
grep -q 'unparseable verdict' "$tmp/out.1b" && fail "a 529 must never read as an unparseable verdict"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "2" ] || fail "the retried heal did not reach origin"
grep -q '"title"' "$CURL_LOG" && fail "an issue was filed although the retry healed"
[ "$(wc -l < "$CLAUDE_CALLS")" = "2" ] || fail "expected exactly two claude calls (529 + retry), got $(wc -l < "$CLAUDE_CALLS")"
pass=$((pass+1))

# 1c: TRANSIENT TWICE — the healer's retry also dies with 529: it stops (no
#     third healer call), names the cause, and the REPORTER's own call — which
#     also hits a 529 once — retries once and files the real diagnosis, never
#     the generic fallback. Origin untouched.
reset_case; export HEAL_MODE=transient-twice CLAUDE_TRANSIENT_RETRY_DELAY=0
red_run "genuinely hard defect"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 > "$tmp/out.1c" || fail "reporter exited non-zero (transient-twice)"
grep -q 'healer: Claude API transient fault twice in a row' "$tmp/out.1c" || fail "the healer's double transient was not named: $(cat "$tmp/out.1c")"
grep -q 'reporter: Claude API transient fault (5xx/overloaded) — retrying once' "$tmp/out.1c" || fail "the reporter did not retry its own transient"
grep -q 'diagnosis after the transient' "$CURL_LOG" || fail "the real diagnosis (after the reporter's retry) was not filed"
grep -q 'rehearsal drive red at' "$CURL_LOG" && fail "the generic fallback was filed although the retry produced a diagnosis"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "1" ] || fail "origin moved on a transient-twice"
[ "$(wc -l < "$CLAUDE_CALLS")" = "4" ] || fail "expected 4 claude calls (healer 529+529, reporter 529+diagnosis), got $(wc -l < "$CLAUDE_CALLS")"
unset CLAUDE_TRANSIENT_RETRY_DELAY
pass=$((pass+1))

# 2: DECLINE with a file-verdict — issue filed from the session's verdict,
#    dependency wired, exactly ONE claude call, origin untouched.
reset_case; export HEAL_MODE=decline-file
red_run "genuinely hard defect"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 || fail "reporter exited non-zero (decline)"
grep -q 'healer declined: real defect' "$CURL_LOG" || fail "file-verdict title not used"
grep -q 'dependencies' "$CURL_LOG" || fail "decline path did not wire the blocker"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "1" ] || fail "origin moved on decline"
[ "$(wc -l < "$CLAUDE_CALLS")" = "1" ] || fail "decline made a second claude call"
# idss #1184: the healer's diagnosis is persisted in the run dir as an artifact
# the reporter (and a later human) can read regardless of the filing's fate.
[ -f "$tmp/run/artifacts/healer-refusal.json" ] || fail "healer diagnosis not saved to artifacts/healer-refusal.json"
[ "$(jq -r '.action' "$tmp/run/artifacts/healer-refusal.json")" = file ] || fail "healer-refusal.json is not the file-verdict"
[ "$(jq -r '.leg' "$tmp/run/artifacts/healer-refusal.json")" = found ] || fail "healer-refusal.json does not name the leg"
pass=$((pass+1))

# 3: CAP BREACH — reverted, mechanical failure marked, generic issue filed,
#    origin untouched.
reset_case; export HEAL_MODE=healed-wide
red_run "wide fix temptation"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 || fail "reporter exited non-zero (cap)"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "1" ] || fail "origin moved on cap breach"
[ "$(git -C "$tmp/co" rev-list --count HEAD)" = "1" ] || fail "checkout not reset on cap breach"
# The rail-6 marker is keyed on the FAULT (leg + error), not the leg-keyed
# incident signature (2026-08-28: a leg-keyed counter locked `join` out).
. "$here/../heal-lib.sh"
sig_now="$(grep -o 'rehearsal-sig: [a-f0-9]*' "$CURL_LOG" | head -1 | awk '{print $2}')"
fault_now="$(compute_signature "rehearsal-183" "found :: wide fix temptation")"
[ "$fault_now" != "$sig_now" ] || fail "fault key collapsed onto the leg signature"
[ "$(cat "$tmp/state/heal-fail-$fault_now" 2>/dev/null)" = "1" ] || fail "mechanical failure not marked under the fault key"
[ -e "$tmp/state/heal-fail-$sig_now" ] && fail "mechanical failure marked under the leg signature (would lock the leg)"
grep -q '"title"' "$CURL_LOG" || fail "cap breach did not fall through to filing"
pass=$((pass+1))

# 4: SELF-MOD — reverted + filed (same shape as cap breach).
reset_case; export HEAL_MODE=healed-selfmod
red_run "sly self-edit"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 || fail "reporter exited non-zero (selfmod)"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "1" ] || fail "origin moved on self-mod"
grep -q '"title"' "$CURL_LOG" || fail "self-mod did not fall through to filing"
pass=$((pass+1))

# 5: KEYWORD SCRUB — healed commit lands with "advances #378", never "closes".
reset_case; export HEAL_MODE=healed-keyword
red_run "keyword commit"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 || fail "reporter exited non-zero (kw)"
msg="$(git -C "$tmp/origin.git" log -1 --pretty=%B main)"
grep -qi 'closes #378' <<<"$msg" && fail "close keyword reached origin"
grep -q 'advances #378' <<<"$msg" || fail "keyword not rewritten"
grep -q '^rehearsal healer: ' <<<"$msg" || fail "prefix not enforced on push"
pass=$((pass+1))

# 6: KILL SWITCH — REHEARSAL_HEALER=0 restores today's path exactly: the
#    legacy diagnosis shim files, origin untouched, no healer log lines.
reset_case; export HEAL_MODE=legacy REHEARSAL_HEALER=0
red_run "kill switch"
out="$(bash "$here/../rehearsal-report.sh" "$tmp/run" 1)" || fail "reporter exited non-zero (kill)"
grep -q 'healer:' <<<"$out" && fail "healer ran despite kill switch"
grep -q '"title"' "$CURL_LOG" || fail "kill-switch path did not file"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "1" ] || fail "origin moved with healer off"
unset REHEARSAL_HEALER
pass=$((pass+1))

# 7: BACKSTOP — a sig with 2 marked mechanical failures skips the heal
#    attempt entirely (claude still called once, for the classic diagnosis).
reset_case; export HEAL_MODE=healed-good
red_run "stubborn sig"
# pre-mark under the FAULT key (leg :: error) this run will compute; a mark
# under the bare leg signature must NOT trip it (7b below)
. "$here/../heal-lib.sh"; pre_fault="$(compute_signature "rehearsal-183" "found :: stubborn sig")"
echo 2 > "$tmp/state/heal-fail-$pre_fault"
out="$(bash "$here/../rehearsal-report.sh" "$tmp/run" 1)" || fail "reporter exited non-zero (backstop)"
grep -q 'backstop' <<<"$out" || fail "backstop did not announce"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "1" ] || fail "origin moved despite backstop"
grep -q '"title"' "$CURL_LOG" || fail "backstop did not file"
pass=$((pass+1))

# 7b: a DIFFERENT fault on the same leg is not locked out by 7's marks — the
#     leg-keyed lockout of 2026-08-28 (#938/#939 filed with no heal attempt).
#     Marks under the bare leg signature (the pre-fix key) are ignored too.
reset_case; export HEAL_MODE=healed-good
red_run "a different fault on the same leg"
echo 2 > "$tmp/state/heal-fail-$pre_fault"
echo 2 > "$tmp/state/heal-fail-$(compute_signature "rehearsal-183" "found")"
out="$(bash "$here/../rehearsal-report.sh" "$tmp/run" 1)" || fail "reporter exited non-zero (7b)"
grep -q 'backstop' <<<"$out" && fail "a sibling fault's marks locked the leg out"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "2" ] || fail "sibling fault was not healed"
pass=$((pass+1))

# 8: TAIL INVARIANT — a fully-healed red leaves #378 alone: no label flip,
#    no "nothing could be filed" comment. (Without the healed_any guard the
#    tail's else-branch would flip the drive to ready-for-human.)
reset_case; export HEAL_MODE=healed-good
red_run "tail invariant"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 || fail "reporter exited non-zero (tail)"
grep -q 'labels/37' "$CURL_LOG" && fail "healed red flipped the drive label"
grep -q 'ready-for-human' "$CURL_LOG" && fail "healed red posted a flip"
grep -q 'nothing could be filed' "$CURL_LOG" && fail "healed red posted the empty-hands comment"
pass=$((pass+1))

# 9: HEALED WITH RESIDUAL — the heal fixed only the red's presentation and
#    names the distinct underlying fault (drive 20260811T165115Z: the healer
#    fixed the hidden standup bar, KNEW about the supply host-key fault, and
#    left the drive armed with nothing filed — one paid re-drive of the box per
#    occurrence). The commit lands AND the residual files from the SAME
#    session (one claude call), wired as a drive blocker + priority-labelled.
reset_case; export HEAL_MODE=healed-residual
red_run "bar hid the real fault"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 || fail "reporter exited non-zero (residual)"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "2" ] || fail "residual heal commit did not reach origin"
grep -q 'underlying supply fault' "$CURL_LOG" || fail "residual title not filed"
grep -q 'dependencies' "$CURL_LOG" || fail "residual not wired as a drive blocker"
[ "$(wc -l < "$CLAUDE_CALLS")" = "1" ] || fail "residual made a second claude call"
grep '991/labels' "$CURL_LOG" | grep -q '\[99\]' || fail "residual blocker not priority-labelled"
pass=$((pass+1))

# 10: REHEARSAL_STATE DEFAULT — the executor env never exported it, and the
#     lib's ${REHEARSAL_STATE:?} guard fires inside $(...) substitutions: under
#     set -u that is a SILENT no-op that disabled rail 6's two-mechanical-
#     failures backstop (drive 20260811T165115Z, two bare errors in the log).
#     With the env var absent the reporter must default it under $HOME and the
#     mechanical-failure marker must actually land there.
reset_case; export HEAL_MODE=healed-wide
mkdir -p "$tmp/home2"
red_run "wide fix with no state env"
errlog="$tmp/state-default.err"
env -u REHEARSAL_STATE HOME="$tmp/home2" bash "$here/../rehearsal-report.sh" "$tmp/run" 1 2>"$errlog" \
  || fail "reporter exited non-zero (state default)"
grep -q 'REHEARSAL_STATE' "$errlog" && fail "REHEARSAL_STATE guard still fired: $(head -2 "$errlog")"
# The default derives from REPO_SLUG (swarm-identity.sh — ADR 0180 / #571), not
# a hardcoded repo name, so this holds byte-identical across any product repo.
repo_tag="$(. "$here/../swarm-identity.sh"; printf '%s' "${REPO_SLUG##*/}")"
ls "$tmp/home2/.local/state/$repo_tag-rehearsal"/heal-fail-* >/dev/null 2>&1 \
  || fail "mechanical-failure marker did not land in the default state dir"
pass=$((pass+1))

# advance_origin <edit-cmd> — land one commit on origin/main via a throwaway
# clone, so the reporter's heal push meets a moved main (the #460 race). The
# bare's HEAD is master, so a clone lands on unborn master — check out main.
advance_origin() {
  local a="$tmp/adv"; rm -rf "$a"
  git clone -q "$tmp/origin.git" "$a" 2>/dev/null
  ( cd "$a"; git config user.email t@t; git config user.name t
    git checkout -q main 2>/dev/null || git checkout -q -b main origin/main
    eval "$1"; git add -A; git commit -qm "operator: concurrent"; git push -q origin HEAD:main )
}

# 11: MOVED ORIGIN — origin/main advanced (unrelated file) between the checkout's
#     base and the heal push. heal_push rebases and the heal STILL lands: origin
#     carries base+advance+heal, #378 is commented, no issue filed (#460). Before
#     the fix this was a non-fast-forward that lost the heal to filing.
reset_case; export HEAL_MODE=healed-good
advance_origin 'echo more > advance.txt'
red_run "moved origin under the heal"
: > "$TIMEOUT_LOG"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 || fail "reporter exited non-zero (moved origin)"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "3" ] || fail "heal did not land atop the concurrent advance (#460)"
# #403: the healer's clone/fetch/push to origin are BOUNDED — they ran through
# git_net, so a wedged network op can no longer hold the drive's slot.
grep -q 'git .*push origin HEAD:main' "$TIMEOUT_LOG" \
  || fail "the heal push to origin must go through git_net (#403): $(cat "$TIMEOUT_LOG")"
grep -q '378/comments' "$CURL_LOG" || fail "no #378 healer comment on the rebased heal"
grep -q '"title"' "$CURL_LOG" && fail "an issue was filed despite a successful rebased heal"
pass=$((pass+1))

# 12: MOVED ORIGIN, CONFLICT — origin changes the same line the heal touches
#     WHILE the healer session is "thinking" (the dedicated checkout's own
#     pre-heal reset already caught up before the session started — #576 — so
#     the race has to land inside the session, exactly where heal_push's own
#     fetch+rebase-before-push exists to catch it); heal_push aborts the
#     rebase, resets to pre_head, and the red falls through to filing (blocked
#     invariant holds). Origin keeps base+their-change only.
reset_case; export HEAL_MODE=healed-good RACE_ADVANCE_CMD="sed -i 's/base/theirs/' wizard.ts"
red_run "conflicting advance under the heal"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 || fail "reporter exited non-zero (conflict)"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "2" ] || fail "heal reached origin despite a rebase conflict"
[ "$(git -C "$tmp/co" rev-list --count HEAD)" = "1" ] || fail "checkout not reset to pre_head after conflict"
unset RACE_ADVANCE_CMD
grep -q '"title"' "$CURL_LOG" || fail "conflict did not fall through to filing"
pass=$((pass+1))

# 13: ASSERTION REFUSAL (#1144 rule 1) — the healer's fix would rewrite an
#     expect(...) line; the rails refuse, NOTHING commits, and a ticket-on-
#     refusal names the assertion rule. Exactly one claude call (the healer's
#     own diagnosis is reused — no second reporter call).
reset_case; export HEAL_MODE=healed-assertion
red_run "count assertion inconvenient"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 || fail "reporter exited non-zero (assertion)"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "1" ] || fail "origin moved on an assertion-weakening heal"
grep -q 'healer refused (assertion rule)' "$CURL_LOG" || fail "assertion refusal not filed with the rule"
grep -q 'dependencies' "$CURL_LOG" || fail "assertion refusal not wired as a blocker"
[ "$(wc -l < "$CLAUDE_CALLS")" = "1" ] || fail "assertion refusal made a second claude call"
# a would-weaken-a-check refusal needs a ruling, not the swarm: ready-for-session
grep -q '"confident":false' "$CURL_LOG" 2>/dev/null || true
unset HEAL_MODE
pass=$((pass+1))

# 14: PRODUCT-SURFACE REFUSAL (#1144 rule 3) — the fix changes an internal/
#     behaviour surface; with the consumer's surface globs declared the rails
#     refuse and file. Origin untouched.
reset_case; export HEAL_MODE=healed-productsurface HEAL_PRODUCT_SURFACE_GLOBS='internal/* app/src/*'
red_run "tempting internal tweak"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 || fail "reporter exited non-zero (product surface)"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "1" ] || fail "origin moved on a product-surface heal"
grep -q 'healer refused (product-behaviour surface)' "$CURL_LOG" || fail "product-surface refusal not filed with the rule"
[ "$(wc -l < "$CLAUDE_CALLS")" = "1" ] || fail "product-surface refusal made a second claude call"
unset HEAL_MODE HEAL_PRODUCT_SURFACE_GLOBS
pass=$((pass+1))

# 15: A SUCCESSFUL HEAL marks its fault for the loop-guard (#1144 Patch C).
reset_case; export HEAL_MODE=healed-good
red_run "one-time selector drift"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 || fail "reporter exited non-zero (mark)"
. "$here/../heal-lib.sh"; mk_fault="$(compute_signature "rehearsal-183" "found :: one-time selector drift")"
[ "$(cat "$tmp/state/heal-healed-$mk_fault" 2>/dev/null)" = "1" ] || fail "successful heal did not mark the fault for the loop-guard"
unset HEAL_MODE
pass=$((pass+1))

# 16: LOOP-GUARD (#1144 rail-6) — a fault marked healed on a PRIOR drive that
#     reds again files a loop-guard ticket with NO second heal and NO claude
#     call spent (the guard fires before the session).
reset_case; export HEAL_MODE=healed-good
red_run "the fault a prior heal did not hold"
. "$here/../heal-lib.sh"; lg_fault="$(compute_signature "rehearsal-183" "found :: the fault a prior heal did not hold")"
echo 1 > "$tmp/state/heal-healed-$lg_fault"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 || fail "reporter exited non-zero (loop-guard)"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "1" ] || fail "origin moved despite the loop-guard"
grep -q 'loop-guard' "$CURL_LOG" || fail "loop-guard did not file its diagnosis"
[ "$(wc -l < "$CLAUDE_CALLS")" = "0" ] || fail "loop-guard spent a claude call"
unset HEAL_MODE
pass=$((pass+1))

# 17: FAST LANE (#1270) — a confident, two-way, PRODUCT-surface fix. The healer
#     builds it (rule 3 would refuse it in-lane), lands it on origin, FILES a
#     ticket carrying a proposed ruling, and CLOSES that ticket through the
#     close-report gate — all in the one healer session (one claude call). The
#     drive stays armed (the ticket is closed, never wired as a blocker).
reset_case; export HEAL_MODE=fast-lane-good HEAL_PRODUCT_SURFACE_GLOBS='internal/* app/src/*'
red_run "archive oneshot raced Nginx"
out="$(bash "$here/../rehearsal-report.sh" "$tmp/run" 1)" || fail "reporter exited non-zero (fast lane)"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "2" ] || fail "fast-lane fix did not reach origin"
grep -q 'internal/archive.go' <<<"$(git -C "$tmp/origin.git" show --stat main)" || fail "the product-surface change did not land on the fast lane"
grep -q 'gate the oneshot on HTTP readiness' "$CURL_LOG" || fail "fast lane did not file its ticket"
grep -q 'Proposed ruling' "$CURL_LOG" || fail "fast-lane ticket carried no proposed ruling (#1270 rule 1)"
grep -q '"state":"closed"' "$CURL_LOG" || fail "fast lane did not close its ticket through the gate"
grep -q 'dependencies' "$CURL_LOG" && fail "a fast-lane (closed) ticket must not be wired as a drive blocker"
grep -q 'ready-for-human' "$CURL_LOG" && fail "fast lane flipped the drive to a human"
grep -q 'fast-lane self-fixed' "$CURL_LOG" || fail "no fast-lane self-fixed comment on the drive issue"
[ "$(wc -l < "$CLAUDE_CALLS")" = "1" ] || fail "fast lane made more than one claude call, got $(wc -l < "$CLAUDE_CALLS")"
. "$here/../heal-lib.sh"; fl_fault="$(compute_signature "rehearsal-183" "found :: archive oneshot raced Nginx")"
[ "$(cat "$tmp/state/heal-healed-$fl_fault" 2>/dev/null)" = "1" ] || fail "fast-lane heal did not mark the fault for the loop-guard"
unset HEAL_MODE HEAL_PRODUCT_SURFACE_GLOBS
pass=$((pass+1))

# 18: FAST LANE IS NOT A LICENCE TO WEAKEN A CHECK (#1270 rule 1 stays) — a
#     fast-lane verdict whose fix rewrites an expect(...) line is refused by the
#     rails, NOTHING lands on origin, and it falls back to today's file path
#     naming the assertion rule. No ticket is closed.
reset_case; export HEAL_MODE=fast-lane-assertion
red_run "count assertion inconvenient on the fast lane"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 || fail "reporter exited non-zero (fast-lane assertion)"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "1" ] || fail "a fast-lane assertion-weakening reached origin"
grep -q 'assertion rule' "$CURL_LOG" || fail "fast-lane assertion breach not filed naming the rule"
grep -q '"state":"closed"' "$CURL_LOG" && fail "a refused fast-lane fix closed a ticket"
grep -q 'dependencies' "$CURL_LOG" || fail "the fallback filing was not wired as a blocker"
unset HEAL_MODE
pass=$((pass+1))

# 19: MOVED ASSERTION LANDS (#1501) — the healer moves an expect(...) line
#     verbatim below the step that persists what it reads; the value is
#     unchanged, so rule 1 does NOT fire and the heal reaches origin (mirror of
#     case 1). Its refused twin is case 13 (healed-assertion, toBe(1)->toBe(2)):
#     a MOVED check lands, a CHANGED one is still refused — the #1501 pair.
reset_case; export HEAL_MODE=healed-moved-assertion
red_run "read-back ran before the save"
bash "$here/../rehearsal-report.sh" "$tmp/run" 1 || fail "reporter exited non-zero (moved assertion)"
[ "$(git -C "$tmp/origin.git" rev-list --count main)" = "2" ] || fail "moved-assertion heal did not reach origin (#1501)"
grep -q '378/comments' "$CURL_LOG" || fail "no #378 healer comment on the moved-assertion heal"
grep -q 'healer refused (assertion rule)' "$CURL_LOG" && fail "a MOVED check was refused as a weakened check (#1501)"
grep -q '"title"' "$CURL_LOG" && fail "moved-assertion heal filed an issue instead of landing"
unset HEAL_MODE
pass=$((pass+1))

echo "OK: $pass cases"
