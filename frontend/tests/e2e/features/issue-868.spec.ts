import { test, expect, Page } from './fixtures';

// Feature (#868, spec §5): issue ANY catalogue credential and revoke one
// credential with the last-Administrator floor ask.
//
// The feature is IDSS-only — the "Manage credentials" surface (the issue
// picker, Administrator first; and the floor-gated single-credential revoke)
// is gated on `backend_kind === idss`, and issuing/revoking rides the steward
// door of a live gateway. The feature e2e harness runs against a **Coa-only**
// backend with no gateway, so — exactly as #866 did for its IDSS-only half —
// this e2e proves the Coa-only side of the gate (the member-management surface
// the founder drives, and that the IDSS-only catalogue surface is NOT shown
// there), while the IDSS behaviour is pinned without a live gateway by the
// Vitest suites:
//   - tests/scripts/issue-868-catalogue-issue.test.ts  (schema resolve, the
//     default-deny floor reading, offerable ordering)
//   - tests/scripts/issue-868-revoke-floor.test.ts      (issue any catalogue
//     credential; "last one"/unreachable door → NO revoke is signed; "ok"
//     signs then pushes)

async function enterDashboard(page: Page): Promise<void> {
  const enter = page.getByRole('button', { name: /enter community/i });
  if (await enter.isVisible().catch(() => false)) {
    await enter.click();
  }
  await expect(page.locator('.sidebar-nav')).toBeVisible({ timeout: 30_000 });
}

test.describe('Issue/revoke catalogue credentials — gate on a Coa-only backend (#868)', () => {
  test('founder sees the member-management surface; no IDSS catalogue surface on Coa-only', async ({ adminPage, snap }) => {
    test.setTimeout(120_000);
    await enterDashboard(adminPage);

    // The member-management card is where credentials are issued/revoked on an
    // IDSS backend (via a member's profile). On Coa-only it is present but
    // carries no catalogue surface.
    const membersCard = adminPage.locator('.members-card');
    await expect(membersCard).toBeVisible({ timeout: 30_000 });
    await expect(membersCard.getByRole('button', { name: /invite member/i })).toBeVisible();

    // The IDSS-only "Manage credentials" affordance never renders on a Coa-only
    // backend (`backend_kind !== idss`), so it is absent anywhere on the page.
    await expect(adminPage.locator('[data-test="manage-credentials-btn"]')).toHaveCount(0);

    await snap(adminPage, 'coa-member-management-no-catalogue-surface');
  });
});
