#!/usr/bin/env bash
# Claude subscription-limit detection — ONE definition, consumed by both
# run-swarm.sh (the quiet-pause guard) and heal.sh (the healer's own agent
# call). Shared deliberately: the 2026-07-29 storm happened because the two
# scripts each carried their own copy of the literal string "hit your limit"
# while the agent printed "You've hit your WEEKLY limit", so the pause path
# was skipped and 70 queued runs went red in 92 minutes.
#
# Pure: no network, no side effects. Tested offline by tests/limit-lib-test.sh,
# which pins every phrasing observed in the wild.

# Match the STRUCTURE, never a list of phrasings. Enumerating cost us two
# storms in one day: the first fix's [A-Za-z0-9 -] class covered "weekly" and
# "5-hour" but not the apostrophe in "You've hit your org's monthly spend
# limit", so 2026-07-29 13:17Z slipped through the same hole. Anything of the
# shape "hit your <whatever> limit" is the refusal, whatever the qualifier:
#   "You've hit your limit · resets 3pm"
#   "You've hit your weekly limit · resets Aug 1, 8am (UTC)"
#   "You've hit your org's monthly spend limit · ask your admin to raise it"
# Plus two independent structural markers: the CLI stamps its own limit
# messages with a cc_cli_limit_message link, and older builds say "usage
# limit reached".
#
# Still deliberately anchored on "hit your" rather than a bare "limit" — a
# false positive would swallow a real fault as a quiet pause, which is worse
# than the storm this fixes. tests/limit-lib-test.sh pins both directions.
CLAUDE_LIMIT_RE="hit your .*limit|usage limit reached|cc_cli_limit_message"

# claude_limit_hit <file> — 0 iff the log shows a subscription-limit refusal.
claude_limit_hit() { grep -qiE "$CLAUDE_LIMIT_RE" "$1"; }

# TRANSIENT API faults (idss phase-7 "freshness tax" report, finding 5): on
# 2026-09-03 the in-drive healer's claude call died with `API Error: 529
# {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`.
# Nothing classified it — not a limit, not an auth failure — so the call read
# as an "unparseable verdict", the reporter's headless fallback filed one
# unparseable ticket and one with its conclusion inverted, and a human session
# spent its time correcting them before a worker could start. A 529 is a
# minute of waiting, not a diagnosis: the caller retries ONCE after
# CLAUDE_TRANSIENT_RETRY_DELAY before falling through. The pattern is the
# CLI's OWN error framing (`API Error: 5xx`, the API's overloaded_error /
# api_error types, "Internal server error") — never a bare status number, so
# a drive log that QUOTES a 503 from the product under test is not a transient
# (the callers also only consult this when no verdict parsed, belt and braces).
CLAUDE_TRANSIENT_RE='API Error: 5[0-9]{2}|"type": *"overloaded_error"|"type": *"api_error"|overloaded_error|Internal server error'
CLAUDE_TRANSIENT_RETRY_DELAY="${CLAUDE_TRANSIENT_RETRY_DELAY:-60}"

# claude_transient_hit <file>... — 0 iff any (non-empty) file shows a transient
# API fault. Multi-file like claude_auth_failed: the CLI puts the API error on
# stderr, but on 2026-08-14 a refusal arrived on stdout, so check both.
claude_transient_hit() { local f; for f in "$@"; do [ -s "$f" ] && grep -qiE "$CLAUDE_TRANSIENT_RE" "$f" && return 0; done; return 1; }

# claude_limit_reset_hint <file> — what to tell the operator. A usage-window
# refusal carries its own "resets …" tail; a spend limit carries none, so fall
# back to the limit line itself ("ask your admin to raise it at …") rather
# than the useless "reset time unknown" the caller would otherwise print.
claude_limit_reset_hint() {
  local hint
  hint="$(grep -oiE "resets[^\"]*" "$1" | head -1)"
  [ -n "$hint" ] || hint="$(grep -oiE "[^\"]*${CLAUDE_LIMIT_RE}[^\"]*" "$1" | head -1 | sed 's/^ *//')"
  printf '%s' "$hint"
}

