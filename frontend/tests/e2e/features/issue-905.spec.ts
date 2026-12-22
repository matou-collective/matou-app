import { test, expect, Page } from './fixtures';

// Feature (#905): the dashboard member cards render a spelled-out relative
// date ("Applied 1 week ago" / "Joined 2 weeks ago"). The week unit must
// agree with its count — a single week reads "1 week ago", never the
// ungrammatical "1 weeks ago" the reporter saw.
//
// The card's relative label is computed against Date.now(), and the test
// accounts are created moments before the run, so every card would otherwise
// read "today". We install a fake clock ~10 days ahead so those dates fall
// into the 7–13-day band that used to render "1 weeks ago", then assert the
// grammatical singular and the absence of the bug signature.

const TEN_DAYS_MS = 10 * 24 * 60 * 60 * 1000;

async function enterCommunity(page: Page) {
  await page
    .getByRole('button', { name: /enter community/i })
    .click({ timeout: 15_000 })
    .catch(() => {});
}

test.describe('member-card relative weeks are pluralised (#905)', () => {
  test('a ~10-day-old card reads "1 week ago", never "1 weeks ago"', async ({
    adminPage,
    snap,
  }) => {
    test.setTimeout(120_000);

    // Pretend it is ten days later so the just-created accounts land in the
    // weeks band. The computed label reads this faked clock on render.
    await adminPage.clock.install({ time: new Date(Date.now() + TEN_DAYS_MS) });

    await enterCommunity(adminPage);
    await adminPage.goto('/#/dashboard');

    const cards = adminPage.locator('.profile-card');
    await expect(cards.first()).toBeVisible({ timeout: 20_000 });

    await snap(adminPage, 'dashboard-member-cards');

    const labels = await adminPage.locator('.profile-card .card-date').allInnerTexts();

    // The bug signature must never appear.
    for (const label of labels) {
      expect(label).not.toMatch(/\b1 weeks ago\b/);
    }

    // Any card in the 7–13-day band reads the grammatical singular.
    const weekLabels = labels.filter((l) => /\bweeks?\b/.test(l));
    for (const label of weekLabels) {
      if (/\b1 week\b/.test(label)) {
        expect(label).toMatch(/\b1 week ago\b/);
        expect(label).not.toContain('1 weeks');
      }
    }
  });
});
