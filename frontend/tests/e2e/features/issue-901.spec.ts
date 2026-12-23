import { test, expect, Page } from './fixtures';

/**
 * Issue #901 — the credential hover in the wallet's connections graph must show
 * the credential's OWN name, not its schema title.
 *
 * Every komiti credential a community defines on the IDSS IdP path (Finance,
 * Founding Member, Administrator) is issued under one shared schema titled
 * "IDSS Komiti Membership", so that title names none of them. The graph tooltip
 * used to read `cred.schemaTitle` straight, so a member holding "Finance" saw
 * "IDSS Komiti Membership" on hover. It now flows through the same title
 * resolver the card and the detail dialog use, so all three read alike.
 *
 * As in issue-633/issue-622 we seed the wallet store's already-mapped
 * credentials directly through the app's own store module (a committee
 * credential only exists once an IDSS community issues one).
 */

function committeeCred() {
  return {
    said: 'ECRED901FINANCE00000000000000000000000000000',
    schemaSaid: 'ECOMMITTEESCHEMASAID9010000000000000000000000',
    // The shared committee schema title that must NOT surface as the name.
    schemaTitle: 'IDSS Komiti Membership',
    schemaDescription: 'A community committee credential.',
    issuerAid: 'EISSUERORGAID9010000000000000000000000000000',
    issueeAid: 'EMEMBERAID9010000000000000000000000000000000',
    communityName: 'Te Rūnanga o Example',
    role: 'Member',
    permissions: [] as string[],
    joinedAt: '2026-09-01T00:00:00Z',
    issuedAt: '2026-09-20T00:00:00Z',
    status: '0',
    claim: '',
    endorsementType: '',
    eventName: '',
    eventType: '',
    // The credential's own name is carried by its committee slug.
    committee: 'finance',
    display: undefined,
  };
}

/** Dismiss the welcome overlay then land on the wallet (issue-597 pattern). */
async function openWallet(page: Page): Promise<void> {
  await page.goto('/');
  await page
    .getByRole('button', { name: /enter community/i })
    .click({ timeout: 15_000 })
    .catch(() => {});
  await page.goto('/#/dashboard/wallet');
  await expect(page.locator('.credentials-tab')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('.loading-state')).toHaveCount(0, { timeout: 30_000 });
}

/** Seed the wallet store with fixtures via the app's own store module. */
async function seedCredentials(page: Page, creds: unknown[]): Promise<void> {
  await page.evaluate(async (list) => {
    const mod = await import('/src/stores/wallet.ts');
    const store = mod.useWalletStore();
    store.credentialsLoading = false;
    store.credentialsError = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    store.credentials = list as any;
  }, creds);
}

test.describe('credential graph tooltip shows the credential name, not the schema title (#901)', () => {
  test('hover, card and dialog all read "Finance", never "IDSS Komiti Membership"', async ({
    memberPage,
    snap,
  }) => {
    await openWallet(memberPage);
    await seedCredentials(memberPage, [committeeCred()]);

    // The card already resolves the credential's own name.
    const card = memberPage.locator('.wallet-cred-card').first();
    await expect(card.locator('.cred-name')).toHaveText('Finance');
    await snap(memberPage, 'card-shows-finance');

    // Switch to the connections graph and hover the credential icon on its edge.
    await memberPage.getByRole('button', { name: /graph/i }).click();
    const icon = memberPage.locator('.edge-cred-icon').first();
    await expect(icon).toBeVisible({ timeout: 15_000 });
    await icon.hover();

    const tooltipName = icon.locator('.edge-tooltip .tooltip-name');
    await expect(tooltipName).toHaveText('Finance');
    await expect(tooltipName).not.toHaveText('IDSS Komiti Membership');
    await snap(memberPage, 'graph-tooltip-shows-finance');

    // The detail dialog reads the same name.
    await icon.click();
    const dialog = memberPage.locator('.credential-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Finance');
    await expect(dialog).not.toContainText('IDSS Komiti Membership');
    await snap(memberPage, 'dialog-shows-finance');
  });
});
