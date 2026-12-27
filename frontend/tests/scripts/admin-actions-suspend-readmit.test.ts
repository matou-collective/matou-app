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
  type WalletEntry = {
    sad: { d: string; s: string; a: Record<string, unknown> & { i: string } };
    status?: { et?: string; s?: string };
  };
  const wallet: WalletEntry[] = [];
  const doorPosts: Array<{ route: string; payload: Record<string, unknown> }> = [];
  const state = {
    doorPostBehavior: (async () => ({ ok: true })) as (
      route: string,
      payload: Record<string, unknown>,
    ) => Promise<unknown>,
    backendKind: 'idss',
    listThrows: false,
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
  return {
    openDoor,
    DIRECTORY_CREDENTIALS_PATH: '/directory/credentials',
    rosterStatePath: (aid: string, state: string) => {
      const verb = state === 'suspended' ? 'suspend' : state === 'active' ? 'readmit' : 'removal';
      return `/steward/members/${aid}/${verb}`;
    },
  };
});

vi.mock('src/lib/keri/client', () => {
  const issue = vi.fn(async (_i, _r, schema, issuee, data) => {
    const said = `ECRED_${h.wallet.length}`;
    // Fresh credentials are live (status.et = 'iss').
    h.wallet.push({ sad: { d: said, s: schema, a: { i: issuee, ...data } }, status: { et: 'iss', s: '0' } });
    return { said };
  });
  // signify-ts caps an UNFILTERED list at 25 rows; a filtered list honours the
  // Seeker filter. The composable's lookups are all server-filtered, so they
  // survive a wallet bigger than the cap.
  const list = vi.fn(async (kargs) => {
    if (h.state.listThrows) throw new Error('KERIA list transient failure');
    const filter = kargs?.filter;
    if (filter) {
      const rows = h.wallet.filter(
        (c) =>
          (filter['-s'] === undefined || c.sad.s === filter['-s']) &&
          (filter['-a-i'] === undefined || c.sad.a.i === filter['-a-i']) &&
          (filter['-d'] === undefined || c.sad.d === filter['-d']),
      );
      return rows.slice(0, kargs?.limit ?? 100);
    }
    return h.wallet.slice(0, 25);
  });
  const client = {
    credentials: () => ({ list }),
    identifiers: () => ({ list: async () => ({ aids: [{ name: 'org', prefix: 'ORGAID' }] }) }),
  };
  // A revoke marks the wallet entry revoked; a SECOND revoke of an already
  // revoked credential throws, exactly as the TEL rejects a second `rev`.
  const revoke = vi.fn(async (_org, said) => {
    const e = h.wallet.find((w) => w.sad.d === said);
    if (e?.status?.et === 'rev') throw new Error('TEL rejects a second rev for ' + said);
    if (e) e.status = { et: 'rev', s: '1' };
  });
  // A STABLE singleton — the composable calls useKERIClient() itself, so the
  // spies the test asserts on must be the same instances it uses.
  const keri = {
    getSignifyClient: () => client,
    getCesrUrl: () => 'http://cesr',
    resolveOOBI: vi.fn(async () => true),
    issueCredential: issue,
    revokeCredential: revoke,
    exportCredential: vi.fn(async () => 'CESR-BYTES'),
    signGroupMemberChallenge: vi.fn(async () => 'SIG'),
    groupMemberAid: vi.fn(async () => 'ESTEWARDMEMBER'),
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
    status: { et: 'iss', s: '0' },
  });
}

