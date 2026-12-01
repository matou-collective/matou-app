#!/usr/bin/env bash
# The rehearsal healer's rails (spec 2026-08-10-rehearsal-healer-design):
# pure functions over an explicit checkout — the PROMPT guides the healer
# session, these functions are LAW. Sourced by rehearsal-report.sh; unit-tested
# in isolation (tests/rehearsal-heal-lib-test.sh).
#
# HEALER-FIRST REGIME (#1144, Ben ruled 2026-09-02): every red drive goes to the
# healer before the reporter, with NO signature gate — so the refusal rules ARE
# the rails. A healer whose goal is "make the drive green" and meets a product
# defect has one cheap move: weaken the assertion (the #1113 lesson — a red that
# is inconvenient is not a red that is wrong). The three HARD refusal rules below
# force those reds onto the ticket path with the paper trail intact. On a
# refusal heal_rails resets the checkout, names the rule in HEAL_RAIL_REASON, and
# returns 1; the caller (try_heal) files the blocker itself with that reason as
# its "healer refused: <rule>" diagnosis (ticket-on-refusal).

# The healer's dedicated checkout clones and pushes credential-free (#195):
# git_cred_strip_url normalises any token-bearing origin URL, git_cred_export /
# git_cred_persist inject the token-free helper so `git push origin` authenticates
# with no token on disk or argv. (Supersedes the old rehearsal_heal_authed_url,
# which embedded `swarm:$FORGEJO_TOKEN@` in the URL.)
__rehearsal_heal_lib_here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=git-cred-lib.sh
. "$__rehearsal_heal_lib_here/git-cred-lib.sh"
# shellcheck source=git-net-lib.sh
. "$__rehearsal_heal_lib_here/git-net-lib.sh"   # git_net (#401/#403) — heal_push's fetch/push/ls-remote run under a HARD wall-clock ceiling so a wedged call cannot hang the heal. Sourced here so git_net is in scope for every caller (rehearsal-report.sh, heal.sh).

# HEAL_RAIL_REASON / HEAL_RAIL_SWARMABLE — set by heal_rails on every refusal so
# the caller's ticket-on-refusal can name the rule that fired and route the
# label. SWARMABLE=true means a swarm worker can act without a human ruling (a
# too-big-but-mechanical fix); false means a session/design ruling is needed
# (never weaken a check, never change a product surface). Cleared on accept.
HEAL_RAIL_REASON=""
HEAL_RAIL_SWARMABLE=""

# The test-file pattern shared by the line cap (tests don't count) and the
# product-surface rule (test plumbing is fair game). Kept in one place.
HEAL_TEST_FILE_RE='(_test\.[A-Za-z]+|\.test\.[A-Za-z]+|\.spec\.[A-Za-z]+)$'

# Product-behaviour surfaces (#1144 refusal rule 3): a heal may never change what
# a community sees or what a deploy does. Path-glob based and CONSUMER-configured
# — this generic factory file ships them EMPTY (a factory-default consumer has no
# product surfaces, so the rule is a no-op), and a product repo declares its own
# via the environment (IDSS: `internal/* app/src/*`). Test files and fixtures are
# fair game (harness, fixtures, scripts/, wiring and test plumbing), so a changed
# path that matches a surface glob is still refused ONLY when it is neither a test
# file nor an exempt (fixture/testdata/stories) path. Newline/space separated.
HEAL_PRODUCT_SURFACE_GLOBS="${HEAL_PRODUCT_SURFACE_GLOBS:-}"
HEAL_PRODUCT_SURFACE_EXEMPT_GLOBS="${HEAL_PRODUCT_SURFACE_EXEMPT_GLOBS:-*testdata* *fixtures* *__fixtures__* *.fixture.* *.stories.*}"

# The assertion / expectation shapes refusal rule 1 guards. One variable so the
# weakening grep and the moved-check exemption test the SAME set of lines.
HEAL_ASSERT_RE='(\bexpect\(|\.toBe|\.toEqual|\.toContain|\.toMatch|\.toHave|\bassert[.(]|\brequire\.(Equal|NoError|Error|True|False|Nil|NotNil|Len|Contains|ElementsMatch)|\bt\.(Fatal|Fatalf|Error|Errorf)\b|\bshould[.(])'

