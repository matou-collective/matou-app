// @vitest-environment happy-dom
/**
 * WelcomeOverlayScreen runs the first-steward space-creation fallback inside the
 * recovery checks (issue #887).
 *
 * A founder who recovers (or creates) their identity INSIDE the running app,
 * against a newly founded gateway whose descriptor carries a content layer but
 * names no space IDs yet (`spaces=false`), used to stop at check 3 ("Community
 * space access — No community space found — your backend may need
 * reconfiguration") because the first-steward fallback (#534) ran ONLY on the
 * boot path. Retry could not pass it; only closing and reopening the app did.
 *
 * These tests pin the fix: the recovery checks now invoke the SAME shared
 * fallback composable before the community-space check, so
 *  - a steward creates/records the spaces and reaches the dashboard in one run;
 *  - a non-steward arriving before the spaces exist is told to wait for a
 *    steward, not shown a backend fault.
 *
 * All collaborators are mocked; the flow is driven by the mocked fallback
 * action and the mocked community-access verdict.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';

const setBackendIdentity = vi.fn(async () => ({ success: true, peerId: 'peer' }));
const getSyncStatus = vi.fn(async () => ({
  community: { hasObjectTree: false, profileCount: 0 },
  readOnly: { hasObjectTree: false, profileCount: 0 },
}));
const getProfiles = vi.fn(async () => []);

vi.mock('src/lib/api/client', () => ({
  setBackendIdentity: (...a: unknown[]) => setBackendIdentity(...a),
  getSyncStatus: (...a: unknown[]) => getSyncStatus(...a),
  getProfiles: (...a: unknown[]) => getProfiles(...a),
}));

vi.mock('src/lib/secureStorage', () => ({
  secureStorage: { getItem: vi.fn(async () => 'test mnemonic phrase') },
}));

// Per-test knobs, read through the mock factories below so a test can flip them
// before mounting (the factories re-run on vi.resetModules()).
let communityAccess = false;

const fetchUserSpaces = vi.fn(async () => {});
const verifyCommunityAccess = vi.fn(async () => communityAccess);
vi.mock('stores/identity', () => ({
  useIdentityStore: () => ({
    hasIdentity: true,
    currentAID: { prefix: 'EAID-founder', name: 'Hemi' },
    hasPendingSpaceAccess: false,
    fetchUserSpaces,
    verifyCommunityAccess,
  }),
}));

vi.mock('stores/onboarding', () => ({
  useOnboardingStore: () => ({
    onboardingPath: 'recover',
    profile: { name: 'Hemi' },
  }),
}));

vi.mock('stores/app', () => ({
  useAppStore: () => ({
    orgAid: 'EORG',
    orgConfig: { communitySpaceId: '', readOnlySpaceId: '', adminSpaceId: '' },
  }),
}));

const MEMBERSHIP_SCHEMA = 'ESchemaMembership0000000000000000000000000000';
vi.mock('src/lib/clientConfig', () => ({
  getMembershipSchemaSaid: async () => MEMBERSHIP_SCHEMA,
}));

// The founder's wallet holds a valid Membership credential of the community's
// own schema, issued to their AID (so the final credential check passes).
vi.mock('src/lib/keri/client', () => ({
  useKERIClient: () => ({
    getSignifyClient: () => ({
      credentials: () => ({
        list: async () => [
          { sad: { d: 'cred-1', s: MEMBERSHIP_SCHEMA, a: { i: 'EAID-founder' } } },
        ],
      }),
    }),
  }),
}));

// The shared first-steward fallback — the whole point of #887 is that the
// Welcome recovery checks invoke THIS composable (the same one the boot path
// uses). Each test sets its return value.
const fallbackRun = vi.fn();
vi.mock('src/composables/useSpaceFallback', () => ({
  useSpaceFallback: () => ({ run: fallbackRun }),
}));

async function importComponent() {
  return (await import('src/components/onboarding/WelcomeOverlayScreen.vue')).default;
}

const realDelay = (ms: number) => new Promise(r => setTimeout(r, ms));

// Wait (real timers) until the recovery checks settle. The happy path only
// sleeps 300ms (the community / credential retry loops sleep only on a
// RE-attempt, which the mocks avoid, since access/credential succeed on the
// first try), and a dynamic import of the fallback composable resolves on real
// microtasks here. A short bounded poll covers both.
async function settle(wrapper: { vm: { allChecksPassed: boolean }; text: () => string }) {
  for (let i = 0; i < 60; i++) {
    await realDelay(25);
    if (wrapper.vm.allChecksPassed) return;
    if (/haven't been set up yet|Failed to|No community space found/.test(wrapper.text())) return;
  }
}

describe('WelcomeOverlayScreen first-steward fallback on recover (#887)', () => {
  beforeEach(() => {
    vi.resetModules();
    communityAccess = false;
    fallbackRun.mockReset();
    verifyCommunityAccess.mockClear();
  });

  it('steward: the fallback creates the spaces and recover reaches the dashboard in one run', async () => {
    // Fallback creates + records the spaces; community access then verifies.
    fallbackRun.mockResolvedValue({
      action: 'fallback',
      result: {
        outcome: 'created',
        spaces: { communitySpaceId: 'cs', readOnlySpaceId: 'ro', adminSpaceId: 'adm' },
      },
    });
    communityAccess = true;

    const Component = await importComponent();
    const wrapper = mount(Component);
    await settle(wrapper);

    expect(fallbackRun).toHaveBeenCalledTimes(1);
    expect(wrapper.vm.allChecksPassed).toBe(true);
    // The old misleading failure never appears.
    expect(wrapper.text()).not.toContain('backend may need reconfiguration');
  });

  it('non-steward: before the spaces exist, is told to wait for a steward (not a backend fault)', async () => {
    fallbackRun.mockResolvedValue({ action: 'none', reason: 'not-steward' });
    communityAccess = false;

    const Component = await importComponent();
    const wrapper = mount(Component);
    await settle(wrapper);

    expect(wrapper.vm.allChecksPassed).toBe(false);
    expect(wrapper.text()).toContain('wait for a steward');
    expect(wrapper.text()).not.toContain('backend may need reconfiguration');
    // We stopped at the community check: the community-access verdict was never
    // consulted (nobody can create the spaces but a steward).
    expect(verifyCommunityAccess).not.toHaveBeenCalled();
  });

  it('already-recorded descriptor: no fallback creation, the normal access check runs', async () => {
    fallbackRun.mockResolvedValue({ action: 'none', reason: 'already-recorded' });
    communityAccess = true;

    const Component = await importComponent();
    const wrapper = mount(Component);
    await settle(wrapper);

    expect(wrapper.vm.allChecksPassed).toBe(true);
    expect(verifyCommunityAccess).toHaveBeenCalled();
  });
});
