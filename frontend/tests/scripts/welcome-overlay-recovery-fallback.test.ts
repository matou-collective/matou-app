// @vitest-environment happy-dom
/**
 * WelcomeOverlayScreen runs the first steward's space-creation fallback (#534)
 * inside the recovery checks (#862).
 *
 * A founder recovering on a fresh install against a descriptor whose any-sync
 * block names no space IDs used to dead-end on "No community space found": the
 * fallback that creates and records the three spaces only ran on the
 * restart/boot path, so the user had to quit and reopen the app. These tests
 * pin the fix — the recovery checks now invoke `useSpaceFallback().run()`
 * before the community-space check — across the four gated outcomes:
 *
 *  1. steward holds the credential → the fallback creates/records the spaces,
 *     the backend identity is re-set with the new IDs, and the community check
 *     passes without a restart (AC1);
 *  2. a non-steward → the fallback is a no-op, today's behaviour is unchanged,
 *     nothing extra is created or posted (AC2);
 *  3. the descriptor already records the spaces → no-op, nothing created or
 *     posted (AC3, the #645 fill still applies);
 *  4. a fallback failure never throws into the checks — the existing failure
 *     shows and Retry still works (AC4).
 *
 * All of the component's collaborators (stores, KERI client, API client, secure
 * storage, the fallback composable) are mocked so the flow is driven entirely
 * by the mocked fallback outcome and setBackendIdentity responses.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

// Drive the async checks forward: advance the fake timers in steps and flush
// the microtask/promise queues (the dynamic import() of the fallback composable
// settles off the timer queue) so every await in runRecoveryChecks resolves.
async function settle(totalMs = 20000) {
  for (let elapsed = 0; elapsed < totalMs; elapsed += 500) {
    await vi.advanceTimersByTimeAsync(500);
    await flushPromises();
  }
}

const OK = { success: true, peerId: 'peer', privateSpaceId: 'sp' };

// Community access is false until the backend identity is re-set with a
// non-empty community space id — exactly what the fallback's re-set produces.
let communityAccess = false;
const setBackendIdentity = vi.fn(async (opts: { communitySpaceId?: string }) => {
  if (opts.communitySpaceId) communityAccess = true;
  return OK;
});
const getSyncStatus = vi.fn(async () => ({
  community: { hasObjectTree: false, profileCount: 0 },
  readOnly: { hasObjectTree: false, profileCount: 0 },
}));
const getProfiles = vi.fn(async () => []);

vi.mock('src/lib/api/client', () => ({
  setBackendIdentity: (...a: unknown[]) => setBackendIdentity(...(a as [{ communitySpaceId?: string }])),
  getSyncStatus: (...a: unknown[]) => getSyncStatus(...a),
  getProfiles: (...a: unknown[]) => getProfiles(...a),
}));

vi.mock('src/lib/secureStorage', () => ({
  secureStorage: { getItem: vi.fn(async () => 'test mnemonic phrase') },
}));

const fetchUserSpaces = vi.fn(async () => {});
const verifyCommunityAccess = vi.fn(async () => communityAccess);
vi.mock('stores/identity', () => ({
  useIdentityStore: () => ({
    hasIdentity: true,
    currentAID: { prefix: 'EAID-founder', name: 'Aroha' },
    hasPendingSpaceAccess: false,
    fetchUserSpaces,
    verifyCommunityAccess,
  }),
}));

vi.mock('stores/onboarding', () => ({
  useOnboardingStore: () => ({ onboardingPath: 'recover', profile: { name: 'Aroha' } }),
}));

// The descriptor names no spaces yet — the backend identity starts with empty
// community space ids, so community access is false until the fallback records.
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

// The fallback composable, mocked. Each test sets the outcome run() returns.
const fallbackRun = vi.fn();
vi.mock('src/composables/useSpaceFallback', () => ({
  useSpaceFallback: () => ({ run: fallbackRun }),
}));

async function importComponent() {
  return (await import('src/components/onboarding/WelcomeOverlayScreen.vue')).default;
}

function statusOf(wrapper: Awaited<ReturnType<typeof mount>>, id: string): string {
  const checks = (wrapper.vm as unknown as { checks: { id: string; status: string }[] }).checks;
  return checks.find((c) => c.id === id)!.status;
}

describe('WelcomeOverlayScreen recovery space-fallback (#862)', () => {
  beforeEach(async () => {
    vi.resetModules();
    // Warm the component transform under real timers so vite's transform is
    // cached before the fake-timer section (a cold transform settling off the
    // timer queue would otherwise delay the first run's checks).
    await importComponent();
    vi.useFakeTimers();
    communityAccess = false;
    setBackendIdentity.mockClear();
    fetchUserSpaces.mockClear();
    verifyCommunityAccess.mockClear();
    fallbackRun.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a steward recovering against a no-spaces descriptor passes community access without a restart (AC1)', async () => {
    // The fallback created and recorded the three spaces.
    fallbackRun.mockResolvedValue({
      action: 'fallback',
      result: { outcome: 'created', spaces: { communitySpaceId: 'cs', readOnlySpaceId: 'ro', adminSpaceId: 'adm' } },
    });

    const Component = await importComponent();
    const wrapper = mount(Component);

    // identity sleep(300) -> backend check -> fallback -> community check.
    await settle();

    expect(fallbackRun).toHaveBeenCalledTimes(1);
    // Backend identity re-set after the fallback with the recorded space ids.
    expect(setBackendIdentity).toHaveBeenCalledTimes(2);
    expect(setBackendIdentity.mock.calls[1]![0]).toMatchObject({
      communitySpaceId: 'cs',
      readOnlySpaceId: 'ro',
      adminSpaceId: 'adm',
    });
    expect(statusOf(wrapper, 'community')).toBe('passed');

    wrapper.unmount();
  });

  it('a non-steward recovering against the same descriptor sees today\'s behaviour — nothing created or posted (AC2)', async () => {
    fallbackRun.mockResolvedValue({ action: 'none', reason: 'not-steward' });

    const Component = await importComponent();
    const wrapper = mount(Component);

    // identity + backend + fallback, then the 6-attempt community backoff.
    await settle();

    expect(fallbackRun).toHaveBeenCalledTimes(1);
    // Only Check 2's set — no second (fallback) re-set.
    expect(setBackendIdentity).toHaveBeenCalledTimes(1);
    expect(statusOf(wrapper, 'community')).toBe('failed');
    const community = (wrapper.vm as unknown as { checks: { id: string; error: string | null }[] }).checks
      .find((c) => c.id === 'community')!;
    expect(community.error).toContain('No community space found');

    wrapper.unmount();
  });

  it('a descriptor that already records the spaces is a no-op — nothing created or posted (AC3)', async () => {
    fallbackRun.mockResolvedValue({ action: 'none', reason: 'already-recorded' });
    // Spaces already recorded means access is reachable from the start.
    communityAccess = true;

    const Component = await importComponent();
    const wrapper = mount(Component);

    await settle();

    expect(fallbackRun).toHaveBeenCalledTimes(1);
    expect(setBackendIdentity).toHaveBeenCalledTimes(1); // no fallback re-set
    expect(statusOf(wrapper, 'community')).toBe('passed');

    wrapper.unmount();
  });

  it('a fallback failure never throws into the checks; the existing failure shows and Retry works (AC4)', async () => {
    fallbackRun.mockRejectedValue(new Error('door unreachable'));

    const Component = await importComponent();
    const wrapper = mount(Component);

    await settle();

    expect(fallbackRun).toHaveBeenCalledTimes(1);
    // The thrown fallback was swallowed; the community check still ran and
    // failed with today's message rather than crashing the flow.
    expect(statusOf(wrapper, 'community')).toBe('failed');

    // Retry is offered and re-runs the checks (fallback now recovers).
    expect(wrapper.find('.retry-btn').exists()).toBe(true);
    fallbackRun.mockResolvedValue({
      action: 'fallback',
      result: { outcome: 'created', spaces: { communitySpaceId: 'cs', readOnlySpaceId: 'ro', adminSpaceId: 'adm' } },
    });
    await wrapper.find('.retry-btn').trigger('click');
    await settle();

    expect(fallbackRun).toHaveBeenCalledTimes(2);
    expect(statusOf(wrapper, 'community')).toBe('passed');

    wrapper.unmount();
  });
});
