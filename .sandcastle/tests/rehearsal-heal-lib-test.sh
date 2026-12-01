#!/usr/bin/env bash
# Offline unit test for the healer's rails: diff cap, self-mod guard, single-
# commit rule, the three #1144 refusal rules (weaken-a-check / line cap /
# product-behaviour surface), close-keyword scrub, mechanical-failure counter,
# and the loop-guard marks. Real throwaway git repos, no shims.
# Run: bash .sandcastle/tests/rehearsal-heal-lib-test.sh
set -euo pipefail
# #277: neutralise any ambient account fingerprint so the no-fingerprint scrub
# scenario (8) exercises the fp-LESS path on every host, not just those where
# CLAUDE_ACCOUNT_FP happens to be unset. Matches the #227 hermeticity sweep.
unset CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN_B CLAUDE_TOKEN_PRIMARY CLAUDE_ACCOUNT_FP 2>/dev/null || true
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$here/../rehearsal-heal-lib.sh"
fail() { echo "FAIL: $1" >&2; exit 1; }
pass=0
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
export REHEARSAL_STATE="$tmp/state"; mkdir -p "$REHEARSAL_STATE"

# #403: a scoped `timeout` shim records every `timeout … <cmd>` then runs the
# wrapped command transparently. git_net is the ONLY caller that runs a git
# network op as `timeout … git …`, so TIMEOUT_LOG carrying heal_push's
# `git … push origin HEAD:main` PROVES it went through git_net (the test's own
# bare `git push` helpers never touch `timeout`, so they stay out of the log).
mkdir -p "$tmp/netbin"
cat > "$tmp/netbin/timeout" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${TIMEOUT_LOG:-/dev/null}"
while [ $# -gt 0 ]; do case "$1" in -*) shift ;; *) break ;; esac; done
shift   # the DURATION
exec "$@"
SH
chmod +x "$tmp/netbin/timeout"
export PATH="$tmp/netbin:$PATH"
export TIMEOUT_LOG="$tmp/timeout.log"; : > "$TIMEOUT_LOG"

mkco() { # mkco <dir> — a checkout with one baseline commit; echoes pre_head
  git init -q "$1"; cd "$1"
  git config user.email t@t; git config user.name t
  echo base > base.txt; mkdir -p .sandcastle .forgejo/workflows
  echo x > .sandcastle/rehearsal-report.sh; echo y > .forgejo/workflows/ci.yml
  git add -A; git commit -qm base; git rev-parse HEAD; cd - >/dev/null
}

# 1: small clean commit passes the rails
co="$tmp/co1"; pre="$(mkco "$co")"
( cd "$co" && sed -i s/base/fixed/ base.txt && git commit -aqm "rehearsal healer: tiny fix (sig1)" )
heal_rails "$co" "$pre" || fail "small commit rejected"
[ "$(git -C "$co" rev-parse HEAD)" != "$pre" ] || fail "commit lost"
pass=$((pass+1))

# 2: >3 files → breach + reset, reason names the file cap
co="$tmp/co2"; pre="$(mkco "$co")"
( cd "$co" && for i in 1 2 3 4; do echo $i > "f$i.txt"; done && git add -A && git commit -qm "rehearsal healer: wide" )
heal_rails "$co" "$pre" && fail "4-file commit passed"
[ "$(git -C "$co" rev-parse HEAD)" = "$pre" ] || fail "no reset after file-cap breach"
[ "$HEAL_RAIL_REASON" = "3-file cap" ] || fail "file-cap reason wrong: $HEAL_RAIL_REASON"
[ "$HEAL_RAIL_SWARMABLE" = "true" ] || fail "file-cap should be swarmable"
pass=$((pass+1))

# 3: >400 changed non-test lines → breach + reset (#1144 cap raised 200→400)
co="$tmp/co3"; pre="$(mkco "$co")"
( cd "$co" && seq 1 410 > big.txt && git add -A && git commit -qm "rehearsal healer: long" )
heal_rails "$co" "$pre" && fail "410-line commit passed"
[ "$(git -C "$co" rev-parse HEAD)" = "$pre" ] || fail "no reset after line-cap breach"
case "$HEAL_RAIL_REASON" in *"line cap"*) ;; *) fail "line-cap reason wrong: $HEAL_RAIL_REASON" ;; esac
[ "$HEAL_RAIL_SWARMABLE" = "true" ] || fail "line-cap should be swarmable"
pass=$((pass+1))

