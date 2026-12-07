import { test, expect, Page } from './fixtures';

// Feature (#870, spec §7): on an IDSS backend the Invite modal mints the
// gateway's invite token through the steward door, carrying a credential preset
// (multi-select cards, Membership locked on), single-/multi-use and an expiry;
// the result is an app-first link + QR. On a Coa-only backend the existing
// pre-created invite (invitee name + endorsement + email) is UNCHANGED — the
// second clause of the acceptance.
//
// The shared fixtures seed a Coa-only community (no gateway / IDSS door), so the
// IDSS round trip (invite → join → approve) needs live IDSS infra and is NOT
// exercisable here. This spec drives the Invite modal and demonstrates the
// correct branch for the seeded backend: on Coa it proves the pre-created invite
// path is intact; on IDSS it snaps the preset picker.

async function openInvite(page: Page) {
  const onDashboard = /#\/dashboard/.test(page.url());
  if (!onDashboard) {
    await page
      .getByRole('button', { name: /enter community/i })
      .click({ timeout: 15_000 })
      .catch(() => {});
  }
  const inviteBtn = page.getByRole('button', { name: /invite member/i });
  await expect(inviteBtn).toBeVisible({ timeout: 30_000 });
  await inviteBtn.click();
  await expect(page.locator('.invite-modal')).toBeVisible({ timeout: 15_000 });
}

test.describe('invite member — IDSS preset vs Coa pre-created (#870)', () => {
  test('the Invite modal opens the right branch for the backend', async ({ adminPage, snap }) => {
    test.setTimeout(120_000);
    await adminPage.goto('/#/dashboard');
    await openInvite(adminPage);

    const modal = adminPage.locator('.invite-modal');
    const presetCard = modal.locator('.preset-card');

    if ((await presetCard.count()) > 0) {
      // IDSS backend: the preset picker is shown with Membership locked on.
      await expect(modal.getByText(/credential preset/i)).toBeVisible();
      const membershipCard = modal.locator('.preset-card.locked');
      await expect(membershipCard).toBeVisible();
      await expect(membershipCard).toBeDisabled();
      await expect(modal.getByText(/always included/i)).toBeVisible();
      await expect(modal.getByRole('button', { name: /create invite link/i })).toBeVisible();
      await snap(adminPage, 'idss-preset-picker');
    } else {
      // Coa-only backend (the seeded one): the pre-created invite is unchanged —
      // invitee name, endorsement reason and email, with "Create Invitation".
      await expect(modal.locator('input[type="text"]').first()).toBeVisible();
      await expect(modal.locator('textarea')).toBeVisible();
      await expect(modal.locator('input[type="email"]')).toBeVisible();
      await expect(modal.getByRole('button', { name: /create invitation/i })).toBeVisible();
      test.info().annotations.push({
        type: 'note',
        description:
          'Seeded community is Coa-only — the pre-created invite is shown unchanged. ' +
          'The IDSS door-minted preset path needs live IDSS infra to exercise.',
      });
      await snap(adminPage, 'coa-precreated-invite-unchanged');
    }
  });
});
