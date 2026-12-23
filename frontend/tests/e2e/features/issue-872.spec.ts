import { test, expect, Page } from './fixtures';

/**
 * Feature (#872): demote a steward (the reverse rotation), cancel a pending
 * rotation, and the solo-steward nudge (idss ADR 0311 d.13; ADR 0197).
 *
 * What this spec drives deterministically over the web build:
 *
 *  - THE SOLO-STEWARD NUDGE. A fresh demo community has exactly one steward
 *    (the admin), i.e. the org group AID has a single signing key. The nudge
 *    "You're the only steward" therefore shows on the admin dashboard, and is
 *    dismissible. A non-steward never sees it. This is the "nudge shown at
 *    1-of-1 only" acceptance clause, demonstrable without a second wallet.
 *
 *  - DEMOTE (the reverse rotation) and CANCEL a pending rotation are KERI
 *    group-rotation ceremonies between two wallets. They cannot be driven
 *    deterministically from the browser (they need a second steward's wallet
 *    to rotate / to be dropped). Their logic is unit-tested in
 *    tests/scripts/admin-actions-demote-cancel.test.ts (reverse-rotation
 *    ordering + the self-demotion refusal; cancel stops before round 2) and
 *    tests/scripts/issue-669-role-editor.test.ts (the ChangeRoleModal routes a
 *    steward → Member change through the reverse rotation, and holds a cancel
 *    handle for the between-rounds wait). The two-party demotion and the cancel
 *    are verified manually on a demo community per the issue's acceptance.
 */

// Dismiss the welcome splash if present so the dashboard is reachable.
async function enterCommunity(page: Page) {
  await page
    .getByRole('button', { name: /enter community/i })
    .click({ timeout: 15_000 })
    .catch(() => {});
}

test.describe('Solo-steward nudge, shown at 1-of-1 only (#872)', () => {
  test('the lone steward is nudged to promote a second, and can dismiss it', async ({ adminPage, snap }) => {
    test.setTimeout(120_000);

    await adminPage.goto('/dashboard');
    await enterCommunity(adminPage);

    // The demo community has a single steward (one signer on the group AID),
    // so the nudge shows.
    const nudge = adminPage.locator('[data-test="solo-steward-nudge"]');
    await expect(nudge).toBeVisible({ timeout: 30_000 });
    await expect(nudge).toContainText('only steward');
    await snap(adminPage, 'solo-steward-nudge-shown');

    // The CTA opens the invite flow.
    await nudge.locator('[data-test="solo-steward-nudge-invite"]').click();
    await snap(adminPage, 'solo-steward-nudge-invite-opens');
    // Close the invite modal (Escape) before dismissing the nudge.
    await adminPage.keyboard.press('Escape').catch(() => {});

    // Dismissing hides it; it stays gone on reload (dismissal is persisted).
    await nudge.locator('[data-test="solo-steward-nudge-dismiss"]').click();
    await expect(nudge).toHaveCount(0);
    await snap(adminPage, 'solo-steward-nudge-dismissed');

    await adminPage.reload();
    await enterCommunity(adminPage);
    await expect(adminPage.locator('[data-test="solo-steward-nudge"]')).toHaveCount(0);
  });

  test('a non-steward never sees the nudge', async ({ memberPage, snap }) => {
    test.setTimeout(120_000);

    await memberPage.goto('/dashboard');
    await enterCommunity(memberPage);

    await expect(memberPage.locator('.welcome-header')).toBeVisible({ timeout: 15_000 });
    await expect(memberPage.locator('[data-test="solo-steward-nudge"]')).toHaveCount(0);
    await snap(memberPage, 'non-steward-no-nudge');
  });
});