# _heal_assertions_all_moved <diff> <assert_re> — 0 (all moved) iff the diff has
# at least one REMOVED assertion line AND every removed assertion line reappears
# — byte-for-byte after trimming leading whitespace — as an ADDED line in the
# same diff: a MOVED check (#1501). Moving an assertion (a read-back pulled below
# the step that persists what it reads) changes only WHERE it runs, not what it
# proves, so rule 1 must not fire on it. A removed assertion with no verbatim
# added twin — a changed value, a deletion — returns 1 (a weakening, not a move).
# ENVIRON, not `awk -v`, so backslashes in the assertion text are not mangled.
_heal_assertions_all_moved() {
  local diff="$1" re="$2" removed added
  removed="$(printf '%s\n' "$diff" | grep -E "^-[^-].*$re" | sed -E 's/^-//; s/^[[:space:]]+//')"
  [ -n "$removed" ] || return 1
  added="$(printf '%s\n' "$diff" | grep -E '^\+[^+]' | sed -E 's/^\+//; s/^[[:space:]]+//')"
  # Multiset cover: each removed (trimmed) assertion line must be matched by a
  # distinct identical added (trimmed) line — a duplicated assertion removed
  # twice but re-added once is a partial deletion and must NOT pass as "moved".
  HEAL_REMOVED_ASSERT="$removed" HEAL_ADDED_LINES="$added" awk '
    BEGIN {
      na = split(ENVIRON["HEAL_ADDED_LINES"], a, "\n"); for (i = 1; i <= na; i++) cnt[a[i]]++
      nr = split(ENVIRON["HEAL_REMOVED_ASSERT"], r, "\n")
      for (i = 1; i <= nr; i++) { if (r[i] == "") continue; if (cnt[r[i]]-- <= 0) exit 1 }
      exit 0
    }'
}

# _heal_weakens_check <co> <a> <b> — 0 if the diff a..b would WEAKEN what a check
# proves: it removes or rewrites an assertion/expectation line, removes a
# test/leg declaration, or adds a skip/pending marker. This is refusal rule 1 —
# the #1113 backstop. A heal that ADDS a new assertion (a net-new expect/assert
# line) is fine; only removed/changed assertion lines and added skips trip it. A
# selector-drift heal that edits a `page.getByRole(...)`/locator/action line
# (NOT an `expect(...)` line) is NOT a weakened check and passes — the healer's
# bread-and-butter mechanical fix stays in-lane. A MOVED assertion (removed at
# one place and re-added byte-for-byte, modulo indentation, elsewhere in the same
# diff) is not a weakening either — only WHERE it runs changed (#1501).
_heal_weakens_check() {
  local co="$1" a="$2" b="$3" diff
  diff="$(git -C "$co" diff --unified=0 "$a..$b" 2>/dev/null)"
  # Removed/changed assertion or expectation line (old side: `-` not `---`),
  # UNLESS every removed assertion line has a verbatim (whitespace-trimmed) added
  # twin — a MOVED check, which rule 1 allows (#1501).
  if printf '%s\n' "$diff" | grep -qE "^-[^-].*$HEAL_ASSERT_RE" \
     && ! _heal_assertions_all_moved "$diff" "$HEAL_ASSERT_RE"; then
    return 0
  fi
  # Removed a test or leg declaration (deleting what a check covers).
  if printf '%s\n' "$diff" | grep -qE '^-[^-].*(\bfunc Test[A-Z]|\bit\(|\btest\(|\bdescribe\(|\bleg\()'; then
    return 0
  fi
  # Added a skip/pending marker (disabling a check without deleting it).
  if printf '%s\n' "$diff" | grep -qE '^\+[^+].*(\.skip\(|\bxit\(|\bxdescribe\(|\bit\.skip|\bdescribe\.skip|\btest\.skip|\bt\.Skip(Now)?\()'; then
    return 0
  fi
  return 1
}

