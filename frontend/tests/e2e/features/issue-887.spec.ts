import { test, expect, Page } from './fixtures';

// Feature (#887): recovering an identity INSIDE the running app now runs the
// first-steward space-creation fallback (#534, useSpaceFallback) as part of the
// Welcome recovery checks — before the community-space check — so that a
// steward recovering against a newly founded gateway whose descriptor names no
// space IDs yet (`spaces=false`) creates and records the spaces and reaches the
// dashboard in ONE run, instead of stalling at "No community space found — your
// backend may need reconfiguration" until the app is closed and reopened.
//
// It also re-words the failure: when the descriptor names no spaces, a steward
// is told creating them didn't finish (not "reconfigure your backend"), and a
// non-steward is told to wait for a steward.
//
// This e2e runs against the fixture test env, whose community space is
// reachable. The recover flow (the fixture accounts log in via "recover
// identity") therefore exercises the new fallback invocation on a reachable
// community: whatever the descriptor's posture (spaces recorded, or a
// content-layer-with-no-IDs coa-shared document), the fallback must NOT
// pre-empt the community-space check — the check passes and the wallet reaches
// the dashboard exactly as before. This is the no-regression half of the fix
// (the one the review flagged: a non-steward whose space is reachable must not
// dead-end on "wait for a steward"). The spaces=false branches (the steward's
// one-run create→dashboard, the non-steward "wait for a steward" message on an
// UNREACHABLE space, and the reworded steward-didn't-finish message) are pinned
// by the Vitest unit suite (tests/scripts/welcome-overlay-space-fallback.test.ts),
// which simulates a content-layer-present / no-spaces descriptor with the access
// check failing; a live proof needs a mid-founding idss gateway (idss #2600) and
// is noted as live verification in the PR.

async function enterCommunity(page: Page) {
  await page
    .getByRole('button', { name: /enter community/i })
    .click({ timeout: 15_000 })
    .catch(() => {});
}

test.describe('recover runs the first-steward space fallback in the welcome checks (#887)', () => {
  test('recovering a member reaches the dashboard in one run, with no backend-reconfiguration fault', async ({
    memberPage,
    snap,
  }) => {
    test.setTimeout(120_000);

    // The memberPage fixture recovers the identity via mnemonic; that path runs
    // the welcome overlay's recovery checks, which now invoke the shared space
    // fallback before the community-space check. On the fixture org (spaces
    // already recorded) the fallback is a no-op and the checks pass through to
    // the dashboard.
    await enterCommunity(memberPage);
    await expect(memberPage).toHaveURL(/#\/dashboard/, { timeout: 20_000 });

    // The misleading failure this issue removed must NOT appear — the recover
    // flow completed in one run.
    await expect(
      memberPage.getByText(/backend may need reconfiguration/i),
    ).toHaveCount(0);
    await expect(
      memberPage.getByText(/wait for a steward/i),
    ).toHaveCount(0);

    await snap(memberPage, 'recover-member-reaches-dashboard');
  });

  test('a recovering steward (admin) likewise reaches the dashboard in one run', async ({
    adminPage,
    snap,
  }) => {
    test.setTimeout(120_000);

    await enterCommunity(adminPage);
    await expect(adminPage).toHaveURL(/#\/dashboard/, { timeout: 20_000 });
    await expect(
      adminPage.getByText(/backend may need reconfiguration/i),
    ).toHaveCount(0);

    await snap(adminPage, 'recover-steward-reaches-dashboard');
  });
});
