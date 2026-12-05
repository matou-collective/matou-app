/**
 * KERIClient.removeMemberFromOrgMultisig guards (idss ADR 0311 d.13, #872):
 * the reverse-rotation refusals that run BEFORE anything is rotated — the
 * 1-of-1 floor, the self-demotion refusal, the stale-non-signer idempotent
 * no-op, and the conservative non-last-signer reorder guard. The group
 * rotation itself needs live KERIA (verified on a demo community per the
 * ticket's acceptance); these are the deterministic guards around it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { KERIClient } from 'src/lib/keri/client';

vi.mock('src/lib/secureStorage', () => ({
  secureStorage: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}) },
}));

const GROUP = 'EGROUP00000000000000000000000000000000000000';
const ADMIN = 'DADMIN00000000000000000000000000000000000000';
const STEWARD = 'DSTEWARD000000000000000000000000000000000000';
const THIRD = 'DTHIRD00000000000000000000000000000000000000';
const GHOST = 'DGHOST00000000000000000000000000000000000000';

type Signer = { aid: string; state: Record<string, unknown> };

function setup(signers: Signer[], opts: { wits?: string[] } = {}) {
  const wits = opts.wits ?? ['WIT1'];
  const kc = new KERIClient();
  const get = vi.fn(async (name: string) => {
    if (name === 'org') return { name: 'org', prefix: GROUP, state: { b: wits } };
    if (name === 'adminName') return { name: 'adminName', prefix: ADMIN, state: { s: '1' } };
    return { name, prefix: name, state: {} };
  });
  (kc as unknown as { client: unknown }).client = {
    state: vi.fn(async () => ({})),
    identifiers: () => ({ get }),
  };
  (kc as unknown as { connected: boolean }).connected = true;
  const rotateSpy = vi.spyOn(kc, 'rotatePersonalAid').mockResolvedValue('1' as never);
  vi.spyOn(kc, 'currentGroupSigners').mockResolvedValue(signers);
  return { kc, rotateSpy };
}

const sig = (aid: string): Signer => ({ aid, state: {} });

describe('removeMemberFromOrgMultisig guards (#872)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses when the org has no witnesses', async () => {
    const { kc, rotateSpy } = setup([sig(ADMIN), sig(STEWARD)], { wits: [] });
    await expect(kc.removeMemberFromOrgMultisig('org', STEWARD, 'adminName')).rejects.toThrow(/without witnesses/);
    expect(rotateSpy).not.toHaveBeenCalled();
  });

  it('refuses the 1-of-1 floor — the last steward cannot be demoted', async () => {
    // A sole signer is necessarily the acting steward (signers[0] === admin).
    const { kc, rotateSpy } = setup([sig(ADMIN)]);
    await expect(kc.removeMemberFromOrgMultisig('org', ADMIN, 'adminName')).rejects.toThrow(/single steward/);
    expect(rotateSpy).not.toHaveBeenCalled();
  });

  it('refuses self-demotion in a multi-steward group', async () => {
    const { kc, rotateSpy } = setup([sig(ADMIN), sig(STEWARD)]);
    await expect(kc.removeMemberFromOrgMultisig('org', ADMIN, 'adminName')).rejects.toThrow(/cannot demote themselves/);
    expect(rotateSpy).not.toHaveBeenCalled();
  });

  it('is an idempotent no-op when the target is not a signer (stale credential)', async () => {
    const { kc, rotateSpy } = setup([sig(ADMIN), sig(STEWARD)]);
    await expect(kc.removeMemberFromOrgMultisig('org', GHOST, 'adminName')).resolves.toBeUndefined();
    // No rotation happened — the caller goes on to revert the credential.
    expect(rotateSpy).not.toHaveBeenCalled();
  });

  it('refuses a multi-steward demotion that would leave other co-signers (3+ group)', async () => {
    // A 3-steward group: demoting any one leaves another steward as a co-signer,
    // which the two-party acceptance scope does not cover.
    const { kc, rotateSpy } = setup([sig(ADMIN), sig(STEWARD), sig(THIRD)]);
    await expect(kc.removeMemberFromOrgMultisig('org', STEWARD, 'adminName')).rejects.toThrow(/other steward/);
    await expect(kc.removeMemberFromOrgMultisig('org', THIRD, 'adminName')).rejects.toThrow(/other steward/);
    expect(rotateSpy).not.toHaveBeenCalled();
  });

  it('refuses when the acting steward is not the first signer', async () => {
    const { kc, rotateSpy } = setup([sig(STEWARD), sig(ADMIN)]);
    await expect(kc.removeMemberFromOrgMultisig('org', ADMIN, 'adminName')).rejects.toThrow(/not the first signer/);
    expect(rotateSpy).not.toHaveBeenCalled();
  });
});
