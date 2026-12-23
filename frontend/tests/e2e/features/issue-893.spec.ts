import { test, expect, Page } from './fixtures';

// Feature (#893, idss #2647): every branded kit's build claims the one
// `matou://` scheme, so pressing "Have the app on this computer? Open it" on a
// community's sign-in page can open the WRONG community's app (whichever
// registered the scheme last). The sign-in link already names its community
// (`door=`, `name=`), so a receiving app whose home door is not the link's door
// no longer silently shows its own approve card — it opens the "this link is
// for another community" refusal page, naming the community the link is for and
// saying this app is not that community's app (Ben's ruling on #893).
//
// The refusal page (`signin-foreign`) is reached only by the OS deep-link
// handler (option B: a code scanned or pasted inside the app keeps the
// first-contact prompt, issue-535.spec.ts). The door check and the routing are
// proven in the unit tests (signin-foreign-door.test.ts, deep-link.test.ts,
// signin-scan.test.ts). Here we drive the refusal page the way the deep-link
// handler routes to it, and show the member the honest message.

const DOOR = 'https://id.whakatohea-demo.idss.nz/login';

async function gotoForeign(page: Page, community: string) {
  const q = new URLSearchParams({ door: DOOR, name: community });
  await page.goto(`/#/signin/other-community?${q.toString()}`);
  await expect(page.locator('[data-face="foreign-door"]')).toBeVisible({ timeout: 30_000 });
}

test.describe("a sign-in link for another community is refused, not answered (#893)", () => {
  test("shows the link's address, the name it claims, and offers no sign-in", async ({ memberPage, snap }) => {
    test.setTimeout(120_000);

    await gotoForeign(memberPage, 'WHAKATOHEA DEMO');

    await expect(memberPage.locator('[data-field="heading"]')).toContainText(/another community/i);
    // The address is the fact; the name is only a claim.
    await expect(memberPage.locator('[data-field="address"]')).toHaveText(
      'id.whakatohea-demo.idss.nz',
    );
    await expect(memberPage.locator('[data-field="claim"]')).toContainText('WHAKATOHEA DEMO');

    // There is no approve / sign-in / trust action on this page — only Close.
    await expect(memberPage.locator('[data-action="close"]')).toBeVisible();
    await expect(memberPage.getByRole('button', { name: /approve|trust/i })).toHaveCount(0);

    await snap(memberPage, 'signin-link-for-another-community');
  });
});
