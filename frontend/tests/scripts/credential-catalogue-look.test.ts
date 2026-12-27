import { describe, it, expect } from 'vitest';
import { withCatalogueLook, catalogueSlugForCredential } from 'src/lib/credentialCatalogueLook';
import { toWalletCredential, credentialCardServiceName } from 'src/lib/walletCredential';
import type { CatalogueEntry } from 'src/lib/descriptor';

const ORG = 'EOrg';
const cred = (attrs: Record<string, unknown>, issuer = ORG, schema = 'ESchema') =>
  toWalletCredential({ sad: { d: 'ESaid', s: schema, i: issuer, a: attrs }, schema: { description: 'schema words' } });

const entries: CatalogueEntry[] = [
  { slug: 'membership', displayName: 'Uri', description: 'Belonging', look: {}, builtin: true, retired: false },
  { slug: 'administrator', displayName: 'Operator', description: '', look: { background: '#804400' }, builtin: true, retired: false },
  { slug: 'kaitiaki', displayName: 'Kaitiaki', description: 'Guard', look: { icon: 'sprout', background: '#5a3310', image: undefined }, builtin: false, retired: false },
];

describe('withCatalogueLook', () => {
  it('dresses a committee credential in its entry name and look', () => {
    const c = withCatalogueLook(cred({ committee: 'kaitiaki' }), entries, ORG);
    expect(c.display).toEqual({ name: 'Kaitiaki', icon: 'sprout', background: '#5a3310' });
    expect(c.schemaDescription).toBe('Guard');
    expect(c.catalogueSlug).toBe('kaitiaki');
  });

  it('renames a baked name to the current one', () => {
    const c = withCatalogueLook(cred({ committee: 'administrator', display: { name: 'Old' } }), entries, ORG);
    expect(c.display?.name).toBe('Operator');
    expect(c.display?.background).toBe('#804400');
    expect(c.schemaDescription).toBe('schema words');
  });

  it('matches a credential with no committee to membership', () => {
    const c = withCatalogueLook(cred({ role: 'operator' }), entries, ORG);
    expect(c.display).toEqual({ name: 'Uri' });
    expect(credentialCardServiceName(c)).toBe('membership');
  });

  it('leaves another issuer, an unlisted slug and non-catalogue schemas alone', () => {
    const other = cred({ committee: 'kaitiaki' }, 'EOther');
    expect(withCatalogueLook(other, entries, ORG)).toBe(other);
    const unlisted = cred({ committee: 'finance' });
    expect(withCatalogueLook(unlisted, entries, ORG)).toBe(unlisted);
    const endorsement = cred({}, ORG, 'EEndorse');
    expect(withCatalogueLook(endorsement, entries, ORG, { endorsement: 'EEndorse' })).toBe(endorsement);
    expect(withCatalogueLook(cred({}), entries, null)).toEqual(cred({}));
    expect(catalogueSlugForCredential(cred({}), '')).toBe('');
  });
});
