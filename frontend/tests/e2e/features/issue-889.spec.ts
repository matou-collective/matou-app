import { test, expect, Page } from './fixtures';

// Feature (#889): the credential names a community chose at founding reach the
// app. The idss gateway publishes each catalogue credential's chosen name in
// `name` and its mark in `look.mark`; the app used to read `displayName` /
// `look.icon`, so every entry showed a blank name (only the slug) and the two
// built-ins (membership + administrator) were wrongly offered Retire/Delete.
// After the fix the Credentials list shows the chosen names, and the built-ins
// are Edit-only.
//
// The field-name/built-in/look-mark parsing is pinned by the contract test
// (tests/scripts/issue-889-catalogue-contract.test.ts) against the live gateway
// sample. This spec drives the real UI: on an IDSS backend it opens the
// catalogue and shows that every card has a non-empty name and the built-ins
// offer Edit only; the seeded community is Coa-only (no gateway catalogue), so
// there the app-managed catalogue surface is correctly absent.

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

test.describe('founding credential names reach the app (#889)', () => {
  test('the Credentials list shows chosen names and the built-ins are Edit-only', async ({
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

      const cards = modal.locator('[data-test="catalogue-card"]');
      await expect(cards.first()).toBeVisible({ timeout: 30_000 });

      // Every card shows a non-empty name (the pre-#889 bug was every name
      // blank — only the slug showed).
      const names = await cards.locator('.card-name').allTextContents();
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        expect(name.trim().length).toBeGreaterThan(0);
      }
      await snap(adminPage, 'catalogue-names-shown');

      // The two built-ins offer Edit but never Retire/Delete.
      const membership = modal.locator('[data-test="catalogue-card"][data-slug="membership"]');
      if ((await membership.count()) > 0) {
        await expect(adminPage.locator('[data-test="edit-membership"]')).toBeVisible();
        await expect(adminPage.locator('[data-test="remove-membership"]')).toHaveCount(0);
      }
      const administrator = modal.locator(
        '[data-test="catalogue-card"][data-slug="administrator"]',
      );
      if ((await administrator.count()) > 0) {
        await expect(adminPage.locator('[data-test="edit-administrator"]')).toBeVisible();
        await expect(adminPage.locator('[data-test="remove-administrator"]')).toHaveCount(0);
      }

      // Edit opens with the name filled (not blank).
      await adminPage.locator('[data-test="edit-membership"]').click();
      const dialog = adminPage.locator('.credential-dialog');
      await expect(dialog).toBeVisible({ timeout: 10_000 });
      await expect(dialog.locator('[data-test="credential-name"]')).not.toHaveValue('');
      await snap(adminPage, 'edit-name-filled');
    } else {
      // --- Coa-only backend (the seeded one): no gateway catalogue, so the
      //     app-managed catalogue surface is correctly absent. The gateway
      //     field-name parsing is proven by the #889 contract test. ---
      await expect(manageBtn).toHaveCount(0);
      await expect(adminPage.getByRole('button', { name: /invite member/i })).toBeVisible({
        timeout: 30_000,
      });
      test.info().annotations.push({
        type: 'note',
        description:
          'Seeded community is Coa-only — no IDSS gateway catalogue, so the app-managed ' +
          'Credentials surface is gated off. The gateway `name`/`builtin`/`look.mark` parsing ' +
          'is pinned by tests/scripts/issue-889-catalogue-contract.test.ts against the live ' +
          'gateway sample.',
      });
      await snap(adminPage, 'coa-no-catalogue-surface');
    }
  });
});