describe('suspend / re-admit / remove roster states (#869)', () => {
  beforeEach(() => {
    h.wallet.length = 0;
    h.doorPosts.length = 0;
    h.state.doorPostBehavior = async () => ({ ok: true });
    h.state.backendKind = 'idss';
    h.state.listThrows = false;
    revokeCredential.mockClear();
    issueCredential.mockClear();
    vi.mocked(removeMemberAPI).mockClear();
    vi.mocked(openDoor).mockClear();
  });

  it('suspend writes `suspended` through the door, then revokes the membership', async () => {
    seedMembership('DMEMBER');
    const ok = await useAdminActions().suspendMember('DMEMBER');
    expect(ok).toBe(true);
    // Roster state written first (the reversible leg).
    expect(h.doorPosts).toContainEqual({
      route: '/steward/members/DMEMBER/suspend',
      payload: {},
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
      route: '/steward/members/DMEMBER/readmit',
      payload: {},
    });
    // A fresh Membership (role member) is issued.
    expect(issueCredential).toHaveBeenCalledTimes(1);
    expect(issueCredential.mock.calls[0]![4]).toMatchObject({ role: 'member' });
    // And it is pushed to the directory (spec §4.3).
    expect(h.doorPosts.some((p) => p.route === '/directory/credentials')).toBe(true);
  });

  it('remove appends the `removed` roster state after revoking + soft-deleting', async () => {
    seedMembership('DMEMBER');
    const ok = await useAdminActions().removeMember('DMEMBER', 'EMEM', 'left the rohe');
    expect(ok).toBe(true);
    expect(revokeCredential).toHaveBeenCalledWith('ORGAID', 'EMEM');
    expect(vi.mocked(removeMemberAPI)).toHaveBeenCalledWith('DMEMBER', 'left the rohe');
    expect(h.doorPosts).toContainEqual({
      route: '/steward/members/DMEMBER/removal',
      payload: {},
    });
  });

  // --- the already-revoked paths the suspend state makes reachable ---------

  it('re-admitting an actually-suspended member issues fresh without re-revoking', async () => {
    seedMembership('DMEMBER');
    const admin = useAdminActions();
    // Suspend first — this revokes the Membership (status → rev).
    expect(await admin.suspendMember('DMEMBER')).toBe(true);
    revokeCredential.mockClear();
    // Re-admit must NOT re-revoke the already-revoked credential (the TEL would
    // reject a second rev and strand the act) — it issues a fresh one instead.
    const ok = await admin.readmitMember('DMEMBER');
    expect(ok).toBe(true);
    expect(revokeCredential).not.toHaveBeenCalled();
    expect(issueCredential).toHaveBeenCalledTimes(1);
    expect(h.doorPosts).toContainEqual({
      route: '/steward/members/DMEMBER/readmit',
      payload: {},
    });
  });

  it('removing an already-suspended member does not re-revoke and still writes `removed`', async () => {
    seedMembership('DMEMBER');
    const admin = useAdminActions();
    expect(await admin.suspendMember('DMEMBER')).toBe(true);
    revokeCredential.mockClear();
    const ok = await admin.removeMember('DMEMBER', 'EMEM', 'moved on');
    expect(ok).toBe(true);
    // No second rev on the already-revoked credential.
    expect(revokeCredential).not.toHaveBeenCalled();
    expect(vi.mocked(removeMemberAPI)).toHaveBeenCalledWith('DMEMBER', 'moved on');
    expect(h.doorPosts).toContainEqual({
      route: '/steward/members/DMEMBER/removal',
      payload: {},
    });
  });

  // --- fail-closed: a lookup failure must never be read as 'nothing to revoke' ---

  it('suspend FAILS CLOSED when the credential lookup errors (never a silent half-done)', async () => {
    seedMembership('DMEMBER');
    h.state.listThrows = true;
    const ok = await useAdminActions().suspendMember('DMEMBER');
    expect(ok).toBe(false); // reported as a partial run, retryable — not success
    expect(revokeCredential).not.toHaveBeenCalled();
  });

  it('remove FAILS CLOSED when the credential lookup errors (no soft-delete, no `removed`)', async () => {
    seedMembership('DMEMBER');
    h.state.listThrows = true;
    const ok = await useAdminActions().removeMember('DMEMBER', 'EMEM', 'x');
    expect(ok).toBe(false);
    expect(vi.mocked(removeMemberAPI)).not.toHaveBeenCalled();
    expect(h.doorPosts.some((p) => p.route === '/steward/members/DMEMBER/removal')).toBe(false);
  });

  it('suspend finds the membership past signify-ts\'s 25-row unfiltered cap', async () => {
    // 30 unrelated credentials, then the member's membership — an unfiltered
    // list (capped at 25) would miss it; the server-filtered lookup finds it.
    for (let i = 0; i < 30; i++) {
      h.wallet.push({
        sad: { d: `EOTHER_${i}`, s: 'SOMEOTHERSCHEMA', a: { i: `DOTHER_${i}` } },
        status: { et: 'iss', s: '0' },
      });
    }
    seedMembership('DMEMBER', 'ELATE');
    const ok = await useAdminActions().suspendMember('DMEMBER');
    expect(ok).toBe(true);
    expect(revokeCredential).toHaveBeenCalledWith('ORGAID', 'ELATE');
  });
});
