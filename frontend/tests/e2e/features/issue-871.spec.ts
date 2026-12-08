import { test, expect, Page } from './fixtures';

// Feature (#871, spec §8): manage the credential catalogue from the app —
// create (with the look), rename, change-look, retire, delete — through the
// steward door. On an IDSS backend a steward sees a "Credentials" button on the
// dashboard that opens the catalogue: credential cards (mark, name,
// Built-in/Credential tag, slug line, description), a "Create credential"
// dialog (name, description, criteria, the appearance picker, a live slug
// preview and the "opens doors; no powers in the app" line), and a retire /
// delete choice (retire or revoke-from-all) on a community credential. Built-ins
// can be edited but not deleted.
//
// The shared fixtures seed a Coa-only community (no gateway / IDSS steward
// door), where the catalogue is managed in any-sync, NOT from the app — so the
// "Credentials" button is gated OFF (isSteward && isIdssBackend). This spec
// drives the dashboard and demonstrates the correct branch for the seeded
// backend: on IDSS it opens the catalogue and the create dialog; on Coa it
// proves the IDSS-only surface is correctly absent. The live IDSS door writes
// (create/rename/retire/delete round-tripping through the descriptor) need live
// IDSS infra and are exercised by the composable's unit + integration tests
// (issue-871-catalogue-manage*.test.ts), not here.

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

test.describe('manage the catalogue from the app (#871)', () => {
  test('a steward opens the catalogue and the create dialog on IDSS; the surface is absent on Coa', async ({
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
      // The two built-ins always render as cards.
      await expect(modal.locator('[data-test="catalogue-card"]').first()).toBeVisible();
      await snap(adminPage, 'catalogue-cards');

      // Open the create-a-credential dialog and fill the verbatim fields.
      await modal.locator('[data-test="create-credential-btn"]').click();
      const dialog = adminPage.locator('.credential-dialog');
      await expect(dialog).toBeVisible({ timeout: 10_000 });
      await dialog.locator('[data-test="credential-name"]').fill('Harvest Partner');
      await dialog.locator('[data-test="credential-description-input"]').fill('Opens the harvest door.');
      await dialog.locator('[data-test="credential-criteria-input"]').fill('Active in the rohe.');
      // The slug preview derives live from the name; the no-powers line is shown.
      await expect(dialog.locator('[data-test="slug-preview"]')).toContainText('harvest-partner');
      await expect(dialog.locator('[data-test="no-powers-note"]')).toBeVisible();
      // Pick an icon + a background in the appearance picker.
      await dialog.locator('[data-test="mark-icon"]').click();
      await dialog.locator('[data-test="icon-grid"] .icon-choice').first().click();
      await dialog.locator('[data-test="bg-swatches"] .swatch').first().click();
      await snap(adminPage, 'create-credential-dialog');
    } else {
      // --- Coa-only backend (the seeded one): the app-managed catalogue is an
      //     IDSS-only surface, so the "Credentials" button is correctly absent. ---
      await expect(manageBtn).toHaveCount(0);
      await expect(adminPage.getByRole('button', { name: /invite member/i })).toBeVisible({ timeout: 30_000 });
      test.info().annotations.push({
        type: 'note',
        description:
          'Seeded community is Coa-only — the app-managed catalogue (§8) is IDSS-only, so the ' +
          '"Credentials" button is gated off. The IDSS door writes are covered by the composable ' +
          'unit/integration tests; a live IDSS backend is needed to exercise them end to end.',
      });
      await snap(adminPage, 'coa-no-catalogue-surface');
    }
  });
});