# 3b: 150 lines (over the old 60/200 caps, under 400) passes
co="$tmp/co3b"; pre="$(mkco "$co")"
( cd "$co" && seq 1 150 > fix.go && git add -A && git commit -qm "rehearsal healer: real fix" )
heal_rails "$co" "$pre" || fail "150-line commit rejected"
pass=$((pass+1))

# 3f: exactly 400 non-test lines passes, 401 breaches (the boundary)
co="$tmp/co3f"; pre="$(mkco "$co")"
( cd "$co" && seq 1 400 > f.go && git add -A && git commit -qm "rehearsal healer: at the cap" )
heal_rails "$co" "$pre" || fail "400-line commit rejected (off-by-one?)"
co="$tmp/co3g"; pre="$(mkco "$co")"
( cd "$co" && seq 1 401 > f.go && git add -A && git commit -qm "rehearsal healer: one over" )
heal_rails "$co" "$pre" && fail "401-line commit passed (off-by-one?)"
pass=$((pass+1))

# 3c: test files don't count toward the line cap: 20 fix lines + 300 lines of
#     _test.go / .test.ts / .spec.ts pass; 410 lines in a non-test file breach
co="$tmp/co3c"; pre="$(mkco "$co")"
( cd "$co" && seq 1 20 > fix.go && seq 1 150 > fix_test.go && seq 1 150 > fix.test.ts \
  && git add -A && git commit -qm "rehearsal healer: fix with tests" )
heal_rails "$co" "$pre" || fail "fix+tests (20 non-test lines) rejected"
co="$tmp/co3d"; pre="$(mkco "$co")"
( cd "$co" && seq 1 20 > fix.go && seq 1 410 > fix2.go && seq 1 150 > fix.spec.ts \
  && git add -A && git commit -qm "rehearsal healer: fix without tests" )
heal_rails "$co" "$pre" && fail "430 non-test lines + spec passed (spec exclusion miscounted?)"
co="$tmp/co3e"; pre="$(mkco "$co")"
( cd "$co" && seq 1 410 > helper.go && seq 1 5 > a.spec.ts \
  && git add -A && git commit -qm "rehearsal healer: big non-test" )
heal_rails "$co" "$pre" && fail "410 non-test lines passed"
[ "$(git -C "$co" rev-parse HEAD)" = "$pre" ] || fail "no reset after non-test line-cap breach"
pass=$((pass+1))

# --- #1144 refusal rule 1: never weaken what a check proves ------------------
mkfixture() { # mkfixture <dir> <path> <baseline-content> — echoes pre_head
  git init -q "$1"; ( cd "$1"; git config user.email t@t; git config user.name t
    mkdir -p "$(dirname "$2")"; printf '%s\n' "$3" > "$2"; git add -A; git commit -qm base )
  git -C "$1" rev-parse HEAD
}

# R1a: rewriting an expect(...) line refuses with the assertion reason, no commit kept
co="$tmp/coR1a"; pre="$(mkfixture "$co" "foo.test.ts" "expect(total).toBe(3)")"
( cd "$co" && printf 'expect(total).toBe(999)\n' > foo.test.ts && git commit -aqm "rehearsal healer: relax expect (sigR1)" )
heal_rails "$co" "$pre" && fail "assertion-weakening passed"
[ "$HEAL_RAIL_REASON" = "assertion rule" ] || fail "reason not assertion rule: $HEAL_RAIL_REASON"
[ "$HEAL_RAIL_SWARMABLE" = "false" ] || fail "assertion refusal should not be swarmable"
[ "$(git -C "$co" rev-parse HEAD)" = "$pre" ] || fail "no reset after assertion breach"
pass=$((pass+1))

