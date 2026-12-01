import { test, expect } from './fixtures';

// Feature (#862): the recovery welcome checks now run the first steward's
// space-creation fallback (#534) before the "Community space access" check.
//
//   Before: a founder recovering on a fresh install against an IDSS descriptor
//   whose `anysync` block names no space IDs dead-ended on "No community space
//   found — your backend may need reconfiguration". The fallback that creates
//   and records the three spaces only ran on the restart/boot path
//   (boot/keri.ts), so the only workaround was to quit and reopen the app.
//
//   After: runRecoveryChecks (WelcomeOverlayScreen.vue) calls
//   useSpaceFallback().run() before the community-space check. A steward's
//   wallet creates and records the three spaces, the backend identity is re-set
//   with the new IDs, and the check passes without a restart. Every other
//   posture (non-steward, already-recorded, no content layer) is a no-op, so
//   today's behaviour is unchanged. A fallback failure never throws into the
//   checks — the existing failure shows and Retry still works.
//
// Reaching that screen needs a real, previously-recovered identity: the
// recovery checks only run from WelcomeOverlayScreen's post-recovery flow
// (isRecoveryFlow), which fires after RecoveryScreen's
// `identityStore.connect()` — a live signify-ts session against a real KERIA
// agent that already holds the AID for the entered mnemonic. On top of that,
// the AC1 "created" path needs an IDSS descriptor whose `anysync` names no
// spaces AND a wallet holding the steward Membership credential — neither
// producible by the standard org-setup fixtures (which create an org WITH
// spaces). `freshPage` (this spec's only entry point, per the fixtures header:
// "Feature specs never register/login manually") has no such session, so this
// spec drives the UI as far as freshPage reliably allows — splash → "Recover
// identity" → the 12-word RecoveryScreen — mirroring the same boundary
// documented in issue-469.spec.ts.
//
// The behaviour itself is pinned by the unit test
// tests/scripts/welcome-overlay-recovery-fallback.test.ts, which drives
// runRecoveryChecks across all four gated outcomes (steward-creates,
// non-steward-noop, already-recorded-noop, fallback-failure-doesn't-throw).
//
// NEEDS LIVE VERIFICATION: everything from "fill in a real recovered mnemonic
// and click Recover Identity" onward, plus an IDSS descriptor that names no
// spaces and a steward credential — that requires live KERI/any-sync test
// infrastructure neither available to a fixtures-only freshPage spec.
test.describe('issue-862 recovery runs the space-creation fallback', () => {
  test('the recovery flow reaches the 12-word RecoveryScreen (the fallback runs in the checks past this point)', async ({
    freshPage,
    snap,
  }) => {
    const page = freshPage;

    // freshPage doesn't navigate on its own — load the app so the splash renders.
    await page.goto('/');

    // Splash → "Already have an account? Recover identity"
    await expect(page.getByRole('button', { name: /join now/i })).toBeVisible({
      timeout: 30_000,
    });
    await page.getByText(/recover identity/i).click();

    // RecoveryScreen: the 12-word mnemonic entry — the furthest a freshPage-only
    // spec can reliably reach without a live KERIA session. Past the recover
    // click, runRecoveryChecks (and now the #862 space-creation fallback) run.
    await expect(
      page.getByText(/enter your 12-word recovery phrase/i),
    ).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('#word-0')).toBeVisible();
    await expect(page.locator('#word-11')).toBeVisible();
    await expect(
      page.getByRole('button', { name: /recover identity/i }),
    ).toBeVisible();

    await snap(page, 'recovery-screen');
  });
});
