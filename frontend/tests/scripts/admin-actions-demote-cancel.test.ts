/**
 * Demote (the reverse rotation) and cancel-a-pending-rotation, driven through
 * useAdminActions with a mocked signify client (idss ADR 0311 d.13, #872).
 *
 *  - demoteSteward runs the reverse rotation first, then re-issues Membership
 *    at the non-steward role — ordering rotation-then-credential exactly as
 *    the promotion does.
 *  - A cancelled promotion (RotationCancelled thrown from the between-rounds
 *    wait) stops before round 2: addMemberRound2 and the credential re-issue
 *    are never reached, and the act reports "not applied" rather than an error.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RotationCancelled } from '../../src/lib/keri/steward/errors';

const MEMBERSHIP_SCHEMA = 'IBpju1vRXOpF3gG-PXOdkeseqsqr0uD1ut7YN5538x9t';

type WalletEntry = { sad: { d: string; s: string; a: Record<string, unknown> & { i: string } }; status: { et: string; s: string } };
const wallet: WalletEntry[] = [];

const issueCredential = vi.fn(
  async (_issuer: string, _registry: string, schema: string, issuee: string, data: Record<string, unknown>) => {
    const said = `ECRED_${wallet.length}`;
    wallet.push({ sad: { d: said, s: schema, a: { i: issuee, ...data } }, status: { et: 'iss', s: '0' } });
    return { said };
  },
);

const listCredentials = vi.fn(async () => wallet.slice());

const signifyClient = {
  credentials: () => ({ list: listCredentials }),
  identifiers: () => ({
    list: async () => ({ aids: [{ name: 'org', prefix: 'ORGAID' }, { name: 'admin', prefix: 'DADMIN' }] }),
    get: async (name: string) =>
      name === 'org'
        ? { state: { k: ['ADMINKEY'], n: ['NDIG'], s: '1' } }
        : { state: { k: ['ADMINKEY'], s: '1' } },
  }),
  // Steward key-state read in the upgrade pre-round: sn 0, a key NOT in the
  // group's k[] so `alreadySigner` is false and the full rounds run.
  keyStates: () => ({ query: async () => ({ name: 'ks' }) }),
  operations: () => ({ wait: async () => ({ response: { s: '0', k: ['STEWARDKEY'] } }) }),
};

const keriClientMock = {
  getSignifyClient: () => signifyClient,
  getCesrUrl: () => 'http://cesr',
  resolveOOBI: vi.fn(async () => true),
  syncGroupFromWitnesses: vi.fn(async () => ({ sn: 1 })),
  removeMemberFromOrgMultisig: vi.fn(async () => {}),
  addMemberRound1: vi.fn(async () => {}),
  addMemberRound2: vi.fn(async () => {}),
  waitForMemberRotation: vi.fn(async () => {}),
  issueCredential,
  revokeCredential: vi.fn(async () => {}),
  grantCredential: vi.fn(async (_i: string, said: string) => ({ said })),
};

vi.mock('src/lib/keri/client', () => ({ useKERIClient: () => keriClientMock }));
vi.mock('src/lib/keri/registry', () => ({
  resolveIssuingRegistry: vi.fn(async () => 'REGID'),
  resolveOrgRegistryId: vi.fn(async () => 'REGID'),
}));
vi.mock('src/lib/keri/steward/promotionHistory', () => ({
  pushHistoryWhenSigner: vi.fn(() => {}),
}));
vi.mock('src/composables/useOrgActInbox', () => ({
  useOrgActInbox: () => ({
    drain: vi.fn(async () => {}),
    pending: { value: 0 },
    lastError: { value: null },
  }),
}));
vi.mock('src/lib/clientConfig', () => ({
  getMembershipSchemaSaid: vi.fn(async () => MEMBERSHIP_SCHEMA),
  getCommunityDescriptor: vi.fn(async () => ({
    version: '1.1',
    backend_kind: 'idss',
    admins: [],
    schemas: {},
    community: { name: 'Whakatōhea Demo', slug: 'whakatohea-demo', aid: 'ORGAID', oobi: '', registry: 'REGID' },
  })),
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

import { useAdminActions } from 'composables/useAdminActions';

describe('demoteSteward (#872)', () => {
  beforeEach(() => {
    wallet.length = 0;
    issueCredential.mockClear();
    keriClientMock.removeMemberFromOrgMultisig.mockClear();
    keriClientMock.revokeCredential.mockClear();
    keriClientMock.syncGroupFromWitnesses.mockClear();
  });

  it('runs the reverse rotation then re-issues Membership at the member role', async () => {
    wallet.push({
      sad: { d: 'EOLD', s: MEMBERSHIP_SCHEMA, a: { i: 'DMEMBER', name: 'Kahu R', role: 'operator' } },
      status: { et: 'iss', s: '0' },
    });
    const ok = await useAdminActions().demoteSteward('DMEMBER', 'Member');
    expect(ok).toBe(true);
    // Sync-before-act ran, then the reverse rotation, with the org alias +
    // demoted AID + the acting steward's personal AID.
    expect(keriClientMock.syncGroupFromWitnesses).toHaveBeenCalledWith('ORGAID');
    expect(keriClientMock.removeMemberFromOrgMultisig).toHaveBeenCalledWith(
      'org',
      'DMEMBER',
      'admin',
      expect.objectContaining({ signal: expect.anything() }),
    );
    // Credential reverted to the member role.
    expect(keriClientMock.revokeCredential).toHaveBeenCalledWith('ORGAID', 'EOLD');
    expect(issueCredential.mock.calls[0]![4]).toMatchObject({ role: 'member' });
  });

  it('reports a cancellation when the reverse rotation is cancelled mid co-signer wait', async () => {
    keriClientMock.removeMemberFromOrgMultisig.mockRejectedValueOnce(new RotationCancelled());
    const actions = useAdminActions();
    const ok = await actions.demoteSteward('DMEMBER', 'Member');
    expect(ok).toBe(false);
    expect(actions.error.value).toContain('Demotion cancelled');
    // The group was not rotated to drop the steward, so no credential revert ran.
    expect(issueCredential).not.toHaveBeenCalled();
    expect(actions.pendingRotation.value).toBeNull();
  });

  it('refuses to demote yourself', async () => {
    const actions = useAdminActions();
    const ok = await actions.demoteSteward('DADMIN', 'Member');
    expect(ok).toBe(false);
    expect(keriClientMock.removeMemberFromOrgMultisig).not.toHaveBeenCalled();
    expect(actions.error.value).toContain('cannot demote themselves');
  });
});

describe('cancel a pending promotion (#872)', () => {
  beforeEach(() => {
    wallet.length = 0;
    issueCredential.mockClear();
    keriClientMock.addMemberRound1.mockClear();
    keriClientMock.addMemberRound2.mockClear();
    keriClientMock.waitForMemberRotation.mockReset().mockResolvedValue(undefined);
  });

  it('stops before round 2 when the between-rounds wait is cancelled', async () => {
    keriClientMock.waitForMemberRotation.mockRejectedValueOnce(new RotationCancelled());
    const actions = useAdminActions();
    const ok = await actions.upgradeMemberToSteward('DMEMBER', 'Founding Member', undefined, {
      signal: AbortSignal.abort(),
    });
    expect(ok).toBe(false);
    // Round 1 started, round 2 never committed, credential never re-issued.
    expect(keriClientMock.addMemberRound1).toHaveBeenCalledTimes(1);
    expect(keriClientMock.addMemberRound2).not.toHaveBeenCalled();
    expect(issueCredential).not.toHaveBeenCalled();
    // Reported as a cancellation, not a hard failure.
    expect(actions.error.value).toContain('cancelled');
    // The marker is cleared so a later rotation can start.
    expect(actions.pendingRotation.value).toBeNull();
  });

  it('any surface can cancel the in-flight rotation via cancelRotation()', async () => {
    // A hanging wait that resolves only when its signal aborts — the shape of
    // the real waitForMemberRotation, which throws RotationCancelled on abort.
    keriClientMock.waitForMemberRotation.mockImplementationOnce(
      (_aid: string, _sn: string, opts: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          const fail = () => reject(new RotationCancelled());
          if (opts.signal?.aborted) fail();
          else opts.signal?.addEventListener('abort', fail, { once: true });
        }),
    );
    const actions = useAdminActions();
    const promise = actions.upgradeMemberToSteward('DMEMBER', 'Founding Member');
    // The pending marker is visible to every surface while it waits.
    await vi.waitFor(() => expect(keriClientMock.waitForMemberRotation).toHaveBeenCalled());
    expect(actions.pendingRotation.value).toMatchObject({ kind: 'promote', targetAid: 'DMEMBER' });
    // A different surface (another useAdminActions() instance) cancels it.
    expect(useAdminActions().cancelRotation()).toBe(true);
    expect(await promise).toBe(false);
    expect(keriClientMock.addMemberRound2).not.toHaveBeenCalled();
    expect(actions.pendingRotation.value).toBeNull();
  });
});

describe('a second rotation is refused while one waits (#872)', () => {
  beforeEach(() => {
    wallet.length = 0;
    issueCredential.mockClear();
    keriClientMock.addMemberRound1.mockClear();
    keriClientMock.addMemberRound2.mockClear();
    keriClientMock.removeMemberFromOrgMultisig.mockClear();
    keriClientMock.waitForMemberRotation.mockReset().mockResolvedValue(undefined);
  });

  it('refuses a concurrent demotion while a promotion holds the group', async () => {
    const actions = useAdminActions();
    // Start a promotion and let it reach the between-rounds wait (hang there
    // until cancelled, the shape of the real wait).
    keriClientMock.waitForMemberRotation.mockImplementationOnce(
      (_aid: string, _sn: string, opts: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          const fail = () => reject(new RotationCancelled());
          if (opts.signal?.aborted) fail();
          else opts.signal?.addEventListener('abort', fail, { once: true });
        }),
    );
    const first = actions.upgradeMemberToSteward('DMEMBER', 'Founding Member');
    await vi.waitFor(() => expect(keriClientMock.waitForMemberRotation).toHaveBeenCalled());
    expect(actions.pendingRotation.value).toMatchObject({ kind: 'promote' });

    // A second rotation (a demotion, even of a different member) is refused.
    const second = await actions.demoteSteward('DOTHER', 'Member');
    expect(second).toBe(false);
    expect(actions.error.value).toContain('already in progress');
    expect(keriClientMock.removeMemberFromOrgMultisig).not.toHaveBeenCalled();

    // Clean up: cancel the first so the hanging wait resolves.
    actions.cancelRotation();
    await first.catch(() => {});
  });
});
