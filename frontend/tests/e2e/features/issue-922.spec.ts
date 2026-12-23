import { test, expect, Page } from './fixtures';

/**
 * Bug (#922): on the Contributions page, clicking "Offered to me" showed
 * nothing unless the Status pill was also set back to "All". The status axis
 * has no option for the `offered` lifecycle status, so ANDing any non-"All"
 * status with the "Offered to me" ownership view silently zeroed out every
 * result — and because the status pill persists independently, a user who had
 * previously left it on e.g. "Assigned" landed back on it.
 *
 * The fix skips the status filter entirely while "Offered to me" is active, so
 * the offered list is identical regardless of the (persisted) status pill. The
 * status row is greyed out to signal it does not apply. The filtering logic is
 * proven exhaustively in tests/scripts/contributions-view.test.ts; this walk
 * lets the reviewer see the status row grey out and the offered view survive a
 * lingering status selection.
 */

async function enterCommunity(page: Page) {
  await page
    .getByRole('button', { name: /enter community/i })
    .click({ timeout: 15_000 })
    .catch(() => {});
}

function ownershipPill(page: Page, label: string) {
  return page.locator('.filter-pill:not(.status-pill):not(.type-pill)', { hasText: label });
}
function statusPill(page: Page, label: string) {
  return page.locator('.filter-pill.status-pill', { hasText: label });
}
function statusGroup(page: Page) {
  // The status row is the filter-group containing status pills.
  return page.locator('.filter-group:has(.status-pill)');
}

test('#922 "Offered to me" ignores a lingering status filter', async ({ adminPage, snap }) => {
  test.setTimeout(120_000);

  await adminPage.goto('/dashboard/contributions');
  await enterCommunity(adminPage);
  await adminPage.waitForTimeout(1500);

  // Simulate the reporter's state: a status pill left on "Assigned" from an
  // earlier session on a different ownership view.
  await statusPill(adminPage, 'Assigned').click();
  await expect(statusPill(adminPage, 'Assigned')).toHaveClass(/active/);
  await snap(adminPage, 'status-assigned');

  // Now switch to "Offered to me". The status row greys out to show it no
  // longer applies, and the offered view is shown rather than an empty list.
  await ownershipPill(adminPage, 'Offered to me').click();
  await expect(ownershipPill(adminPage, 'Offered to me')).toHaveClass(/active/);
  await expect(statusGroup(adminPage)).toHaveClass(/filter-group--inapplicable/);
  await snap(adminPage, 'offered-to-me-with-lingering-status');

  // Switching back to "All" ownership re-enables the status axis.
  await ownershipPill(adminPage, 'All').click();
  await expect(statusGroup(adminPage)).not.toHaveClass(/filter-group--inapplicable/);
  await snap(adminPage, 'status-axis-reenabled');
});
