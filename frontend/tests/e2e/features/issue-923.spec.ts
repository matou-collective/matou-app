import { test, expect, Page } from './fixtures';

// Feature (#923): the Contributions page used to re-fetch the entire list on
// every mount, blanking to a full-screen spinner each time the user returned
// to it — e.g. after accepting an offer and navigating back. The store now
// serves the cached, in-place-patched list instantly and only revalidates in
// the background, so returning to the page shows the list immediately with no
// blocking spinner.
//
// This spec drives the stock build: it opens Contributions (List view), leaves
// to another section, then returns and asserts the content is shown at once
// and the full-screen loading spinner is not displayed on the way back.

const DESKTOP = { width: 1280, height: 900 };

async function enterCommunity(page: Page) {
  await page
    .getByRole('button', { name: /enter community/i })
    .click({ timeout: 15_000 })
    .catch(() => {});
}

async function openContributions(page: Page) {
  const sidebar = page.locator('.sidebar-nav');
  await sidebar.locator('.nav-item', { hasText: 'Contributions' }).click();
  await expect(page).toHaveURL(/#\/dashboard\/contributions$/, { timeout: 15_000 });
}

test.describe('contributions page serves a cached list on return (#923)', () => {
  test('returning to Contributions shows the list instantly, no full-screen spinner', async ({
    adminPage,
    snap,
  }) => {
    test.setTimeout(120_000);
    await adminPage.setViewportSize(DESKTOP);
    await enterCommunity(adminPage);

    // First visit: open Contributions and switch to the List view, where the
    // old full-screen spinner lived. The initial load resolves to either the
    // populated list or the empty-state — both mean the fetch has settled.
    await openContributions(adminPage);
    await adminPage.getByRole('button', { name: 'List' }).click();

    const feed = adminPage.locator('.feed-container');
    const settled = feed.locator('.contributions-list, .empty-state');
    await expect(settled).toBeVisible({ timeout: 20_000 });
    await expect(feed.locator('.loading-state')).toBeHidden();
    await snap(adminPage, 'contributions-list-first-load');

    // Navigate away to another section…
    await adminPage.locator('.sidebar-nav .nav-item', { hasText: 'Projects' }).click();
    await expect(adminPage).toHaveURL(/#\/dashboard\/projects/, { timeout: 15_000 });
    await snap(adminPage, 'navigated-away-to-projects');

    // …then return: the cached list renders at once and the blocking
    // full-screen spinner is not shown on the way back.
    await openContributions(adminPage);
    await expect(settled).toBeVisible({ timeout: 5_000 });
    await expect(feed.locator('.loading-state')).toBeHidden();
    await snap(adminPage, 'contributions-list-on-return-no-spinner');
  });
});