# ── Host-global limit MARKER, and the guard every claude caller rides ─────────
#
# The subscription window is ONE thing per host (#238 made the marker
# deliberately HOST-GLOBAL — one host, one subscription). run-swarm.sh's worker
# guard writes it on the first limit refusal; every claude caller — the workers,
# run-triage.sh and the healer (#253) — consults it FIRST, so the first hit parks
# the whole host instead of each caller reddening or going blind on its own
# refusal. Marker path is repo-agnostic on purpose (this lib is byte-identical
# across repos): a limit in one repo parks the other's callers too.
# Lives under the host-global state dir (#205), not /tmp: a reboot wiping /tmp
# lost the park edge (limit-lost under-reported) and dropped the host back to the
# possibly-exhausted account. Derives from HOST_CAPACITY_STATE_DIR so a test that
# redirects the state root isolates this marker too; an enrolled host's env may
# still override the literal.
CLAUDE_LIMIT_MARKER="${CLAUDE_LIMIT_MARKER:-${HOST_CAPACITY_STATE_DIR:-$HOME/swarm/state}/matou-swarm-claude-limit}"
# How long a marker is trusted as "still parked". Matches run-swarm.sh's
# hourly notice-dedupe window: during an ongoing outage each limit hit re-touches
# the marker (posting the hourly notice), so it stays fresh; once claude stops
# refusing nothing re-touches it and it goes stale, and the next caller retries.
CLAUDE_LIMIT_TTL="${CLAUDE_LIMIT_TTL:-3600}"

# ── Account FINGERPRINT (#200) ────────────────────────────────────────────────
#
# The limit/active markers used to store the host letter A or B, which is
# repo-agnostic by construction: repo X exhausting ITS account parked every repo
# and X's failover flipped Y's letter. The attribution key is now the TOKEN
# itself, reduced to a fingerprint — enough to tell two accounts apart on a host
# and to survive into a spend row / commit trailer, WITHOUT ever storing the
# credential. An empty token (a single-account host, or limit-lib sourced before
# a token is in env) fingerprints to the empty string, and every keyed name below
# then falls back to the bare, pre-#200 host-global path — so a host that never
# fingerprints is byte-identical to the old behaviour.

# claude_fingerprint <token> — sha256(token)[:12], NEVER the token. Empty for an
# empty token or a host with no sha256sum (callers fall back to the bare marker).
claude_fingerprint() {
  [ -n "${1:-}" ] || return 0
  command -v sha256sum >/dev/null 2>&1 || return 0
  printf '%s' "$1" | sha256sum | cut -c1-12
}

# claude_active_fp — fingerprint of the token THIS caller would use right now
# (the active account's), mirroring claude_select_token's own choice so the
# limit marker and spend attribution key by the credential actually in play.
# Empty when no token is configured.
claude_active_fp() {
  local tok
  if [ "$(claude_active_account)" = "B" ]; then
    tok="${CLAUDE_CODE_OAUTH_TOKEN_B:-}"
  else
    tok="${CLAUDE_TOKEN_PRIMARY:-${CLAUDE_CODE_OAUTH_TOKEN:-}}"
  fi
  claude_fingerprint "$tok"
}

# ── Pool-park ALERT inputs (#402) ─────────────────────────────────────────────
#
# When a host reaches the limit PARK with a standby configured, the active
# account was limited, we failed over to the standby, and the standby was ALSO
# limited within the same run's retry — seconds apart. So the host now has NO
# usable account AND the standby added no capacity. The park alert must name the
# host and BOTH accounts by fingerprint, and surface the standby as a LIKELY-
# SHARED limit rather than as working cover — the 2026-11-29 outage, where both
# tokens reported limited in the same minute while the standby had produced ~5
# commits to the primary's ~164 that week. A token never reveals which account
# it belongs to, so the shared-limit claim is OBSERVATIONAL, worded as such.