# _heal_touches_product_surface <co> <a> <b> — 0 if a changed file is a product-
# behaviour surface (refusal rule 3). No-op (always 1) when no surface globs are
# declared. A changed path trips the rule only when it matches a surface glob AND
# is neither a test file nor an exempt (fixture/testdata) path.
_heal_touches_product_surface() {
  local co="$1" a="$2" b="$3" f g surfaces exempt is_exempt hit=1 had_noglob=1
  surfaces="${HEAL_PRODUCT_SURFACE_GLOBS:-}"
  [ -n "${surfaces//[[:space:]]/}" ] || return 1
  exempt="${HEAL_PRODUCT_SURFACE_EXEMPT_GLOBS:-}"
  # The globs are `case` patterns, never paths — but `for g in $surfaces`
  # word-splits AND pathname-expands, so `internal/*` would glob against the
  # cwd (e.g. a real internal/ dir in the repo the drive runs from) and iterate
  # actual files instead of the literal pattern, so `case` never matches (the
  # rule silently no-ops in exactly the product repos it exists for). Disable
  # pathname expansion around the split; restore the caller's setting.
  case $- in *f*) had_noglob=0 ;; esac
  set -f
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    # Test plumbing is fair game.
    printf '%s' "$f" | grep -qE "$HEAL_TEST_FILE_RE" && continue
    # Fixtures/testdata/stories are fair game.
    is_exempt=false
    for g in $exempt; do
      # shellcheck disable=SC2254
      case "$f" in $g) is_exempt=true; break ;; esac
    done
    [ "$is_exempt" = true ] && continue
    for g in $surfaces; do
      # shellcheck disable=SC2254
      case "$f" in $g) hit=0; break ;; esac
    done
    [ "$hit" = 0 ] && break
  done < <(git -C "$co" diff --name-only "$a..$b" 2>/dev/null)
  [ "$had_noglob" = 0 ] || set +f
  return "$hit"
}

# _heal_touches_vendored_path <co> <a> <b> — 0 (REFUSE) if the diff a..b edits a
# factory-vendored file (a FACTORY_MANIFEST path, as .sandcastle/<p>; ADR 0180)
# that this heal cannot clear. The heal clone (heal.sh's HEAL_CLONE) wires no
# core.hooksPath, so ADR 0287's pre-push drift gate never fires here — this rail
# is the ONLY thing between a hand-edited vendored file and `main` (idss #2177,
# the heal twin of the worker-side #1963/#1964). A vendored edit clears ONLY as a
# genuine re-vendor: it ALSO bumps .sandcastle/FACTORY_REF in the SAME commit AND
# check-harness-drift.sh returns a CLEAN verdict (exit 0) against the new pin. A
# vendored edit with no FACTORY_REF bump returns 0 OFFLINE (the cheap pre-check,
# no network — the common case); a bump whose drift check is NON-clean — CONFIRMED
# drift, a TRANSPORT exit 3, or any other non-zero — also returns 0: a guard that
# could not reach the code it guards is not a clean result (GOTCHAS #30, ADR
# 0287's posture). No manifest path touched, or a clean re-vendor, returns 1
# (ALLOW); a checkout with no FACTORY_MANIFEST (a consumer that vendors nothing)
# returns 1 — nothing to enforce.
_heal_touches_vendored_path() {
  local co="$1" a="$2" b="$3" mf changed p touched=1
  mf="$co/.sandcastle/FACTORY_MANIFEST"
  [ -f "$mf" ] || return 1
  changed="$(git -C "$co" diff --name-only "$a..$b" 2>/dev/null)" || return 1
  [ -n "$changed" ] || return 1
  # Any changed file a FACTORY_MANIFEST path (as .sandcastle/<p>)? Cheap, no
  # network — an ordinary heal touches none and returns here.
  while IFS= read -r p; do
    case "$p" in ''|'#'*) continue ;; esac
    if printf '%s\n' "$changed" | grep -qxF ".sandcastle/$p"; then touched=0; break; fi
  done <"$mf"
  [ "$touched" -eq 0 ] || return 1
  # A vendored file is in this commit. It clears ONLY as a re-vendor: FACTORY_REF
  # bumped in the same commit AND a CLEAN drift verdict. No bump -> refuse offline.
  printf '%s\n' "$changed" | grep -qxF ".sandcastle/FACTORY_REF" || return 0
  local drift="$co/.sandcastle/check-harness-drift.sh"
  [ -f "$drift" ] || return 0
  if ( cd "$co" && bash "$drift" >/dev/null 2>&1 ); then
    return 1   # clean re-vendor — allow
  fi
  return 0      # confirmed drift, or the check faulted (GOTCHAS #30) — refuse
}

