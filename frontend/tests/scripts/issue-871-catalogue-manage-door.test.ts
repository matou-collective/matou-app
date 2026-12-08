/**
 * Managing the catalogue from the app, driven through `useCatalogueManagement`
 * with a mocked signify client and steward door (idss ADR 0311 d.4/d.6 + DDR
 * 0312 d.3, this repo's #871, spec §8).
 *
 * The acceptance clauses pinned here:
 *   - each write lands through the door at the right catalogue route with the
 *     right payload (create / update / delete);
 *   - a rename and a change-look are PARTIAL updates (one field each);
 *   - a built-in is never deleted;
 *   - delete-with-revoke LISTS the holders, revokes EACH (pushing the revocation
 *     to the directory), and only THEN removes the entry — irreversible-last.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const MEMBERSHIP_SAID = 'EMembershipSchemaSaid00000000000000000000000';
const PARTNER_SAID = 'EPartnerSchemaSaid000000000000000000000000';

// A controllable openDoor whose post records (route, payload) and answers the
// floor check with whatever the test set (created via vi.hoisted so the hoisted
// factory can reach it).
const door = vi.hoisted(() => ({
  floorResponse: { ok: true } as unknown,
  posted: [] as Array<{ route: string; payload: unknown }>,
}));

vi.mock('src/lib/keri/steward/door', () => ({
  ACCEPT_PATH: '/directory/accept',
  ROSTER_STATE_PATH: '/directory/roster/state',
  openDoor: vi.fn(async () => ({
    post: vi.fn(async (route: string, payload: unknown) => {
      door.posted.push({ route, payload });
      return route === '/credentials/revoke/check' ? door.floorResponse : {};
    }),
  })),
}));

const revokeCredential = vi.fn(async () => {});

// Two holders of the `partner` credential + one unrelated membership credential,
// so listCatalogueCredentialHolders must filter by schema and skip revoked ones.
const allCreds = [
  { sad: { d: 'EPARTNER1', s: PARTNER_SAID, a: { i: 'DHOLDER1' } }, status: { et: 'iss' } },
  { sad: { d: 'EPARTNER2', s: PARTNER_SAID, a: { i: 'DHOLDER2' } }, status: { et: 'iss' } },
  { sad: { d: 'EPARTNERgone', s: PARTNER_SAID, a: { i: 'DHOLDER3' } }, status: { et: 'rev' } },
  { sad: { d: 'EMEMBER1', s: MEMBERSHIP_SAID, a: { i: 'DHOLDER1' } }, status: { et: 'iss' } },
];

const signifyClient = {
  identifiers: () => ({ list: async () => ({ aids: [{ name: 'org', prefix: 'ORGAID' }] }) }),
  credentials: () => ({ list: async () => allCreds }),
};

const keriClientMock = {
  getSignifyClient: () => signifyClient,
  getCesrUrl: () => 'http://cesr',
  resolveOOBI: vi.fn(async () => true),
  issueCredential: vi.fn(async () => ({ said: 'ENEW' })),
  revokeCredential,
  grantCredential: vi.fn(async () => ({ said: 'ENEW' })),
  exportCredential: vi.fn(async () => 'CESR-BYTES'),
  signGroupMemberChallenge: vi.fn(async () => '0BSig'),
  syncGroupFromWitnesses: vi.fn(async () => {}),
  pushKelToAgent: vi.fn(async () => ({ pushed: 1, failed: 0 })),
};

vi.mock('src/lib/keri/client', () => ({ useKERIClient: () => keriClientMock }));
vi.mock('src/lib/keri/registry', () => ({
  resolveIssuingRegistry: vi.fn(async () => 'REGID'),
  resolveOrgRegistryId: vi.fn(async () => 'REGID'),
}));
vi.mock('src/lib/clientConfig', () => ({
  getMembershipSchemaSaid: vi.fn(async () => MEMBERSHIP_SAID),
  getCommunityDescriptor: vi.fn(async () => ({
    version: '1.1',
    backend_kind: 'idss',
    api_url: 'https://whakatohea.idss.nz/api/v1/idip',
    admins: [],
    schemas: { membership: { said: MEMBERSHIP_SAID }, 'harvest-partner': { said: PARTNER_SAID } },
    community: { name: 'Whakatōhea Demo', slug: 'whakatohea-demo', aid: 'ORGAID' },
  })),
  getCredentialCatalogue: vi.fn(async () => [
    { slug: 'membership', displayName: 'Membership', description: '', look: {}, builtin: true, retired: false },
    { slug: 'administrator', displayName: 'Administrator', description: '', look: {}, builtin: true, retired: false },
    { slug: 'harvest-partner', displayName: 'Harvest Partner', description: '', look: {}, builtin: false, retired: false },
  ]),
}));
vi.mock('src/api/config', () => ({
  fetchOrgConfig: vi.fn(async () => ({
    status: 'configured',
    config: { organization: { aid: 'ORGAID' }, registry: { id: 'REGID' } },
  })),
}));
vi.mock('src/lib/api/client', () => ({
  BACKEND_URL: 'http://backend',
  createOrUpdateProfile: vi.fn(async () => ({ success: true })),
  getProfileById: vi.fn(async () => null),
  grantStewardAdmin: vi.fn(async () => ({ success: true })),
  initMemberProfiles: vi.fn(async () => ({ success: true })),
  sendRegistrationApprovedNotification: vi.fn(async () => {}),
  removeMember: vi.fn(async () => ({ success: true })),
}));
vi.mock('src/lib/secureStorage', () => ({
  secureStorage: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}) },
}));
vi.mock('stores/identity', () => ({ useIdentityStore: () => ({ currentAID: { prefix: 'DADMIN' } }) }));
vi.mock('stores/profiles', () => ({
  useProfilesStore: () => ({
    loadCommunityProfiles: vi.fn(async () => {}),
    loadCommunityReadOnlyProfiles: vi.fn(async () => {}),
  }),
}));
vi.mock('quasar', () => ({ Notify: { create: vi.fn() } }));

import { useCatalogueManagement } from 'composables/useCatalogueManagement';

function postedRoutes(): string[] {
  return door.posted.map((p) => p.route);
}
function payloadFor(route: string): Record<string, unknown> {
  return door.posted.find((p) => p.route === route)?.payload as Record<string, unknown>;
}

beforeEach(() => {
  door.floorResponse = { ok: true };
  door.posted.length = 0;
  revokeCredential.mockClear();
});

describe('create / rename / change-look / retire — one signed door post each (§8)', () => {
  it('create posts to the create route with the derived slug and baked look', async () => {
    const { createCatalogueCredential } = useCatalogueManagement();
    const slug = await createCatalogueCredential({
      displayName: 'Harvest Ally',
      description: 'Opens the harvest door.',
      criteria: 'Active in the rohe.',
      look: { icon: 'leaf', background: '#2e7d32' },
    });
    expect(slug).toBe('harvest-ally');
    expect(postedRoutes()).toContain('/credentials/catalogue/create');
    expect(payloadFor('/credentials/catalogue/create')).toEqual({
      slug: 'harvest-ally',
      display_name: 'Harvest Ally',
      description: 'Opens the harvest door.',
      criteria: 'Active in the rohe.',
      look: { icon: 'leaf', background: '#2e7d32' },
    });
  });

  it('rename is a PARTIAL update — only the display name (never clobbers the look)', async () => {
    const { renameCatalogueCredential } = useCatalogueManagement();
    await renameCatalogueCredential('harvest-partner', 'Harvest Ally');
    expect(payloadFor('/credentials/catalogue/update')).toEqual({
      slug: 'harvest-partner',
      display_name: 'Harvest Ally',
    });
  });

  it('change-look is a PARTIAL update — only the look', async () => {
    const { changeCatalogueCredentialLook } = useCatalogueManagement();
    await changeCatalogueCredentialLook('harvest-partner', { icon: 'anchor', background: '#01579b' });
    expect(payloadFor('/credentials/catalogue/update')).toEqual({
      slug: 'harvest-partner',
      look: { icon: 'anchor', background: '#01579b' },
    });
  });

  it('retire marks retired: true', async () => {
    const { retireCatalogueCredential } = useCatalogueManagement();
    await retireCatalogueCredential('harvest-partner');
    expect(payloadFor('/credentials/catalogue/update')).toEqual({ slug: 'harvest-partner', retired: true });
  });

  it('a combined edit (name + description + criteria + look) rides ONE update post', async () => {
    const { updateCatalogueCredential } = useCatalogueManagement();
    await updateCatalogueCredential('harvest-partner', {
      displayName: 'Harvest Ally',
      description: 'Now opens two doors.',
      criteria: 'Active for a year.',
      look: { icon: 'anchor' },
    });
    expect(payloadFor('/credentials/catalogue/update')).toEqual({
      slug: 'harvest-partner',
      display_name: 'Harvest Ally',
      description: 'Now opens two doors.',
      criteria: 'Active for a year.',
      look: { icon: 'anchor' },
    });
  });
});

describe('delete (§8 act 5)', () => {
  it('refuses to delete a built-in (it carries an app role)', async () => {
    const { deleteCatalogueCredential } = useCatalogueManagement();
    const result = await deleteCatalogueCredential({
      entry: { slug: 'administrator', displayName: 'Administrator', builtin: true },
      mode: 'revoke',
    });
    expect(result.outcome).toBe('error');
    expect(revokeCredential).not.toHaveBeenCalled();
    expect(postedRoutes()).not.toContain('/credentials/catalogue/delete');
  });

  it('mode retire keeps holders — a plain retire, no revoke', async () => {
    const { deleteCatalogueCredential } = useCatalogueManagement();
    const result = await deleteCatalogueCredential({
      entry: { slug: 'harvest-partner', displayName: 'Harvest Partner', builtin: false },
      mode: 'retire',
    });
    expect(result.outcome).toBe('deleted');
    expect(payloadFor('/credentials/catalogue/update')).toEqual({ slug: 'harvest-partner', retired: true });
    expect(revokeCredential).not.toHaveBeenCalled();
    expect(postedRoutes()).not.toContain('/credentials/catalogue/delete');
  });

  it('listCatalogueCredentialHolders returns only the live holders of the slug', async () => {
    const { listCatalogueCredentialHolders } = useCatalogueManagement();
    const holders = await listCatalogueCredentialHolders('harvest-partner');
    expect(holders).toEqual([
      { aid: 'DHOLDER1', said: 'EPARTNER1' },
      { aid: 'DHOLDER2', said: 'EPARTNER2' },
    ]);
  });

  it('mode revoke revokes EVERY live holder, then removes the entry (irreversible-last)', async () => {
    const { deleteCatalogueCredential } = useCatalogueManagement();
    const progress: Array<[number, number]> = [];
    const result = await deleteCatalogueCredential({
      entry: { slug: 'harvest-partner', displayName: 'Harvest Partner', builtin: false },
      mode: 'revoke',
      onProgress: (done, total) => progress.push([done, total]),
    });
    expect(result.outcome).toBe('deleted');
    // Both live holders revoked (the revoked one is skipped).
    expect(revokeCredential).toHaveBeenCalledWith('ORGAID', 'EPARTNER1');
    expect(revokeCredential).toHaveBeenCalledWith('ORGAID', 'EPARTNER2');
    expect(revokeCredential).toHaveBeenCalledTimes(2);
    // Each revocation pushed to the directory, and the entry removed LAST.
    const routes = postedRoutes();
    expect(routes.filter((r) => r === '/directory/accept').length).toBe(2);
    expect(routes).toContain('/credentials/catalogue/delete');
    expect(routes.indexOf('/credentials/catalogue/delete')).toBe(routes.length - 1);
    expect(payloadFor('/credentials/catalogue/delete')).toEqual({ slug: 'harvest-partner' });
    expect(progress).toEqual([[1, 2], [2, 2]]);
  });

  it('a revoke failure aborts the delete — the entry is NOT removed (retryable)', async () => {
    revokeCredential.mockRejectedValueOnce(new Error('TEL anchor failed'));
    const { deleteCatalogueCredential } = useCatalogueManagement();
    const result = await deleteCatalogueCredential({
      entry: { slug: 'harvest-partner', displayName: 'Harvest Partner', builtin: false },
      mode: 'revoke',
    });
    expect(result.outcome).toBe('error');
    expect(postedRoutes()).not.toContain('/credentials/catalogue/delete');
  });
});