# claude_primary_fp / claude_standby_fp — the fingerprints of the two configured
# account tokens, INDEPENDENT of which is active right now, so the park alert
# names both whichever account the failover left active. Primary rides
# CLAUDE_TOKEN_PRIMARY (claude_select_token's snapshot) or, before any selection,
# the bare CLAUDE_CODE_OAUTH_TOKEN; standby rides CLAUDE_CODE_OAUTH_TOKEN_B. Each
# is empty when its token is unset (a single-account host).
claude_primary_fp() { claude_fingerprint "${CLAUDE_TOKEN_PRIMARY:-${CLAUDE_CODE_OAUTH_TOKEN:-}}"; }
claude_standby_fp() { claude_fingerprint "${CLAUDE_CODE_OAUTH_TOKEN_B:-}"; }

# claude_limit_both_note — the park alert's account clause for the
# BOTH-accounts-limited case (#402): names both accounts by fingerprint and flags
# the standby as giving no cover. When the two tokens fingerprint IDENTICALLY the
# standby is literally the same credential (it can never add capacity); otherwise
# they are distinct tokens both limited in the same window — a LIKELY-SHARED
# limit, stated observationally since a token does not reveal its account.
claude_limit_both_note() {
  local a b
  a="$(claude_primary_fp)"; b="$(claude_standby_fp)"
  if [ -n "$a" ] && [ "$a" = "$b" ]; then
    printf 'both accounts use ONE token (fingerprint `%s`) — the standby is the SAME credential and can never add capacity' "$a"
  else
    printf 'account A (`%s`) and standby account B (`%s`) were BOTH limited in the same window — the standby gave no extra capacity, so the two tokens likely share one account/limit' "${a:-unknown}" "${b:-unknown}"
  fi
}

# claude_limit_marker_path [fp] — the limit marker for a token fingerprint
# (default: the active token's). Keyed by fp (#200) so one account exhausting its
# window parks only ITS callers — never the other account, never another repo's
# token on the same host. An empty fp falls back to the bare base marker, the
# byte-identical pre-#200 host-global path.
claude_limit_marker_path() {
  local fp="${1-$(claude_active_fp)}"
  if [ -n "$fp" ]; then printf '%s-%s' "$CLAUDE_LIMIT_MARKER" "$fp"
  else printf '%s' "$CLAUDE_LIMIT_MARKER"; fi
}

# claude_limit_parked — 0 iff the host is known-parked: the global marker exists,
# is fresher than the TTL, AND carries the exhausted account letter. A stale
# marker (the window has likely reset) is ignored, so a caller tries claude
# again rather than parking forever. An EMPTY (letter-less) marker is ignored
# too, loudly: every current park path stamps A/B (#100), so nothing in this
# codebase writes one — the 2026-08-30 00:13Z marker was a stray writer (a
# stale pin or a bare touch), and honouring it parked the whole fleet for its
# TTL on a refusal that never happened (#788 flipped ready-for-human on a red
# the reporter therefore never diagnosed). A genuine hit overwrites the stray
# file with the letter (claude_limit_park's parked() gate reads false for it)
# and parks exactly as before.
claude_limit_parked() {
  local marker; marker="$(claude_limit_marker_path)"
  [ -f "$marker" ] || return 1
  if [ ! -s "$marker" ]; then
    echo "limit-lib: WARN letter-less limit marker at $marker — no current park path writes one (a stale pin? a stray touch?); distrusting it, NOT parking" >&2
    return 1
  fi
  [ $(( $(date +%s) - $(stat -c %Y "$marker") )) -le "$CLAUDE_LIMIT_TTL" ]
}

