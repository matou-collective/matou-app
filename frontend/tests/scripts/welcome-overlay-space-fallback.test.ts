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

// Walk the fake clock past the identity sleep(300) and the community /
// credential retry loops (up to 6 attempts × 2000ms each on a failing access
// check). The composable is a static import, so there is no cold dynamic import
// to stall under fake timers. advanceTimersByTimeAsync flushes the microtask
// queue between ticks, so the mocked awaits (backend set, fallback run, space
// fetch) all resolve.
async function settle() {
  for (let i = 0; i < 20; i++) {
    await vi.advanceTimersByTimeAsync(2000);
  }
}

describe('WelcomeOverlayScreen first-steward fallback on recover (#887)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    communityAccess = false;
    fallbackRun.mockReset();
    verifyCommunityAccess.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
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
    await settle();

    expect(fallbackRun).toHaveBeenCalledTimes(1);
    expect(wrapper.vm.allChecksPassed).toBe(true);
    // The old misleading failure never appears.
    expect(wrapper.text()).not.toContain('backend may need reconfiguration');
  });

  it('non-steward whose community space is UNREACHABLE: told to wait for a steward (not a backend fault)', async () => {
    fallbackRun.mockResolvedValue({ action: 'none', reason: 'not-steward' });
    communityAccess = false;

    const Component = await importComponent();
    const wrapper = mount(Component);
    await settle();

    expect(wrapper.vm.allChecksPassed).toBe(false);
    expect(wrapper.text()).toContain('wait for a steward');
    expect(wrapper.text()).not.toContain('backend may need reconfiguration');
    // The access check still RAN — the fallback never pre-empts it.
    expect(verifyCommunityAccess).toHaveBeenCalled();
  });

  it('REGRESSION: a non-steward wallet whose space IS reachable still reaches the dashboard', async () => {
    // A descriptor can carry a non-empty `anysync` block with no recorded space
    // IDs (the coa-shared / dev config-server document, blank community.aid, so
    // no wallet is a steward) yet still have a reachable community space. The
    // fallback reports `not-steward`, but the access check passes, so the wallet
    // must land on the dashboard — NOT dead-end on "wait for a steward".
    fallbackRun.mockResolvedValue({ action: 'none', reason: 'not-steward' });
    communityAccess = true;

    const Component = await importComponent();
    const wrapper = mount(Component);
    await settle();

    expect(wrapper.vm.allChecksPassed).toBe(true);
    expect(verifyCommunityAccess).toHaveBeenCalled();
    expect(wrapper.text()).not.toContain('wait for a steward');
  });

  it('steward whose fallback did not finish AND space unreachable: names the real cause, not a backend fault', async () => {
    fallbackRun.mockResolvedValue({ action: 'fallback', result: { outcome: 'unreachable' } });
    communityAccess = false;

    const Component = await importComponent();
    const wrapper = mount(Component);
    await settle();

    expect(wrapper.vm.allChecksPassed).toBe(false);
    expect(wrapper.text()).toContain("haven't been set up yet");
    expect(wrapper.text()).not.toContain('backend may need reconfiguration');
  });

  it('already-recorded descriptor: the fallback is a no-op and the normal access check runs', async () => {
    fallbackRun.mockResolvedValue({ action: 'none', reason: 'already-recorded' });
    communityAccess = true;

    const Component = await importComponent();
    const wrapper = mount(Component);
    await settle();

    expect(wrapper.vm.allChecksPassed).toBe(true);
    expect(verifyCommunityAccess).toHaveBeenCalled();
  });

  it('no content layer AND space unreachable: keeps the original backend-reconfiguration wording', async () => {
    fallbackRun.mockResolvedValue({ action: 'none', reason: 'no-content-layer' });
    communityAccess = false;

    const Component = await importComponent();
    const wrapper = mount(Component);
    await settle();

    expect(wrapper.vm.allChecksPassed).toBe(false);
    expect(wrapper.text()).toContain('backend may need reconfiguration');
    expect(wrapper.text()).not.toContain('wait for a steward');
  });
});
