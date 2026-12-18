/**
 * The founder's name/email reaching their SharedProfile (#903).
 *
 * Part 1 — the space-creation request body carries the founder's name/email
 * (read off their Membership credential) so the backend seeds a named profile.
 * Part 2 — the boot backfill decision fills a blank SharedProfile name/email
 * from the held Membership credential, and never overwrites a name the member
 * has set.
 */
import { describe, it, expect, vi } from 'vitest';
import { parseDescriptor } from 'src/lib/descriptor';
import { communitySpacesRequestBody } from 'src/lib/spaces/fallback';
import {
  credentialIdentity,
  type HeldCredential,
} from 'src/lib/signin/credential';
import {
  decideProfileBackfill,
  findOwnMembership,
} from 'src/lib/profile/backfill';
import { useProfileBackfill, type ProfileBackfillDeps } from 'src/composables/useProfileBackfill';
import type { ObjectPayload } from 'src/lib/api/client';

import goldenAnysync from './fixtures/descriptor/golden-anysync.json';

const COMMUNITY = 'ECommunityGroupAID000000000000000000000000000';
const MEMBERSHIP = 'EMembershipSchemaSAID00000000000000000000000';
const ME = 'EOperatorBenAID00000000000000000000000000000';

const membershipCred: HeldCredential = {
  sad: {
    d: 'ECred',
    i: COMMUNITY,
    s: MEMBERSHIP,
    a: { i: ME, role: 'operator', name: 'Ben Tairea', email: 'ben@whakatohea.nz' },
  },
};

describe('communitySpacesRequestBody (part 1)', () => {
  it('carries the founder name/email beside the AIDs', () => {
    const body = communitySpacesRequestBody(parseDescriptor(goldenAnysync), ME, {
      name: 'Ben Tairea',
      email: 'ben@whakatohea.nz',
    });
    expect(body).toEqual({
      orgAid: COMMUNITY,
      orgName: 'Whakatōhea',
      adminAid: ME,
      adminName: 'Ben Tairea',
      adminEmail: 'ben@whakatohea.nz',
    });
  });

  it('a credential with no name/email sends blank admin fields (no crash)', () => {
    const body = communitySpacesRequestBody(parseDescriptor(goldenAnysync), ME, { name: '', email: '' });
    expect(body.adminName).toBe('');
    expect(body.adminEmail).toBe('');
  });
});

describe('credentialIdentity', () => {
  it('reads and trims name/email off the Membership credential', () => {
    expect(credentialIdentity(membershipCred)).toEqual({ name: 'Ben Tairea', email: 'ben@whakatohea.nz' });
  });

  it('a nullish or nameless credential reads as blank', () => {
    expect(credentialIdentity(null)).toEqual({ name: '', email: '' });
    expect(credentialIdentity({ sad: { a: { i: ME } } })).toEqual({ name: '', email: '' });
  });
});

describe('decideProfileBackfill (part 2 decision)', () => {
  it('fills both when the profile is blank and the credential carries both', () => {
    expect(
      decideProfileBackfill({ displayName: '', publicEmail: '' }, { name: 'Ben', email: 'ben@x.nz' }),
    ).toEqual({ displayName: 'Ben', publicEmail: 'ben@x.nz' });
  });

  it('fills only the name when the credential carries no email', () => {
    expect(
      decideProfileBackfill({ displayName: '', publicEmail: '' }, { name: 'Ben', email: '' }),
    ).toEqual({ displayName: 'Ben' });
  });

  it('leaves a set email alone, filling only the name', () => {
    expect(
      decideProfileBackfill({ displayName: '', publicEmail: 'mine@x.nz' }, { name: 'Ben', email: 'ben@x.nz' }),
    ).toEqual({ displayName: 'Ben' });
  });

  it('never overwrites a name the member has set', () => {
    expect(
      decideProfileBackfill({ displayName: 'Chosen', publicEmail: '' }, { name: 'Ben', email: 'ben@x.nz' }),
    ).toBeNull();
  });

  it('a whitespace-only name counts as unset and is filled', () => {
    expect(
      decideProfileBackfill({ displayName: '   ', publicEmail: '' }, { name: 'Ben', email: '' }),
    ).toEqual({ displayName: 'Ben' });
  });

  it('a credential with no name changes nothing', () => {
    expect(
      decideProfileBackfill({ displayName: '', publicEmail: '' }, { name: '', email: 'ben@x.nz' }),
    ).toBeNull();
  });
});

describe('findOwnMembership', () => {
  it('finds this member\'s Membership, preferring the one that carries a name', () => {
    const nameless: HeldCredential = { sad: { d: 'E0', i: COMMUNITY, s: MEMBERSHIP, a: { i: ME } } };
    const found = findOwnMembership([nameless, membershipCred], {
      membershipSchema: MEMBERSHIP,
      holderAid: ME,
    });
    expect(found?.sad?.d).toBe('ECred');
  });

  it('skips a komiti credential and someone else\'s credential', () => {
    const komiti: HeldCredential = {
      sad: { d: 'E1', i: COMMUNITY, s: MEMBERSHIP, a: { i: ME, committee: 'administrator', name: 'X' } },
    };
    const other: HeldCredential = {
      sad: { d: 'E2', i: COMMUNITY, s: MEMBERSHIP, a: { i: 'EOther', name: 'Y' } },
    };
    expect(findOwnMembership([komiti, other], { membershipSchema: MEMBERSHIP, holderAid: ME })).toBeNull();
  });
});

