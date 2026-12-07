import { test, expect, Page } from './fixtures';

// Feature (#866, spec §3.3): the RolePolicy / custom-role editor is hidden on an
// IDSS backend and present on a Coa-only backend.
//
// The feature e2e harness runs against a Coa-only backend, so this proves the
// Coa-only half of the acceptance — the Roles & Permissions editor (the
// community permission table with its Manage-roles column, and the sub-nav that
// opens it) is present and usable for the founder. The IDSS half — the editor
// absent — is pinned by the Vitest component test
// (tests/scripts/issue-866-idss-role-editor.test.ts), which can set the backend
// kind to `idss` without a live gateway.

async function enterDashboard(page: Page): Promise<void> {
  const enter = page.getByRole('button', { name: /enter community/i });
  if (await enter.isVisible().catch(() => false)) {
    await enter.click();
  }
  await expect(page.locator('.sidebar-nav')).toBeVisible({ timeout: 30_000 });
}

test.describe('Custom-role editor on a Coa-only backend (#866)', () => {
  test('founder sees the Roles & Permissions editor', async ({ adminPage, snap }) => {
    test.setTimeout(120_000);
    await enterDashboard(adminPage);

    const gear = adminPage.locator('.community-settings-btn');
    await expect(gear).toBeVisible({ timeout: 30_000 });
    await gear.click();
    await expect(adminPage.getByRole('heading', { name: 'Community Settings' })).toBeVisible();

    // The Roles | Data sub-nav is present on a Coa-only backend.
    await expect(adminPage.locator('.cs-subnav')).toBeVisible();

    // The custom-role / permission editor: the Community permission table with
    // its Manage-roles column, present and editable for the founder.
    const table = adminPage.locator('.community-permissions-table');
    await expect(table).toBeVisible();
    const headers = await table.locator('thead th').allTextContents();
    expect(headers.some((h) => h.trim().startsWith('Manage roles')), 'Manage roles column').toBe(true);
    await snap(adminPage, 'coa-roles-editor-present');
  });
});
