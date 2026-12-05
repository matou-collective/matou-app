/**
 * Suspend / re-admit / remove write a member's roster state through the steward
 * door and perform the matching KERI act (ADR 0311 d.11, spec §6; #869). Each
 * is a pair — a door roster-state write + a signify act — with the reversible
 * roster write first so a partial run is retryable and never half-done.
 *
 * Driven through useAdminActions with a mocked signify client, a mocked steward
 * door and an IDSS descriptor.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const IDSS_MEMBERSHIP_SCHEMA = 'IBpju1vRXOpF3gG-PXOdkeseqsqr0uD1ut7YN5538x9t';

// Everything the hoisted vi.mock factories reference must itself be hoisted.
const h = vi.hoisted(() => {
  type WalletEntry = { sad: { d: string; s: string; a: Record<string, unknown> & { i: string } } };
  const wallet: WalletEntry[] = [];
  const doorPosts: Array<{ route: string; payload: Record<string, unknown> }> = [];
  const state = {
    doorPostBehavior: (async () => ({ ok: true })) as (
      route: string,
      payload: Record<string, unknown>,
    ) => Promise<unknown>,
    backendKind: 'idss',
  };
  return { wallet, doorPosts, state };
});

const idssDescriptor = {
  version: '1.1',
  backend_kind: 'idss',
  api_url: 'https://gw.example/api/v1/idip',
  admins: [],
  schemas: {},
  community: { name: 'Whakatōhea Demo', slug: 'whakatohea-demo', aid: 'ORGAID', oobi: '', registry: 'REGID' },
};

vi.mock('src/lib/keri/steward/door', () => {
  const openDoor = vi.fn(async () => ({
    post: async (route: string, payload: Record<string, unknown> = {}) => {
      h.doorPosts.push({ route, payload });
      return h.state.doorPostBehavior(route, payload);
    },
  }));
  return { openDoor, ACCEPT_PATH: '/directory/accept', ROSTER_STATE_PATH: '/directory/roster/state' };
});

vi.mock('src/lib/keri/client', () => {
  const issue = vi.fn(async (_i, _r, schema, issuee, data) => {
    const said = `ECRED_${h.wallet.length}`;
    h.wallet.push({ sad: { d: said, s: schema, a: { i: issuee, ...data } } });
    return { said };
  });
  const client = {
    credentials: () => ({ list: vi.fn(async () => h.wallet) }),
    identifiers: () => ({ list: async () => ({ aids: [{ name: 'org', prefix: 'ORGAID' }] }) }),
  };
  // A STABLE singleton — the composable calls useKERIClient() itself, so the
  // spies the test asserts on must be the same instances it uses.
  const keri = {
    getSignifyClient: () => client,
    getCesrUrl: () => 'http://cesr',
    resolveOOBI: vi.fn(async () => true),
    issueCredential: issue,
    revokeCredential: vi.fn(async () => {}),
    exportCredential: vi.fn(async () => 'CESR-BYTES'),
    signGroupMemberChallenge: vi.fn(async () => 'SIG'),
    pushKelToAgent: vi.fn(async () => ({ pushed: 1, failed: 0 })),
  };
  return { useKERIClient: () => keri };
});

vi.mock('src/lib/keri/registry', () => ({
  resolveIssuingRegistry: vi.fn(async () => 'REGID'),
  resolveOrgRegistryId: vi.fn(async () => 'REGID'),
}));
vi.mock('src/lib/clientConfig', () => ({
  getMembershipSchemaSaid: vi.fn(async () => IDSS_MEMBERSHIP_SCHEMA),
  getCommunityDescriptor: vi.fn(async () => ({ ...idssDescriptor, backend_kind: h.state.backendKind })),
}));
vi.mock('src/api/config', () => ({
  fetchOrgConfig: vi.fn(async () => ({
    status: 'configured',
    config: { organization: { aid: 'ORGAID' }, registry: { id: 'REGID' } },
  })),
}));
vi.mock('src/lib/registrationResolve', () => ({ buildOobiCandidates: () => ['http://cesr/oobi/x'] }));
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
  useProfilesStore: () => ({ loadCommunityProfiles: vi.fn(async () => {}) }),
}));
vi.mock('quasar', () => ({ Notify: { create: vi.fn() } }));
vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}), text: async () => '' })));

import { useAdminActions } from 'composables/useAdminActions';
import { useKERIClient } from 'src/lib/keri/client';
import { openDoor } from 'src/lib/keri/steward/door';
import { removeMember as removeMemberAPI } from 'src/lib/api/client';

const keri = useKERIClient();
const revokeCredential = vi.mocked(keri.revokeCredential);
const issueCredential = vi.mocked(keri.issueCredential);

function seedMembership(aid: string, said = 'EMEM') {
  h.wallet.push({
    sad: { d: said, s: IDSS_MEMBERSHIP_SCHEMA, a: { i: aid, name: 'Kahu', role: 'member', communityName: 'Whakatōhea Demo' } },
  });
}

describe('suspend / re-admit / remove roster states (#869)', () => {
  beforeEach(() => {
    h.wallet.length = 0;
    h.doorPosts.length = 0;
    h.state.doorPostBehavior = async () => ({ ok: true });
    h.state.backendKind = 'idss';
    revokeCredential.mockClear();
    issueCredential.mockClear();
    vi.mocked(openDoor).mockClear();
  });

  it('suspend writes `suspended` through the door, then revokes the membership', async () => {
    seedMembership('DMEMBER');
    const ok = await useAdminActions().suspendMember('DMEMBER');
    expect(ok).toBe(true);
    // Roster state written first (the reversible leg).
    expect(h.doorPosts).toContainEqual({
      route: '/directory/roster/state',
      payload: { aid: 'DMEMBER', state: 'suspended' },
    });
    // Then the membership credential is revoked (held credentials go dormant).
    expect(revokeCredential).toHaveBeenCalledWith('ORGAID', 'EMEM');
  });

  it('suspend with a failed roster write never revokes — the pair is not half-done', async () => {
    seedMembership('DMEMBER');
    h.state.doorPostBehavior = async () => {
      throw new Error('door down');
    };
    const ok = await useAdminActions().suspendMember('DMEMBER');
    expect(ok).toBe(false);
    // The irreversible leg must not run when the reversible one failed.
    expect(revokeCredential).not.toHaveBeenCalled();
  });

  it('suspend is refused on a Coa-only backend (no roster to enforce it)', async () => {
    h.state.backendKind = 'coa';
    seedMembership('DMEMBER');
    const ok = await useAdminActions().suspendMember('DMEMBER');
    expect(ok).toBe(false);
    expect(openDoor).not.toHaveBeenCalled();
    expect(revokeCredential).not.toHaveBeenCalled();
  });

  it('re-admit writes `active` through the door and re-issues a fresh membership', async () => {
    seedMembership('DMEMBER');
    const ok = await useAdminActions().readmitMember('DMEMBER');
    expect(ok).toBe(true);
    expect(h.doorPosts).toContainEqual({
      route: '/directory/roster/state',
      payload: { aid: 'DMEMBER', state: 'active' },
    });
    // A fresh Membership (role member) is issued.
    expect(issueCredential).toHaveBeenCalledTimes(1);
    expect(issueCredential.mock.calls[0]![4]).toMatchObject({ role: 'member' });
    // And it is pushed to the directory (spec §4.3).
    expect(h.doorPosts.some((p) => p.route === '/directory/accept')).toBe(true);
  });

  it('remove appends the `removed` roster state after revoking + soft-deleting', async () => {
    seedMembership('DMEMBER');
    const ok = await useAdminActions().removeMember('DMEMBER', 'EMEM', 'left the rohe');
    expect(ok).toBe(true);
    expect(revokeCredential).toHaveBeenCalledWith('ORGAID', 'EMEM');
    expect(vi.mocked(removeMemberAPI)).toHaveBeenCalledWith('DMEMBER', 'left the rohe');
    expect(h.doorPosts).toContainEqual({
      route: '/directory/roster/state',
      payload: { aid: 'DMEMBER', state: 'removed' },
    });
  });
});