# ── Limit-park HISTORY (#100) ─────────────────────────────────────────────────
#
# The marker above is LIVE-ONLY: it says "parked now", but when the park began,
# when it lifted, and which account was exhausted are gone once it clears — so
# real lost capacity per account per week (the budget/second-account decision,
# the Loss tab's calibration input) was unmeasured. The park edges are recorded
# as swarm.db `limit-pause` events (an envisioned kind in swarm-db.py's schema),
# stamped with the account letter, so a paired park→unpark spans the lost window.
#
# Recording is BEST-EFFORT and DECOUPLED: this lib stays sourceable on its own
# (run-triage/heal/preflight source it WITHOUT swarm-db-lib), so the write is a
# no-op wherever swarmdb_event is not defined — a caller with the mirror (a
# worker run, a session tick) records the edge; one without still parks. The
# marker now CARRIES the exhausted account letter as its content (it was empty),
# so the exit observer can attribute the window it closes; freshness is still by
# mtime, so no reader that only stats the marker changes.

# _claude_limit_event <park|unpark> <account> <run_id> <evidence> [fp] — append a
# `limit-pause` edge to the swarm.db mirror. A no-op where swarm-db-lib.sh was
# not sourced (swarmdb_event undefined), so limit-lib carries no hard dependency.
# The account fingerprint (#200) rides the detail as ` fp=<fp>` ONLY when present,
# so a fingerprint-less host writes exactly the pre-#200 `park account=A` detail
# and q_limit_lost's account fallback still buckets it.
_claude_limit_event() {
  declare -F swarmdb_event >/dev/null 2>&1 || return 0
  local detail="$1 account=$2"
  [ -n "${5:-}" ] && detail="$detail fp=$5"
  swarmdb_event "$3" "" limit-pause "$detail" "$4"
}

# claude_limit_park [run_id] [evidence] — mark the host parked (write the active
# account into the global marker, then keep it fresh) so every other caller
# yields until the window resets. Called after a caller classifies its own claude
# refusal as a limit hit. Idempotent: on the ENTRY EDGE (not already parked) it
# stamps the marker with the exhausted account and records ONE park event; while
# already parked it only re-touches the marker (keeping the live window fresh and
# preserving the original entry account), so re-hits during one outage add no
# duplicate edge.
# _claude_marker_dir <path> — best-effort create the parent dir of a host-global
# marker. Needed since the markers moved off /tmp (#205): the state dir may not
# exist yet, and a bare `> "$marker"` under set -e would red the whole caller.
_claude_marker_dir() { mkdir -p "$(dirname "$1")" 2>/dev/null || true; }

claude_limit_park() {
  local run="${1:-${SWARM_RUN_ID:-limit-park}}" evidence="${2:-$CLAUDE_LIMIT_MARKER}" acct fp marker
  marker="$(claude_limit_marker_path)"
  _claude_marker_dir "$marker"
  if claude_limit_parked; then
    touch "$marker"
    return 0
  fi
  acct="$(claude_active_account)"
  fp="$(claude_active_fp)"
  printf '%s' "$acct" > "$marker"
  _claude_limit_event park "$acct" "$run" "$evidence" "$fp"
}

# claude_limit_sweep [run_id] — the EXIT observer: whichever swarm-db-capable
# tick first sees the marker present-but-STALE (the window has ended) records the
# paired unpark event for the account the marker names and clears the marker, so
# the exit is stamped exactly once and a later hit re-parks cleanly. A no-op when
# nothing is parked or the window is still fresh; safe to call every tick.
claude_limit_sweep() {
  local run="${1:-${SWARM_RUN_ID:-limit-park}}" acct fp m
  # Scan the bare base marker AND every fp-keyed sibling (#200): a host now parks
  # per account, so more than one window may be open, and each must be closed on
  # its own exit edge with its own fingerprint. A still-fresh window is left
  # alone; a stale one is closed exactly once and removed so a later hit re-parks.
  for m in "$CLAUDE_LIMIT_MARKER" "$CLAUDE_LIMIT_MARKER"-*; do
    [ -f "$m" ] || continue
    [ $(( $(date +%s) - $(stat -c %Y "$m") )) -le "$CLAUDE_LIMIT_TTL" ] && continue
    acct="$(cat "$m" 2>/dev/null)"; [ -n "$acct" ] || acct="?"
    fp=""; [ "$m" != "$CLAUDE_LIMIT_MARKER" ] && fp="${m#"$CLAUDE_LIMIT_MARKER"-}"
    _claude_limit_event unpark "$acct" "$run" "window reset" "$fp"
    rm -f "$m"
  done
}