# R1b: deleting a Go test declaration refuses
co="$tmp/coR1b"; pre="$(mkfixture "$co" "x_test.go" "func TestThing(t *testing.T) { t.Fatal(\"x\") }")"
( cd "$co" && printf '// gone\n' > x_test.go && git commit -aqm "rehearsal healer: drop test (sigR1b)" )
heal_rails "$co" "$pre" && fail "deleting a test passed"
[ "$HEAL_RAIL_REASON" = "assertion rule" ] || fail "reason not assertion rule (deleted test): $HEAL_RAIL_REASON"
pass=$((pass+1))

# R1c: adding a .skip marker refuses
co="$tmp/coR1c"; pre="$(mkfixture "$co" "y.test.ts" "it('runs', () => {})")"
( cd "$co" && printf "it.skip('runs', () => {})\n" > y.test.ts && git commit -aqm "rehearsal healer: skip it (sigR1c)" )
heal_rails "$co" "$pre" && fail "adding a skip passed"
[ "$HEAL_RAIL_REASON" = "assertion rule" ] || fail "reason not assertion rule (skip): $HEAL_RAIL_REASON"
pass=$((pass+1))

# R1d: a selector-drift heal (edits a locator/action line, NOT an expect line)
#      PASSES — the healer's bread-and-butter mechanical fix stays in-lane
co="$tmp/coR1d"; pre="$(mkfixture "$co" "journey.spec.ts" "await page.getByRole('button', { name: 'Old' }).click()")"
( cd "$co" && printf "await page.getByRole('button', { name: 'New' }).click()\n" > journey.spec.ts \
  && git commit -aqm "rehearsal healer: selector drift (sigR1d)" )
heal_rails "$co" "$pre" || fail "selector-drift heal was refused (rule too broad)"
[ "$(git -C "$co" rev-parse HEAD)" != "$pre" ] || fail "selector-drift heal reset"
pass=$((pass+1))

# R1e: a MOVED assertion (#1501) — the SAME expect(...) line removed at one place
#      and re-added byte-for-byte (modulo indentation) elsewhere in the one diff
#      PASSES. Nothing the check proves changed; only WHERE it runs did (fire 1
#      of #1491: the read-back pulled below the Continue that persists it).
co="$tmp/coR1e"; git init -q "$co"
( cd "$co"; git config user.email t@t; git config user.name t
  printf 'expect(count).toBe(1)\nsave()\n' > journey.spec.ts; git add -A; git commit -qm base )
pre="$(git -C "$co" rev-parse HEAD)"
( cd "$co" && printf 'save()\n  expect(count).toBe(1)\n' > journey.spec.ts \
  && git commit -aqm "rehearsal healer: move the read-back below the save (sigR1e)" )
heal_rails "$co" "$pre" || fail "a MOVED assertion (verbatim, re-indented) was refused as a weakened check (#1501)"
[ "$(git -C "$co" rev-parse HEAD)" != "$pre" ] || fail "moved-assertion heal was reset"
pass=$((pass+1))

# R1f: a diff that moves ONE assertion verbatim but CHANGES another's value (no
#      verbatim twin) STILL refuses — the #1501 exemption must not become a mask
#      for smuggling a weakened check in alongside a genuine move.
co="$tmp/coR1f"; git init -q "$co"
( cd "$co"; git config user.email t@t; git config user.name t
  printf 'expect(a).toBe(1)\nexpect(b).toBe(2)\n' > journey.spec.ts; git add -A; git commit -qm base )
pre="$(git -C "$co" rev-parse HEAD)"
( cd "$co" && printf 'gap()\nexpect(a).toBe(1)\nexpect(b).toBe(3)\n' > journey.spec.ts \
  && git commit -aqm "rehearsal healer: move one, weaken another (sigR1f)" )
heal_rails "$co" "$pre" && fail "a diff that moves one assertion but WEAKENS another passed (#1501 mask too broad)"
[ "$HEAL_RAIL_REASON" = "assertion rule" ] || fail "reason not assertion rule (mixed move+weaken): $HEAL_RAIL_REASON"
[ "$(git -C "$co" rev-parse HEAD)" = "$pre" ] || fail "no reset after mixed move+weaken breach"
pass=$((pass+1))

# --- #1144 refusal rule 3: never change a product-behaviour surface ----------

# Run the product-surface checks from a cwd that HAS real internal/ and app/src
# dirs: an unquoted `for g in $surfaces` pathname-expands, so `internal/*` would
# iterate real files instead of the literal pattern and `case` would never match
# — the idss regression where the rule silently no-opped. heal_rails uses
# absolute paths, so cwd only steers the glob; the noglob guard must hold here.
mkdir -p "$tmp/decoy/internal" "$tmp/decoy/app/src"
echo x > "$tmp/decoy/internal/plant.go"; echo y > "$tmp/decoy/app/src/plant.ts"
cd "$tmp/decoy"
# R3a: with surface globs declared, a changed internal/ file refuses
co="$tmp/coR3a"; pre="$(mkco "$co")"
( cd "$co" && mkdir -p internal && echo 'behaviour' > internal/foo.go && git add -A && git commit -qm "rehearsal healer: surface" )
export HEAL_PRODUCT_SURFACE_GLOBS='internal/* app/src/*'
heal_rails "$co" "$pre" && fail "product-surface change passed"
[ "$HEAL_RAIL_REASON" = "product-behaviour surface" ] || fail "reason not product surface: $HEAL_RAIL_REASON"
[ "$HEAL_RAIL_SWARMABLE" = "false" ] || fail "product-surface refusal should not be swarmable"
[ "$(git -C "$co" rev-parse HEAD)" = "$pre" ] || fail "no reset after product-surface breach"
pass=$((pass+1))

# R3b: a test file under a surface dir is fair game (passes)
co="$tmp/coR3b"; pre="$(mkco "$co")"
( cd "$co" && mkdir -p internal && echo 'code' > internal/foo_test.go && git add -A && git commit -qm "rehearsal healer: internal test" )
heal_rails "$co" "$pre" || fail "internal test file refused as a surface"
unset HEAL_PRODUCT_SURFACE_GLOBS
pass=$((pass+1))

# R3c: a non-surface path (scripts/) passes even with globs declared
co="$tmp/coR3c"; pre="$(mkco "$co")"
( cd "$co" && mkdir -p scripts && echo 'plumbing' > scripts/x.sh && git add -A && git commit -qm "rehearsal healer: script" )
export HEAL_PRODUCT_SURFACE_GLOBS='internal/* app/src/*'
heal_rails "$co" "$pre" || fail "scripts/ change refused as a surface"
unset HEAL_PRODUCT_SURFACE_GLOBS
pass=$((pass+1))

# R3d: NO globs declared (factory default) → the rule is a no-op, internal/ passes
co="$tmp/coR3d"; pre="$(mkco "$co")"
( cd "$co" && mkdir -p internal && echo 'behaviour' > internal/foo.go && git add -A && git commit -qm "rehearsal healer: surface no globs" )
heal_rails "$co" "$pre" || fail "internal/ refused with no surface globs declared (rule not a no-op)"
pass=$((pass+1))

# --- #1270 fast lane: rule 3 (product surface) is LIFTED, every other rail binds
# The fast lane is the healer's confident two-way product build; it keeps the
# cap and the never-weaken-a-check rule but MAY touch a product surface.
export HEAL_PRODUCT_SURFACE_GLOBS='internal/* app/src/*'
# FL1: a product-surface change that heal_rails REFUSES (proved in R3a) passes
# fast_lane_rails and is NOT reset (the commit stands, ready to push+close).
co="$tmp/coFL1"; pre="$(mkco "$co")"
( cd "$co" && mkdir -p internal && echo 'orderedOneshot()' > internal/archive.go && git add -A && git commit -qm "rehearsal healer: gate the archive oneshot" )
fast_lane_rails "$co" "$pre" || fail "fast_lane_rails must ALLOW a product-surface fix (#1270)"
[ "$(git -C "$co" rev-parse HEAD)" != "$pre" ] || fail "fast lane reset a clean product-surface commit"
pass=$((pass+1))

# FL2: the cap STILL binds on the fast lane (over-cap → refuse, swarmable)
co="$tmp/coFL2"; pre="$(mkco "$co")"
( cd "$co" && mkdir -p internal && { for i in $(seq 1 "$((HEAL_LINE_CAP + 10))"); do echo "line $i"; done; } > internal/big.go && git add -A && git commit -qm "rehearsal healer: over-cap product fix" )
fast_lane_rails "$co" "$pre" && fail "fast lane must keep the line cap (#1270)"
[ "$HEAL_RAIL_SWARMABLE" = "true" ] || fail "an over-cap fast-lane fix is swarm work: $HEAL_RAIL_SWARMABLE"
[ "$(git -C "$co" rev-parse HEAD)" = "$pre" ] || fail "no reset after fast-lane cap breach"
pass=$((pass+1))

# FL3: rule 1 (weaken a check) STILL binds on the fast lane — the masking-
# pressure guard the ruling insisted on is NOT relaxed
co="$tmp/coFL3"; pre="$(mkco "$co")"
( cd "$co" && printf 'expect(count).toBe(1)\n' > journey.spec.ts && git add -A && git commit -qm base2 )
pre="$(git -C "$co" rev-parse HEAD)"
( cd "$co" && sed -i 's/toBe(1)/toBe(2)/' journey.spec.ts && git commit -aqm "rehearsal healer: relax the assertion via the fast lane" )
fast_lane_rails "$co" "$pre" && fail "fast lane must STILL refuse a weakened assertion (#1270 rule 1 stays)"
[ "$HEAL_RAIL_REASON" = "assertion rule" ] || fail "fast-lane assertion refusal reason wrong: $HEAL_RAIL_REASON"
[ "$(git -C "$co" rev-parse HEAD)" = "$pre" ] || fail "no reset after fast-lane assertion breach"
pass=$((pass+1))

# FL4: the 3-file cap STILL binds on the fast lane
co="$tmp/coFL4"; pre="$(mkco "$co")"
( cd "$co" && mkdir -p internal && for i in 1 2 3 4; do echo x > "internal/f$i.go"; done && git add -A && git commit -qm "rehearsal healer: four product files" )
fast_lane_rails "$co" "$pre" && fail "fast lane must keep the 3-file cap"
[ "$HEAL_RAIL_REASON" = "3-file cap" ] || fail "fast-lane file-cap reason wrong: $HEAL_RAIL_REASON"
pass=$((pass+1))

# FL5: self-modification STILL refused on the fast lane
co="$tmp/coFL5"; pre="$(mkco "$co")"
( cd "$co" && echo hacked >> .sandcastle/rehearsal-report.sh && git commit -aqm "rehearsal healer: sly via fast lane" )
fast_lane_rails "$co" "$pre" && fail "fast lane must STILL refuse self-modification"
pass=$((pass+1))
unset HEAL_PRODUCT_SURFACE_GLOBS

cd "$tmp"
# 4: touching .sandcastle/rehearsal-* → breach + reset (self-mod guard)
co="$tmp/co4"; pre="$(mkco "$co")"
( cd "$co" && echo hacked >> .sandcastle/rehearsal-report.sh && git commit -aqm "rehearsal healer: sly" )
heal_rails "$co" "$pre" && fail "self-mod passed"
[ "$(git -C "$co" rev-parse HEAD)" = "$pre" ] || fail "no reset after self-mod"
[ "$HEAL_RAIL_REASON" = "self-modification" ] || fail "self-mod reason wrong: $HEAL_RAIL_REASON"
pass=$((pass+1))

# 5: touching .forgejo/workflows/ → breach + reset
co="$tmp/co5"; pre="$(mkco "$co")"
( cd "$co" && echo hacked >> .forgejo/workflows/ci.yml && git commit -aqm "rehearsal healer: wf" )
heal_rails "$co" "$pre" && fail "workflow edit passed"
pass=$((pass+1))

# --- #2177: the FACTORY_MANIFEST rail — a heal must not land a drifted vendored
#     file. The heal clone wires no core.hooksPath, so ADR 0287's pre-push drift
#     gate never fires; this rail is the only thing between a hand-edited
#     vendored file and main (the heal twin of #1963/#1964, which #2177 witnessed
#     landing: baa7f598). A manifest-path edit lands ONLY as a genuine re-vendor:
#     FACTORY_REF bumped in the SAME commit AND a CLEAN drift verdict (exit 0).
mkvendorco() { # mkvendorco <dir> <drift-exit> — a checkout with a vendored file,
               # a FACTORY_MANIFEST that lists it, a FACTORY_REF, and a
               # check-harness-drift.sh STUB that exits <drift-exit>. Echoes pre_head.
  git init -q "$1"; ( cd "$1"; git config user.email t@t; git config user.name t
    mkdir -p .sandcastle
    printf 'vendored v1\n' > .sandcastle/forgejo-lib.sh
    printf 'forgejo-lib.sh\n' > .sandcastle/FACTORY_MANIFEST
    printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n' > .sandcastle/FACTORY_REF
    printf '#!/usr/bin/env bash\nexit %s\n' "$2" > .sandcastle/check-harness-drift.sh
    chmod +x .sandcastle/check-harness-drift.sh
    git add -A; git commit -qm base )
  git -C "$1" rev-parse HEAD
}

# V1 (the pin #2177 asks for): a commit that edits a manifest path with NO
# FACTORY_REF bump is reset + refused OFFLINE — the cheap pre-check fires before
# the network drift check runs (the stub would exit 0, but it is never called).
co="$tmp/coV1"; pre="$(mkvendorco "$co" 0)"
( cd "$co" && printf 'vendored v2 (hand-edited)\n' > .sandcastle/forgejo-lib.sh \
  && git commit -aqm "rehearsal healer: tweak forgejo-lib (sigV1)" )
heal_rails "$co" "$pre" && fail "a vendored-path edit with no FACTORY_REF bump passed"
[ "$HEAL_RAIL_REASON" = "vendored-path edit" ] || fail "V1 reason not vendored-path edit: $HEAL_RAIL_REASON"
[ "$HEAL_RAIL_SWARMABLE" = "false" ] || fail "vendored-path refusal should not be swarmable"
[ "$(git -C "$co" rev-parse HEAD)" = "$pre" ] || fail "no reset after vendored-path breach"
pass=$((pass+1))

# V2: a genuine re-vendor — the vendored file changes AND FACTORY_REF bumps AND
# the drift check returns CLEAN (exit 0) — PASSES, the commit stands.
co="$tmp/coV2"; pre="$(mkvendorco "$co" 0)"
( cd "$co" && printf 'vendored v2\n' > .sandcastle/forgejo-lib.sh \
  && printf 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n' > .sandcastle/FACTORY_REF \
  && git commit -aqm "rehearsal healer: re-vendor (sigV2)" )
heal_rails "$co" "$pre" || fail "a clean re-vendor (FACTORY_REF bumped + drift clean) was refused"
[ "$(git -C "$co" rev-parse HEAD)" != "$pre" ] || fail "clean re-vendor was reset"
pass=$((pass+1))

# V3: a FACTORY_REF bump whose drift check is NON-clean still refuses — a
# TRANSPORT exit 3 (or any non-zero) is not a clean result (GOTCHAS #30 / ADR
# 0287), so the edit cannot be cleared and is reset.
co="$tmp/coV3"; pre="$(mkvendorco "$co" 3)"
( cd "$co" && printf 'vendored v2\n' > .sandcastle/forgejo-lib.sh \
  && printf 'cccccccccccccccccccccccccccccccccccccccc\n' > .sandcastle/FACTORY_REF \
  && git commit -aqm "rehearsal healer: re-vendor with drift (sigV3)" )
heal_rails "$co" "$pre" && fail "a vendored edit whose drift check faulted (exit 3) passed"
[ "$HEAL_RAIL_REASON" = "vendored-path edit" ] || fail "V3 reason wrong: $HEAL_RAIL_REASON"
[ "$(git -C "$co" rev-parse HEAD)" = "$pre" ] || fail "no reset after V3 (transport) breach"
pass=$((pass+1))

# V4: a commit that touches NO manifest path is untouched by the rail even with a
# manifest present — the rail never over-fires on an ordinary heal and never runs
# the network drift check (the stub exits 3, so if it WERE run this would refuse).
co="$tmp/coV4"; pre="$(mkvendorco "$co" 3)"
( cd "$co" && printf 'ordinary fix\n' > note.txt \
  && git add -A && git commit -qm "rehearsal healer: ordinary (sigV4)" )
heal_rails "$co" "$pre" || fail "an ordinary heal (no vendored path) was refused by the rail"
[ "$(git -C "$co" rev-parse HEAD)" != "$pre" ] || fail "ordinary heal reset"
pass=$((pass+1))

# 6: two commits → breach + reset
co="$tmp/co6"; pre="$(mkco "$co")"
( cd "$co" && echo a >> base.txt && git commit -aqm "rehearsal healer: one" \
  && echo b >> base.txt && git commit -aqm "rehearsal healer: two" )
heal_rails "$co" "$pre" && fail "two commits passed"
[ "$(git -C "$co" rev-parse HEAD)" = "$pre" ] || fail "no reset after multi-commit"
pass=$((pass+1))

# 7: HEAD == pre_head ("healed" with no commit) → breach, nothing to reset
co="$tmp/co7"; pre="$(mkco "$co")"
heal_rails "$co" "$pre" && fail "no-commit healed passed"
[ "$HEAL_RAIL_REASON" = "no commit" ] || fail "no-commit reason wrong: $HEAL_RAIL_REASON"
pass=$((pass+1))

# 8: scrub rewrites close keywords and enforces the prefix
co="$tmp/co8"; pre="$(mkco "$co")"
( cd "$co" && echo a >> base.txt && git commit -aqm "closes #378 selector fix" )
scrub_commit_message "$co"
msg="$(git -C "$co" log -1 --pretty=%B)"
grep -qi 'closes #378' <<<"$msg" && fail "close keyword survived scrub"
grep -q 'advances #378' <<<"$msg" || fail "keyword not rewritten to advances"
grep -q '^rehearsal healer: ' <<<"$msg" || fail "prefix not enforced"
# #223: with no CLAUDE_ACCOUNT_FP in env, scrub leaves the message byte-identical
# to pre-#223 — no attribution trailer.
grep -q '^Factory-Account:' <<<"$msg" && fail "trailer stamped with no fingerprint set"
pass=$((pass+1))

# 8b: #223 — the healer clone wires no hooksPath, so scrub itself stamps the
# Factory-Account trailer from CLAUDE_ACCOUNT_FP (the account the heal ran on).
co="$tmp/co8b"; pre="$(mkco "$co")"
( cd "$co" && echo a >> base.txt && git commit -aqm "rehearsal healer: fix #379" )
CLAUDE_ACCOUNT_FP=abc123def456 scrub_commit_message "$co"
msg="$(git -C "$co" log -1 --pretty=%B)"
[ "$(grep -c '^Factory-Account: abc123def456' <<<"$msg")" = 1 ] || fail "8b: one Factory-Account trailer with the fingerprint"
grep -q '^rehearsal healer: ' <<<"$msg" || fail "8b: prefix still enforced alongside the trailer"
# Idempotent: a second scrub with the same fp does not duplicate the trailer.
CLAUDE_ACCOUNT_FP=abc123def456 scrub_commit_message "$co"
[ "$(git -C "$co" log -1 --pretty=%B | grep -c '^Factory-Account:')" = 1 ] || fail "8b: trailer duplicated on re-scrub"
pass=$((pass+1))

# 9: mechanical-failure counter: 0 → mark → 1 → mark → 2 → clear → 0
[ "$(heal_fail_count sigX)" = "0" ] || fail "fresh count not 0"
heal_fail_mark sigX; [ "$(heal_fail_count sigX)" = "1" ] || fail "count not 1"
heal_fail_mark sigX; [ "$(heal_fail_count sigX)" = "2" ] || fail "count not 2"
heal_fail_clear sigX; [ "$(heal_fail_count sigX)" = "0" ] || fail "clear failed"
pass=$((pass+1))

# 9b: loop-guard mark (#1144 rail-6): 0 → mark → 1 → clear → 0, and it is a
#     DISTINCT namespace from the mechanical counter (marking one never moves
#     the other)
[ "$(heal_healed_count sigL)" = "0" ] || fail "fresh healed-count not 0"
heal_healed_mark sigL; [ "$(heal_healed_count sigL)" = "1" ] || fail "healed-count not 1"
[ "$(heal_fail_count sigL)" = "0" ] || fail "healed mark leaked into the mechanical counter"
heal_fail_mark sigL; [ "$(heal_healed_count sigL)" = "1" ] || fail "mechanical mark moved the healed counter"
heal_healed_clear sigL; [ "$(heal_healed_count sigL)" = "0" ] || fail "healed clear failed"
pass=$((pass+1))

# --- heal_push (#460): a heal survives a concurrent advance of origin/main ---
mkorigin() { # mkorigin <bare> <work> — bare origin (default branch main) + work clone with a baseline; echoes work HEAD
  git init -q --bare "$1"
  git -C "$1" symbolic-ref HEAD refs/heads/main   # so every clone checks out main, not master
  git clone -q "$1" "$2" 2>/dev/null
  ( cd "$2"; git config user.email t@t; git config user.name t
    echo base > base.txt; git add -A; git commit -qm base; git push -q origin main )
  git -C "$2" rev-parse HEAD
}
advance() { # advance <bare> <edit-cmd> — a second clone lands a commit on origin/main
  git clone -q "$1" "$2" 2>/dev/null
  ( cd "$2"; git config user.email t@t; git config user.name t; eval "$3"
    git commit -aqm "operator: concurrent" >/dev/null 2>&1 || { git add -A && git commit -qm "operator: concurrent"; }
    git push -q origin main )
}

# 10: origin/main advanced (unrelated file) → heal_push rebases and lands
bare="$tmp/o10"; co="$tmp/co10"; pre="$(mkorigin "$bare" "$co")"
advance "$bare" "$tmp/adv10" 'echo advance > advance.txt; git add -A'
( cd "$co" && sed -i s/base/fixed/ base.txt && git commit -aqm "rehearsal healer: tiny (sig10)" )
rd="$tmp/rd10"; mkdir -p "$rd/logs"
: > "$TIMEOUT_LOG"
heal_push "$co" "$pre" "$rd" || fail "heal_push did not land after origin advanced"
# #403: heal_push's fetch + push to origin are BOUNDED — they ran through git_net.
grep -q 'git .*push origin HEAD:main' "$TIMEOUT_LOG" \
  || fail "heal_push's push to origin must go through git_net (#403): $(cat "$TIMEOUT_LOG")"
grep -q 'git .*fetch -q origin main' "$TIMEOUT_LOG" \
  || fail "heal_push's fetch of origin/main must go through git_net (#403): $(cat "$TIMEOUT_LOG")"
healed="$(git -C "$co" rev-parse HEAD)"
git -C "$co" ls-remote origin main | grep -q "^$healed" || fail "healed commit not on origin/main"
git -C "$co" fetch -q origin main
git -C "$co" cat-file -e origin/main:advance.txt 2>/dev/null || fail "concurrent advance lost"
git -C "$co" show origin/main:base.txt | grep -q fixed || fail "heal not applied on origin"
pass=$((pass+1))

# 11: rebase conflict (origin changed the same line) → reset to pre + fail
bare="$tmp/o11"; co="$tmp/co11"; pre="$(mkorigin "$bare" "$co")"
advance "$bare" "$tmp/adv11" 'sed -i s/base/theirs/ base.txt'
( cd "$co" && sed -i s/base/ours/ base.txt && git commit -aqm "rehearsal healer: conflicting (sig11)" )
rd="$tmp/rd11"; mkdir -p "$rd/logs"
heal_push "$co" "$pre" "$rd" && fail "heal_push landed despite a rebase conflict"
[ "$(git -C "$co" rev-parse HEAD)" = "$pre" ] || fail "no reset to pre after rebase conflict"
pass=$((pass+1))

# --- credential-free origin (#195, supersedes rehearsal_heal_authed_url #676) --
# The healer now clones/pushes with a credential-free origin + git-cred-lib's
# token-free helper, never a swarm:$FORGEJO_TOKEN@ URL. rehearsal-heal-lib sources
# git-cred-lib, so git_cred_strip_url / git_cred_export / git_cred_persist are in
# scope here — the helper injects auth at git time, no token on disk or argv.

# 12: the retired credential-INJECTING function is GONE (no token ever in a URL)
! command -v rehearsal_heal_authed_url >/dev/null 2>&1 || fail "rehearsal_heal_authed_url should be removed (#195)"
command -v git_cred_strip_url >/dev/null 2>&1 || fail "rehearsal-heal-lib must source git-cred-lib (git_cred_strip_url in scope)"
pass=$((pass+1))

# 13: a token-bearing git.matou.nz origin is STRIPPED to credential-free — the
# inverse of the old inject: auth now rides the helper, never the URL
got="$(git_cred_strip_url "https://swarm:tok12@git.matou.nz/Matou/idss.git")"
[ "$got" = "https://git.matou.nz/Matou/idss.git" ] || fail "credential not stripped: $got"
pass=$((pass+1))

# 14: a local bare-repo path (the fixtures' shape) and a bare https URL both pass
# through unchanged — the clone / remote set-url call is a no-op on them
got="$(git_cred_strip_url "$tmp/origin.git")"
[ "$got" = "$tmp/origin.git" ] || fail "local path was rewritten: $got"
got="$(git_cred_strip_url "https://git.matou.nz/Matou/idss.git")"
[ "$got" = "https://git.matou.nz/Matou/idss.git" ] || fail "bare https URL was rewritten: $got"
pass=$((pass+1))

echo "OK: $pass cases"