# heal_rails <co> <pre_head> — accept HEAD as a healed commit, or reset to
# <pre_head>, name the rule in HEAL_RAIL_REASON, and fail. Rules (all reset +
# fail): exactly 1 commit; ≤3 files; ≤400 changed NON-TEST lines (#1144, raised
# from 200 — phase-5's real fixes were 113–255 lines and the cap kept reverting
# correct heals the swarm then re-landed); never touch the healer's own harness;
# never weaken a check (refusal rule 1); never change a product surface (rule 3).
# The line cap was 60 until 2026-08-28, then 200 (09d2ea0e), now 400. Test files
# (`*_test.*`, `*.test.*`, `*.spec.*`) don't count toward the line cap — counting
# them penalised the disciplined heals. The 3-file cap still bounds blast radius
# (GOTCHAS #101).
HEAL_LINE_CAP="${HEAL_LINE_CAP:-400}"
heal_rails() {
  local co="$1" pre="$2" head files lines
  HEAL_RAIL_REASON=""; HEAL_RAIL_SWARMABLE=""
  head="$(git -C "$co" rev-parse HEAD)"
  if [ "$head" = "$pre" ]; then
    HEAL_RAIL_REASON="no commit"; HEAL_RAIL_SWARMABLE=false
    echo "healer: claimed healed but committed nothing"
    return 1
  fi
  if [ "$(git -C "$co" rev-list --count "$pre..$head")" -gt 1 ]; then
    HEAL_RAIL_REASON="multiple commits"; HEAL_RAIL_SWARMABLE=false
    echo "healer: multiple commits — reverting"
    git -C "$co" reset --hard "$pre" >/dev/null
    return 1
  fi
  # Self-modification of the harness that judges the heal — a hard refusal.
  if git -C "$co" diff --name-only "$pre..$head" \
      | grep -qE '^\.sandcastle/rehearsal-|^\.forgejo/workflows/'; then
    HEAL_RAIL_REASON="self-modification"; HEAL_RAIL_SWARMABLE=false
    echo "healer: self-modification attempt — reverting"
    git -C "$co" reset --hard "$pre" >/dev/null
    return 1
  fi
  # Vendored-path rail (#2177): never land a drifted factory-vendored file (ADR
  # 0180). The heal clone wires no core.hooksPath, so ADR 0287's pre-push drift
  # gate never runs here — a hand-edited vendored file would ride straight onto
  # main and red the seam drift stage (the heal twin of #1963/#1964, witnessed by
  # #2177's baa7f598). A manifest-path edit is allowed ONLY as a genuine re-vendor
  # (FACTORY_REF bumped + a CLEAN drift verdict); anything else resets. A heal
  # cannot author a factory-owned file: land the fix in Matou/dev-factory and file
  # a re-vendor ticket.
  if _heal_touches_vendored_path "$co" "$pre" "$head"; then
    HEAL_RAIL_REASON="vendored-path edit"; HEAL_RAIL_SWARMABLE=false
    echo "healer: fix edits a factory-vendored file (ADR 0180) without a verified re-vendor — land it in dev-factory and file a re-vendor ticket; reverting"
    git -C "$co" reset --hard "$pre" >/dev/null
    return 1
  fi
  # Refusal rule 1: never weaken what a check proves (assertion/leg/skip).
  if _heal_weakens_check "$co" "$pre" "$head"; then
    HEAL_RAIL_REASON="assertion rule"; HEAL_RAIL_SWARMABLE=false
    echo "healer: fix would weaken a check (assertion/leg/skip) — reverting and filing"
    git -C "$co" reset --hard "$pre" >/dev/null
    return 1
  fi
  # Refusal rule 3: never change a product-behaviour surface — UNLESS the fast
  # lane is armed (#1270, Ben ruled 2026-09-06). The fast lane is the healer's
  # CONFIDENT, TWO-WAY, product-touching build: rule 3 is exactly the blanket
  # refusal it lifts (a confident two-way product fix is what the lane exists to
  # land). Its compensating controls are the healer's own judgment (confident +
  # two-way, in the verdict) and the close-report gate the fix is closed through
  # — NOT this path-glob refusal. Every OTHER rail below still binds, and the
  # masking-pressure guard the ruling insisted on lives in rule 1 (never weaken a
  # check), one branch up, which the fast lane does NOT relax.
  if [ "${HEAL_ALLOW_PRODUCT_SURFACE:-}" != 1 ] && _heal_touches_product_surface "$co" "$pre" "$head"; then
    HEAL_RAIL_REASON="product-behaviour surface"; HEAL_RAIL_SWARMABLE=false
    echo "healer: fix touches a product-behaviour surface — reverting and filing"
    git -C "$co" reset --hard "$pre" >/dev/null
    return 1
  fi
  files="$(git -C "$co" diff --name-only "$pre..$head" | grep -c . || true)"
  lines="$(git -C "$co" diff --numstat "$pre..$head" \
    | grep -vE '(_test\.[A-Za-z]+|\.test\.[A-Za-z]+|\.spec\.[A-Za-z]+)$' \
    | awk '{s+=$1+$2} END{print s+0}')"
  if [ "$files" -gt 3 ]; then
    HEAL_RAIL_REASON="3-file cap"; HEAL_RAIL_SWARMABLE=true
    echo "healer: diff cap breach ($files files; cap 3) — reverting"
    git -C "$co" reset --hard "$pre" >/dev/null
    return 1
  fi
  if [ "$lines" -gt "$HEAL_LINE_CAP" ]; then
    HEAL_RAIL_REASON="line cap (>$HEAL_LINE_CAP non-test lines)"; HEAL_RAIL_SWARMABLE=true
    echo "healer: diff cap breach ($lines non-test lines; cap $HEAL_LINE_CAP) — reverting"
    git -C "$co" reset --hard "$pre" >/dev/null
    return 1
  fi
  return 0
}