# ── Claude auth-refusal detection (#632, #1682) ───────────────────────────────
#
# A DEAD TOKEN ("Not logged in · Please run /login", "Failed to authenticate:
# OAuth session expired and could not be refreshed", …) is a different shape
# of refusal than the usage-limit hit above and must never be classified as
# one: parking on a false "limit" read waits out a window that will never
# reset. It must also never fall through to a caller's generic-failure path —
# that reds the job with an incident signature that degrades to the workflow
# name alone (2f0d3a6's "near-unparseable" ruling). ONE definition, shared by
# rehearsal-report.sh's healer/reporter calls and run-swarm.sh's worker guard,
# for the same reason CLAUDE_LIMIT_RE above is shared: two copies drift.
#
# CLAUDE_AUTH_RE is the phrase LIST — the wording a caller lifts to NAME the
# refusal in its notice (claude_auth_failed's callers grep it for the line).
CLAUDE_AUTH_RE="failed to authenticate|oauth session expired|not logged in|invalid api key|authentication_error"

# The CLASSIFIER anchors those phrases to the START of a line (the CLI prints
# its refusal as its own line / the whole output), NEVER embedded mid-line —
# because the model's own diagnosis PROSE quotes the same words when it explains
# a sign-in failure, and sign-in is most of what the drives prove. #1682 fire 1
# (20260921T023204Z): a FINISHED heal returned `{"action":"healed",…}` whose
# narrative quoted a Nextcloud 401 body — `{"message":"Current user is not
# logged in"}` — the old whole-file grep matched `not logged in`, so the heal
# was reset away, the active account flipped for nothing, and Ben was paged a
# false "CLAUDE AUTH FAILED" (both tokens were fine, the reporter used them
# minutes later). authentication_error stays matchable inside the CLI's own
# `API Error: <code> …authentication_error` framing (an API-internal token no
# product 401 body carries), never free-floating in prose.
CLAUDE_AUTH_LINE_RE="^[[:space:]]*(failed to authenticate|oauth session expired|not logged in|invalid api key|authentication_error)|^[[:space:]]*api error:.*authentication_error"

# claude_auth_failed <file>... — 0 iff any file carries the CLI's auth refusal
# (an anchored CLAUDE_AUTH_LINE_RE match, so a diagnosis that merely QUOTES the
# wording mid-line — inside a JSON body, a markdown bullet — does not classify).
claude_auth_failed() { local f; for f in "$@"; do [ -s "$f" ] && grep -qiE "$CLAUDE_AUTH_LINE_RE" "$f" && return 0; done; return 1; }

