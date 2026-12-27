/**
 * Issue any catalogue credential, and the single-credential revoke's
 * last-Administrator floor ask, driven through `useCredentialIssuance` with a
 * mocked signify client and steward door (idss ADR 0311 d.10/d.11, this repo's
 * #868, spec §5).
 *
 * The ticket's load-bearing guard is pinned here: the floor ask is
 * non-skippable, so a `409` refusal (last_administrator) — AND an unreachable
 * door — means `revokeCredential` is NEVER called. A `200 {state: "live"}`
 * proceeds; a non-Administrator revoke skips the floor ask entirely.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DoorRefused } from 'src/lib/keri/steward/errors';

const MEMBERSHIP_SAID = 'EMembershipSchemaSaid00000000000000000000000';

// --- Door mock: a controllable openDoor whose post records routes and answers
//     the floor check with whatever the test set. `floorThrows` lets a test make
//     the floor-check post reject (the gateway's `409` refusal), as the real
//     door client does. The shared mutable state is created with vi.hoisted so
//     the hoisted vi.mock factory can reach it. ---
const door = vi.hoisted(() => ({
  floorResponse: { state: 'live' } as unknown,
  floorThrows: null as unknown,
  doorThrows: false,
  postedRoutes: [] as string[],
}));
// idss #2381 — the landed floor check: a single static route, the slug rides
// the body, not the path.
const REVOKE_CHECK_PATH = '/steward/credentials/revoke/check';
const DIRECTORY_CREDENTIALS_PATH = '/directory/credentials';

vi.mock('src/lib/keri/steward/door', () => ({
  // Literals (not the outer consts) — the vi.mock factory is hoisted above them.
  DIRECTORY_CREDENTIALS_PATH: '/directory/credentials',
  rosterStatePath: (aid: string, state: string) => `/steward/members/${aid}/${state}`,
  openDoor: vi.fn(async () => {
    if (door.doorThrows) throw new Error('the steward door is down');
    return {
      post: vi.fn(async (route: string) => {
        door.postedRoutes.push(route);
        if (route.endsWith('/revoke/check')) {
          if (door.floorThrows) throw door.floorThrows;
          return door.floorResponse;
        }
        return {};
      }),
    };
  }),
}));

const issueCredential = vi.fn(async () => ({ said: 'ENEWCRED' }));
const revokeCredential = vi.fn(async () => {});
const syncGroupFromWitnesses = vi.fn(async () => {});

const signifyClient = {
  identifiers: () => ({ list: async () => ({ aids: [{ name: 'org', prefix: 'ORGAID' }] }) }),
  credentials: () => ({ list: async () => [] }),
};

const keriClientMock = {
  getSignifyClient: () => signifyClient,
  getCesrUrl: () => 'http://cesr',
  resolveOOBI: vi.fn(async () => true),
  issueCredential,
  revokeCredential,
  grantCredential: vi.fn(async () => ({ said: 'ENEWCRED' })),
  exportCredential: vi.fn(async () => 'CESR-BYTES'),
  signGroupMemberChallenge: vi.fn(async () => '0BSig'),
  groupMemberAid: vi.fn(async () => 'ESTEWARDMEMBER'),
  syncGroupFromWitnesses,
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
    schemas: { membership: { said: MEMBERSHIP_SAID } },
    community: { name: 'Whakatōhea Demo', slug: 'whakatohea-demo', aid: 'ORGAID' },
  })),
  getCredentialCatalogue: vi.fn(async () => [
    { slug: 'membership', displayName: 'Membership', description: '', look: {}, builtin: true, retired: false },
    { slug: 'administrator', displayName: 'Administrator', description: '', look: {}, builtin: true, retired: false },
    { slug: 'partner', displayName: 'Harvest Partner', description: '', look: {}, builtin: false, retired: false },
    { slug: 'gone', displayName: 'Old Pass', description: '', look: {}, builtin: false, retired: true },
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
vi.mock('stores/identity', () => ({
  useIdentityStore: () => ({ currentAID: { prefix: 'DADMIN' } }),
}));
vi.mock('stores/profiles', () => ({
  useProfilesStore: () => ({
    loadCommunityProfiles: vi.fn(async () => {}),
    loadCommunityReadOnlyProfiles: vi.fn(async () => {}),
  }),
}));
vi.mock('quasar', () => ({ Notify: { create: vi.fn() } }));

import { useCredentialIssuance } from 'composables/useCredentialIssuance';

const MEMBER = 'DMEMBER000000000000000000000000000000000000';

beforeEach(() => {
  door.floorResponse = { state: 'live' };
  door.floorThrows = null;
  door.doorThrows = false;
  door.postedRoutes.length = 0;
  issueCredential.mockClear();
  revokeCredential.mockClear();
  syncGroupFromWitnesses.mockClear().mockResolvedValue(undefined);
});

describe('revokeCatalogueCredential — the last-Administrator floor ask (§5.3)', () => {
  it('a 409 last_administrator refuses: the floor is asked and NOTHING is signed', async () => {
    door.floorThrows = new DoorRefused(
      409,
      'last_administrator',
      'Whakatōhea has only one Administrator — it cannot be revoked.',
    );
    const { revokeCatalogueCredential } = useCredentialIssuance();

    const result = await revokeCatalogueCredential({ slug: 'administrator', said: 'EADMINCRED', memberAid: MEMBER });

    expect(result.outcome).toBe('floor');
    expect(result).toMatchObject({ message: expect.stringMatching(/only one Administrator/) });
    expect(door.postedRoutes).toContain(REVOKE_CHECK_PATH);
    expect(revokeCredential).not.toHaveBeenCalled();
  });

  it('an already-revoked credential (200 state: revoked) refuses — nothing is signed', async () => {
    door.floorResponse = { state: 'revoked' };
    const { revokeCatalogueCredential } = useCredentialIssuance();

    const result = await revokeCatalogueCredential({ slug: 'administrator', said: 'EADMINCRED', memberAid: MEMBER });

    expect(result.outcome).toBe('floor');
    expect(door.postedRoutes).toContain(REVOKE_CHECK_PATH);
    expect(revokeCredential).not.toHaveBeenCalled();
  });

  it('an UNREACHABLE door refuses — never proceeds (the guard is non-skippable)', async () => {
    door.doorThrows = true;
    const { revokeCatalogueCredential } = useCredentialIssuance();

    const result = await revokeCatalogueCredential({ slug: 'administrator', said: 'EADMINCRED', memberAid: MEMBER });

    expect(result.outcome).toBe('floor');
    expect(revokeCredential).not.toHaveBeenCalled();
  });

  it('a malformed floor answer refuses (default-deny)', async () => {
    door.floorResponse = { status: 'dunno' };
    const { revokeCatalogueCredential } = useCredentialIssuance();

    const result = await revokeCatalogueCredential({ slug: 'administrator', said: 'EADMINCRED', memberAid: MEMBER });

    expect(result.outcome).toBe('floor');
    expect(revokeCredential).not.toHaveBeenCalled();
  });

  it('"live" proceeds: the floor is asked, THEN the revoke is signed and pushed', async () => {
    door.floorResponse = { state: 'live' };
    const { revokeCatalogueCredential } = useCredentialIssuance();

    const result = await revokeCatalogueCredential({ slug: 'administrator', said: 'EADMINCRED', memberAid: MEMBER });

    expect(result.outcome).toBe('revoked');
    expect(door.postedRoutes.indexOf(REVOKE_CHECK_PATH)).toBeGreaterThanOrEqual(0);
    expect(revokeCredential).toHaveBeenCalledWith('ORGAID', 'EADMINCRED');
    // Revocation state re-pushed to the directory through the door.
    expect(door.postedRoutes).toContain(DIRECTORY_CREDENTIALS_PATH);
  });

  it('a non-Administrator credential is revoked WITHOUT any floor ask', async () => {
    const { revokeCatalogueCredential } = useCredentialIssuance();

    const result = await revokeCatalogueCredential({ slug: 'partner', said: 'EPARTNERCRED', memberAid: MEMBER });

    expect(result.outcome).toBe('revoked');
    expect(door.postedRoutes).not.toContain(REVOKE_CHECK_PATH);
    expect(revokeCredential).toHaveBeenCalledWith('ORGAID', 'EPARTNERCRED');
  });
});

describe('issueCatalogueCredential — issue any catalogue credential (§5.1)', () => {
  it('issues Membership under its schema and pushes to the directory', async () => {
    const { issueCatalogueCredential } = useCredentialIssuance();

    const ok = await issueCatalogueCredential({ slug: 'membership', memberAid: MEMBER, subject: { name: 'Aroha' } });

    expect(ok).toBe(true);
    expect(issueCredential).toHaveBeenCalledTimes(1);
    const [, registry, schema, issuee, data] = issueCredential.mock.calls[0]!;
    expect(registry).toBe('REGID');
    expect(schema).toBe(MEMBERSHIP_SAID);
    expect(issuee).toBe(MEMBER);
    expect(data).toMatchObject({ communityName: 'Whakatōhea Demo', role: 'member', name: 'Aroha' });
    expect(door.postedRoutes).toContain(DIRECTORY_CREDENTIALS_PATH);
  });

  it('refuses a RETIRED catalogue entry (not offerable for new issuance)', async () => {
    const { issueCatalogueCredential } = useCredentialIssuance();

    const ok = await issueCatalogueCredential({ slug: 'gone', memberAid: MEMBER });

    expect(ok).toBe(false);
    expect(issueCredential).not.toHaveBeenCalled();
  });

  it('refuses a community credential with no published schema', async () => {
    const { issueCatalogueCredential } = useCredentialIssuance();

    const ok = await issueCatalogueCredential({ slug: 'partner', memberAid: MEMBER });

    expect(ok).toBe(false);
    expect(issueCredential).not.toHaveBeenCalled();
  });

  it('Administrator is a promotion CEREMONY, not a plain ACDC issue (§5.2)', async () => {
    // The ceremony runs upgradeMemberToSteward; here its first step fails on the
    // mocked client, which is enough to prove the plain-issue path was NOT taken.
    syncGroupFromWitnesses.mockRejectedValueOnce(new Error('no group here'));
    const { issueCatalogueCredential } = useCredentialIssuance();

    const ok = await issueCatalogueCredential({ slug: 'administrator', memberAid: MEMBER });

    expect(ok).toBe(false);
    expect(syncGroupFromWitnesses).toHaveBeenCalled();
    expect(issueCredential).not.toHaveBeenCalled();
  });
});