# fast_lane_rails <co> <pre_head> — the fast lane's rails (#1270). Identical to
# heal_rails EXCEPT refusal rule 3 (product-behaviour surface) is lifted: the
# fast lane exists to land a confident, two-way product fix, so a product-surface
# change is its bread and butter, not a refusal. Every OTHER rail still binds —
# exactly one commit, ≤3 files, ≤HEAL_LINE_CAP non-test lines ("the fast lane
# keeps the healer cap", Ben 2026-09-06), no self-modification, and above all
# rule 1 (never weaken an assertion / delete a test / add a skip): that is the
# masking-pressure backstop the ruling turned on the fast lane, so it is NOT
# relaxed. A breach resets to <pre_head> and fails exactly as heal_rails does,
# naming the rule in HEAL_RAIL_REASON — the caller then falls back to today's
# file-and-wait path (an over-cap-but-mechanical fix is swarm work; a weakened
# check needs a ruling).
fast_lane_rails() { HEAL_ALLOW_PRODUCT_SURFACE=1 heal_rails "$@"; }

# heal_push <co> <pre_head> <run_dir> — land the healer's single commit on
# origin/main even when main advanced under us (a concurrent operator or swarm
# push): fetch + rebase onto origin/main, re-run the rails against the replayed
# commit, then push; retry once if a further push lands during our rebase. A
# rebase conflict, a post-rebase cap/self-mod breach, a push still refused after
# the retry, or a commit that never reaches the remote all reset to <pre_head>
# and fail (the caller files). On success the healed commit is verified present
# on origin/main (spec rail 4). Without this a correct heal is silently lost to a
# non-fast-forward whenever main moves under the session — it lost three correct
# heals on 2026-08-11/12 (#460).
heal_push() {
  local co="$1" pre="$2" run_dir="$3" attempt base head errlog
  errlog="$run_dir/logs/healer-claude.err"
  for attempt in 1 2; do
    git_net -C "$co" fetch -q origin main >>"$errlog" 2>&1 || true
    if ! git -C "$co" rebase origin/main >>"$errlog" 2>&1; then
      git -C "$co" rebase --abort >/dev/null 2>&1 || true
      echo "healer: rebase onto origin/main conflicted — reverting and filing"
      git -C "$co" reset --hard "$pre" >/dev/null 2>&1 || true
      return 1
    fi
    # The commit is now replayed atop origin/main, so re-validate it against its
    # NEW parent (HEAD~1) — not the stale pre_head, which would fold main's
    # advance into the diff and false-breach the cap. On breach heal_rails
    # resets to that parent (origin/main's tip), discarding only the heal.
    base="$(git -C "$co" rev-parse HEAD~1)"
    if ! heal_rails "$co" "$base"; then
      git -C "$co" reset --hard "$pre" >/dev/null 2>&1 || true
      return 1
    fi
    if git_net -C "$co" push origin HEAD:main >>"$errlog" 2>&1; then
      head="$(git -C "$co" rev-parse HEAD)"
      if git_net -C "$co" ls-remote origin main 2>/dev/null | grep -q "^$head"; then
        return 0
      fi
      echo "healer: push reported ok but commit absent from origin/main — reverting and filing"
      git -C "$co" reset --hard "$pre" >/dev/null 2>&1 || true
      return 1
    fi
    echo "healer: push refused (attempt $attempt) — re-fetching and rebasing"
  done
  echo "healer: push still refused after rebase retry — reverting and filing"
  git -C "$co" reset --hard "$pre" >/dev/null 2>&1 || true
  return 1
}