# ── Two-account failover (#510): ride over an exhausted weekly window ─────────
#
# We hold TWO Claude accounts. The primary's token rides CLAUDE_CODE_OAUTH_TOKEN
# (the org Actions secret / host env — the ONE source of truth, the repo-level
# override was deleted 2026-08-14 and must never return); the standby's rides
# CLAUDE_CODE_OAUTH_TOKEN_B beside it. Only the SELECTED token ever lands in
# CLAUDE_CODE_OAUTH_TOKEN, so workers never see the standby credential.
#
# The active-account marker is host-global and repo-agnostic exactly like the
# limit marker above (one subscription window per ACCOUNT, shared by every
# caller on the host). Content is the account letter, and it is STICKY (Ben's
# ruling 2026-08-26, supersedes #510 AC-4's freshness fallback): whichever
# account last worked stays primary until IT takes a failover — in either
# direction. The old decay timer re-probed a hard-7d-exhausted A every hour,
# paying a guaranteed refusal per caller, and whenever that refusal coincided
# with transient pressure on B the host fully parked — the five 2026-08-25
# reporter parks on #722. Recovery needs no timer: when the resting account's
# window resets, the active one's NEXT limit refusal fails over onto it.
# The name is keyed by the PAIR of token fingerprints it arbitrates between
# (#200: `…-active-token-<fpA>-<fpB>`), so a future per-repo token pair — or two
# hosts sharing a state dir — never collide on one letter marker. The pair is
# stable across a failover (the two tokens don't change, only which letter wins)
# and across a fresh process (same tokens → same name). It degrades to the bare
# base on a single-account host (one fp) or with no token at all (the pre-#200
# path), so every reader that pins CLAUDE_ACTIVE_MARKER in env is unaffected.
_claude_active_marker_default() {
  local base="${HOST_CAPACITY_STATE_DIR:-$HOME/swarm/state}/matou-swarm-claude-active-token" a b
  a="$(claude_fingerprint "${CLAUDE_TOKEN_PRIMARY:-${CLAUDE_CODE_OAUTH_TOKEN:-}}")"
  b="$(claude_fingerprint "${CLAUDE_CODE_OAUTH_TOKEN_B:-}")"
  if [ -n "$a" ] && [ -n "$b" ]; then printf '%s-%s-%s' "$base" "$a" "$b"
  elif [ -n "$a" ]; then printf '%s-%s' "$base" "$a"
  else printf '%s' "$base"; fi
}
CLAUDE_ACTIVE_MARKER="${CLAUDE_ACTIVE_MARKER:-$(_claude_active_marker_default)}"

# claude_standby_available — 0 iff a standby token is configured at all.
claude_standby_available() { [ -n "${CLAUDE_CODE_OAUTH_TOKEN_B:-}" ]; }

# claude_active_account — prints A or B: the marker's letter, sticky, A when
# no marker has ever been stamped.
claude_active_account() {
  if [ "$(cat "$CLAUDE_ACTIVE_MARKER" 2>/dev/null)" = "B" ]; then
    printf 'B'
  else
    printf 'A'
  fi
}

# claude_mark_active <A|B> — stamp the host's active account.
claude_mark_active() { _claude_marker_dir "$CLAUDE_ACTIVE_MARKER"; printf '%s' "$1" > "$CLAUDE_ACTIVE_MARKER"; }

# claude_select_token — export CLAUDE_CODE_OAUTH_TOKEN per the active account,
# and export CLAUDE_ACCOUNT_FP (#200), the fingerprint of the selected token —
# the attribution key for commit trailers and spend rows, computed HERE where
# the token is chosen so nothing downstream handles the credential. Call once
# before the first claude invocation. The token selection is a no-op on
# single-account hosts; the fingerprint is still published there.
claude_select_token() {
  if ! claude_standby_available; then
    CLAUDE_ACCOUNT_FP="$(claude_fingerprint "${CLAUDE_CODE_OAUTH_TOKEN:-}")"; export CLAUDE_ACCOUNT_FP
    return 0
  fi
  CLAUDE_TOKEN_PRIMARY="${CLAUDE_TOKEN_PRIMARY:-${CLAUDE_CODE_OAUTH_TOKEN:-}}"
  if [ "$(claude_active_account)" = "B" ]; then
    export CLAUDE_CODE_OAUTH_TOKEN="$CLAUDE_CODE_OAUTH_TOKEN_B"
  else
    export CLAUDE_CODE_OAUTH_TOKEN="$CLAUDE_TOKEN_PRIMARY"
  fi
  CLAUDE_ACCOUNT_FP="$(claude_fingerprint "$CLAUDE_CODE_OAUTH_TOKEN")"; export CLAUDE_ACCOUNT_FP
}

# claude_failover — flip to the other account, stamp the marker, re-export the
# token. 1 (and no side effects) when no standby is configured — the caller
# falls through to today's quiet park. Callers retry their claude call ONCE
# after a successful failover; a second limit refusal means BOTH accounts are
# exhausted and the normal park path applies.
claude_failover() {
  claude_standby_available || return 1
  if [ "$(claude_active_account)" = "A" ]; then
    claude_mark_active B
  else
    claude_mark_active A
  fi
  claude_select_token
}
