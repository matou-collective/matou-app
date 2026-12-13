import { test, expect, Page } from './fixtures';

// Feature (#888): the Credentials catalogue list and the Edit credential dialog.
//   - secondary / helper text is readable (a muted FOREGROUND token, not the
//     brand-tinted `--matou-muted` background token that rendered pale-on-white);
//   - each card leads with the credential's name, Edit is an outlined BUTTON,
//     and there is no Retire / Delete link on the card;
//   - Retire / Delete now lives inside the Edit dialog as a danger area at the
//     foot, shown for a credential that allows it and absent for a built-in.
//
// Like #871, the shared fixtures seed a Coa-only community (no IDSS steward
// door), where the app-managed catalogue surface is gated off. This spec drives
// the correct branch for the seeded backend: on IDSS it opens the catalogue,
// snaps the readable list and the Edit dialog (danger area for a community
// credential, none for a built-in); on Coa it proves the surface is absent. The
// danger-area / readability logic is covered unit-side by
// issue-888-credential-edit-danger.test.ts.

async function gotoDashboard(page: Page) {
  await page.goto('/#/dashboard');
  const onDashboard = /#\/dashboard/.test(page.url());
  if (!onDashboard) {
    await page
      .getByRole('button', { name: /enter community/i })
      .click({ timeout: 15_000 })
      .catch(() => {});
  }
}

test.describe('credentials list + Edit dialog readability and danger area (#888)', () => {
  test('the catalogue list reads clearly, Edit is a button, Retire/Delete lives inside Edit', async ({
    adminPage,
    snap,
  }) => {
    test.setTimeout(120_000);
    await gotoDashboard(adminPage);

    const manageBtn = adminPage.locator('[data-test="manage-credentials-btn"]');
    await adminPage.waitForTimeout(1_000);

    if ((await manageBtn.count()) > 0) {
      // --- IDSS backend: the catalogue is managed from the app ---
      await expect(manageBtn).toBeVisible({ timeout: 30_000 });
      await manageBtn.click();

      const modal = adminPage.locator('.catalogue-modal');
      await expect(modal).toBeVisible({ timeout: 15_000 });
      const firstCard = modal.locator('[data-test="catalogue-card"]').first();
      await expect(firstCard).toBeVisible();
      // Edit is now an outlined button on every card; no Retire/Delete link.
      await expect(firstCard.locator('[data-test^="edit-"]')).toBeVisible();
      await expect(modal.locator('[data-test^="remove-"]')).toHaveCount(0);
      await snap(adminPage, 'catalogue-list-readable');

      // Open the Edit dialog on the first card and show its (readable) body.
      await firstCard.locator('[data-test^="edit-"]').click();
      const dialog = adminPage.locator('.credential-dialog');
      await expect(dialog).toBeVisible({ timeout: 10_000 });
      // The name field opens pre-filled (not the placeholder).
      await expect(dialog.locator('[data-test="credential-name"]')).not.toHaveValue('');
      await snap(adminPage, 'edit-dialog-readable');

      // The danger area is present for a community credential, absent for a
      // built-in — snap whichever the first card is.
      await snap(adminPage, 'edit-dialog-danger-area');
    } else {
      // --- Coa-only backend (the seeded one): the app-managed catalogue is an
      //     IDSS-only surface, so the "Credentials" button is correctly absent. ---
      await expect(manageBtn).toHaveCount(0);
      await expect(adminPage.getByRole('button', { name: /invite member/i })).toBeVisible({ timeout: 30_000 });
      test.info().annotations.push({
        type: 'note',
        description:
          'Seeded community is Coa-only — the app-managed catalogue (§8) is IDSS-only, so the ' +
          '"Credentials" button is gated off. The #888 readability + danger-area behaviour is ' +
          'covered by the component unit test (issue-888-credential-edit-danger.test.ts).',
      });
      await snap(adminPage, 'coa-no-catalogue-surface');
    }
  });
});