# scrub_commit_message <co> — amend HEAD's message: Forgejo auto-close keywords
# become "advances #N" (the hazard has fired twice: even DESCRIBING a close
# closes), and the "rehearsal healer: " prefix is enforced.
#
# The healer works in a throwaway clone (heal.sh's HEAL_CLONE) that does NOT wire
# core.hooksPath, so the prepare-commit-msg hook never fires on this amend —
# stamp the Factory-Account trailer (#223) here instead, by the same
# interpret-trailers incantation the hook uses, so the healer's commit carries
# the account attribution every other swarm_git_identity caller's does.
# Conditional on a non-empty fingerprint (claude_select_token exported it before
# the heal ran): a token-less run leaves the message byte-identical to pre-#223.
scrub_commit_message() {
  local co="$1" msg fp
  msg="$(git -C "$co" log -1 --pretty=%B)"
  if grep -qiE '\b(close[sd]?|fix(e[sd])?|resolve[sd]?)[[:space:]]*#[0-9]+' <<<"$msg"; then
    msg="$(sed -E 's/\b([Cc]lose[sd]?|[Ff]ix(e[sd])?|[Rr]esolve[sd]?)[[:space:]]*#/advances #/g' <<<"$msg")"
  fi
  case "$msg" in
    "rehearsal healer: "*) ;;
    *) msg="rehearsal healer: $msg" ;;
  esac
  # The hook stamps the trailer with `git interpret-trailers`, but scrub's
  # message ALWAYS carries the "rehearsal healer: " prefix — and a `word: value`
  # subject line is parsed by interpret-trailers AS a trailer, so it would append
  # the fingerprint into that same paragraph with no separating blank line and
  # then fail to recognise it on the next amend, duplicating it. So stamp it by
  # hand here: a grep guard for idempotency and an explicit blank line so the
  # trailer is its own final paragraph. Same end result, robust to the prefix.
  fp="${CLAUDE_ACCOUNT_FP:-}"
  case "$fp" in ''|*[!0-9a-f]*) ;; *)
    grep -qi '^Factory-Account:' <<<"$msg" || msg="$msg

Factory-Account: $fp" ;;
  esac
  git -C "$co" commit --amend -qm "$msg"
}

# Consecutive MECHANICAL failure counter per FAULT (gate/cap rejects only —
# judgment declines never count). Two force filing (spec rail 6). The key is
# the caller's choice: the reporter passes a leg+error fault key, NOT the
# leg-keyed incident signature — on 2026-08-28 two cap breaches on two
# unrelated `join` faults (#936, #937) locked the whole leg out, so #938 and
# #939 were filed without a heal attempt, and the lock never expired.
_heal_fail_file() { echo "${REHEARSAL_STATE:?REHEARSAL_STATE unset}/heal-fail-$1"; }
heal_fail_count() { local f; f="$(_heal_fail_file "$1")"; [ -f "$f" ] && cat "$f" || echo 0; }
heal_fail_mark()  { local f; f="$(_heal_fail_file "$1")"; echo "$(( $(heal_fail_count "$1") + 1 ))" > "$f"; }
heal_fail_clear() { rm -f "$(_heal_fail_file "$1")"; }

# LOOP-GUARD (#1144 rail-6 lockout semantics): a fault that was HEALED on a prior
# drive and reds again is a failed heal — the second red for one signature goes
# straight to ticket-on-refusal, never a second heal attempt (no heal loops). A
# successful heal marks its fault here; the next drive's try_heal refuses to heal
# a marked fault and files instead. Keyed on the same leg::error fault key as the
# mechanical counter. Distinct from heal_fail_* (which counts RAILS rejections,
# not landed-then-reredded heals), so the two never confuse each other.
_heal_healed_file() { echo "${REHEARSAL_STATE:?REHEARSAL_STATE unset}/heal-healed-$1"; }
heal_healed_count() { local f; f="$(_heal_healed_file "$1")"; [ -f "$f" ] && cat "$f" || echo 0; }
heal_healed_mark()  { local f; f="$(_heal_healed_file "$1")"; echo "$(( $(heal_healed_count "$1") + 1 ))" > "$f"; }
heal_healed_clear() { rm -f "$(_heal_healed_file "$1")"; }