function sharedProfile(data: Record<string, unknown>): ObjectPayload {
  return { id: 'profile-1', type: 'SharedProfile', ownerKey: ME, data, timestamp: 0, version: 1 };
}

function deps(over: Partial<ProfileBackfillDeps> = {}): ProfileBackfillDeps {
  return {
    getDescriptor: vi.fn(async () => parseDescriptor(goldenAnysync)),
    listCredentials: vi.fn(async () => [membershipCred]),
    holderAid: () => ME,
    getSharedProfile: vi.fn(async () => sharedProfile({ aid: ME, displayName: '', publicEmail: '' })),
    saveProfile: vi.fn(async () => ({ success: true })),
    ...over,
  };
}

describe('useProfileBackfill.run (part 2 orchestration)', () => {
  it('fills a blank profile and preserves its other fields', async () => {
    const d = deps({
      getSharedProfile: vi.fn(async () =>
        sharedProfile({ aid: ME, displayName: '', publicEmail: '', status: 'approved', bio: 'kept' }),
      ),
    });
    const action = await useProfileBackfill(d).run();
    expect(action).toEqual({ action: 'filled', displayName: 'Ben Tairea', emailFilled: true });
    expect(d.saveProfile).toHaveBeenCalledWith('profile-1', {
      aid: ME,
      displayName: 'Ben Tairea',
      publicEmail: 'ben@whakatohea.nz',
      status: 'approved',
      bio: 'kept',
    });
  });

  it('supplies the required status when the seeded founder profile omits it', async () => {
    // HandleCreateCommunity seeds the founder SharedProfile without `status`,
    // which is Required by the schema — the full-replace write would 400 unless
    // the backfill fills it (#903). The founder is an approved member.
    const d = deps({
      getSharedProfile: vi.fn(async () => sharedProfile({ aid: ME, displayName: '', publicEmail: '' })),
    });
    const action = await useProfileBackfill(d).run();
    expect(action.action).toBe('filled');
    const [, data] = (d.saveProfile as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(data).toMatchObject({ displayName: 'Ben Tairea', status: 'approved' });
  });

  it('never overwrites a status the profile already carries', async () => {
    const d = deps({
      getSharedProfile: vi.fn(async () => sharedProfile({ aid: ME, displayName: '', publicEmail: '', status: 'pending' })),
    });
    await useProfileBackfill(d).run();
    const [, data] = (d.saveProfile as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect((data as { status: string }).status).toBe('pending');
  });

  it('a rejected write surfaces as write-failed, never a false "filled"', async () => {
    const d = deps({
      saveProfile: vi.fn(async () => ({ success: false, error: 'validation failed' })),
    });
    expect(await useProfileBackfill(d).run()).toEqual({ action: 'none', reason: 'write-failed' });
  });

  it('leaves a set name alone without even listing credentials', async () => {
    const d = deps({
      getSharedProfile: vi.fn(async () => sharedProfile({ aid: ME, displayName: 'Chosen', publicEmail: '' })),
    });
    const action = await useProfileBackfill(d).run();
    expect(action).toEqual({ action: 'none', reason: 'no-fill' });
    expect(d.listCredentials).not.toHaveBeenCalled();
    expect(d.saveProfile).not.toHaveBeenCalled();
  });

  it('no SharedProfile → no-op', async () => {
    const d = deps({ getSharedProfile: vi.fn(async () => null) });
    expect(await useProfileBackfill(d).run()).toEqual({ action: 'none', reason: 'no-profile' });
  });

  it('no Membership credential → no-op', async () => {
    const d = deps({ listCredentials: vi.fn(async () => []) });
    expect(await useProfileBackfill(d).run()).toEqual({ action: 'none', reason: 'not-steward-member' });
    expect(d.saveProfile).not.toHaveBeenCalled();
  });

  it('a Membership with no name changes nothing', async () => {
    const nameless: HeldCredential = { sad: { d: 'E0', i: COMMUNITY, s: MEMBERSHIP, a: { i: ME } } };
    const d = deps({ listCredentials: vi.fn(async () => [nameless]) });
    expect(await useProfileBackfill(d).run()).toEqual({ action: 'none', reason: 'no-fill' });
    expect(d.saveProfile).not.toHaveBeenCalled();
  });

  it('an unreadable descriptor is a safe no-op', async () => {
    const d = deps({
      getDescriptor: vi.fn(async () => {
        throw new Error('config server down');
      }),
    });
    expect(await useProfileBackfill(d).run()).toEqual({ action: 'none', reason: 'no-descriptor' });
  });
});
