// @vitest-environment happy-dom
/**
 * "Community logo" as a credential mark actually draws the community logo.
 *
 * Before this, the picker's "Community logo" option and a held credential with
 * no icon/image both drew a generic check-badge seal. The idss panel draws the
 * community's logo for that mark (dashboard CredentialTile.vue); the app now
 * matches it — in the picker / catalogue (CredentialLookMark) and in the wallet
 * (CredentialMark), where it is limited to credentials THIS community issued.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import CredentialLookMark from 'src/components/dashboard/CredentialLookMark.vue';
import CredentialMark from 'src/components/wallet/CredentialMark.vue';
import { useAppStore } from 'stores/app';
import type { WalletCredential } from 'stores/wallet';

const ORG = 'EOrgGroupAid0000000000000000000000000000000';
const OTHER = 'EOtherIssuer00000000000000000000000000000000';

function cred(over: Partial<WalletCredential>): WalletCredential {
  return {
    said: 'ESAID',
    schemaSaid: 'ESCHEMA',
    schemaTitle: 'IDSS Committee',
    issuerAid: ORG,
    issueeAid: 'EMEMBER',
    ...over,
  } as WalletCredential;
}

describe('CredentialLookMark — the picker / catalogue mark', () => {
  it('an empty look (the "Community logo" option) draws the community logo, not a seal', () => {
    const w = mount(CredentialLookMark, { props: { look: {} } });
    expect(w.find('[data-test="look-community-logo"]').exists()).toBe(true);
  });

  it('a background alone is still the logo mark', () => {
    const w = mount(CredentialLookMark, { props: { look: { background: '#0f766e' } } });
    expect(w.find('[data-test="look-community-logo"]').exists()).toBe(true);
  });
});

describe('CredentialMark — the wallet mark', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    const app = useAppStore();
    (app as unknown as { orgConfig: unknown }).orgConfig = { organization: { aid: ORG } };
  });

  it("a logo-mark credential this community issued draws the community's logo", () => {
    const w = mount(CredentialMark, { props: { credential: cred({ display: { name: 'Operator' } }) } });
    expect(w.find('[data-test="mark-community-logo"]').exists()).toBe(true);
  });

  it("another issuer's logo-mark credential keeps the seal — never under this community's logo", () => {
    const w = mount(CredentialMark, {
      props: { credential: cred({ issuerAid: OTHER, display: { name: 'Elsewhere' } }) },
    });
    expect(w.find('[data-test="mark-community-logo"]').exists()).toBe(false);
  });

  it('a credential with no display block is untouched (legacy mark)', () => {
    const w = mount(CredentialMark, { props: { credential: cred({}) } });
    expect(w.find('[data-test="mark-community-logo"]').exists()).toBe(false);
  });
});
