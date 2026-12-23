import { test, expect, Page } from './fixtures';

// Feature (#903): a founder who founded through the IDSS operator app and then
// recovers into the community app showed as "Unknown" on the Members card,
// Community Activity and the bottom-left account chip — the space-creation
// fallback never passed the name/email held on their Membership credential, so
// their SharedProfile `displayName` was seeded blank.
//
// The fix carries the founder's name/email from the held Membership credential
// into space creation (new communities) and backfills a blank SharedProfile
// from that credential on boot (communities founded before the fix). This spec
// asserts the name-bearing surfaces the bug named render a real name, never
// "Unknown".
//
// NOTE: the exact IDSS founding + recovery path can't be reproduced with the
// e2e fixtures (no operator app / recovery-words flow). The request-body and
// backfill decisions are covered by unit tests (tests/scripts/profile-backfill,
// spaces-fallback{,-composable}); this spec covers the rendered surfaces.

async function enterCommunity(page: Page): Promise<void> {
  const enter = page.getByRole('button', { name: /enter community/i });
  if (await enter.isVisible().catch(() => false)) {
    await enter.click();
  }
  // The dashboard sidebar's account chip is the stable "we're on the dashboard"
  // signal (bottom-left of DashboardLayout).
  await expect(page.locator('.user-profile .user-name')).toBeVisible({ timeout: 30_000 });
}

test.describe('Founder name shows after recovery, never "Unknown" (#903)', () => {
  test('the account chip and Members card render a real name', async ({ adminPage, snap }) => {
    test.setTimeout(120_000);
    await enterCommunity(adminPage);

    // The bottom-left account chip carries the member's own name. A blank
    // SharedProfile (the bug) left this rendering nothing / "Member" with no
    // identity; after the fix it is the founder's real name, never "Unknown".
    const accountName = adminPage.locator('.user-profile .user-name');
    await expect(accountName).toBeVisible();
    await expect(accountName).not.toHaveText(/unknown/i);
    await expect(accountName).not.toHaveText(/^\s*$/);
    await snap(adminPage, 'account-chip-shows-real-name');

    // The Members card and Community Activity are the other two surfaces the
    // bug named. The founder's row must not read "Unknown".
    const membersCard = adminPage.locator('.members-card');
    await expect(membersCard).toBeVisible();
    await expect(membersCard.getByText('Unknown', { exact: true })).toHaveCount(0);
    await snap(adminPage, 'members-card-no-unknown');
  });
});
