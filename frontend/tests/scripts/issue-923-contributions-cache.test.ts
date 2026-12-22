import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useContributionsStore } from 'src/stores/contributions';
import type { Contribution } from 'src/lib/api/contributions';

/**
 * #923 — the Contributions page re-fetched the entire list (full-screen
 * spinner) on every mount, so returning to it after accepting an offer made
 * the user wait again each time. The store now serves the cached, in-place
 * patched list instantly and only revalidates (in the background, no spinner)
 * when it is stale.
 */

function stub(id: string, status = 'created'): Contribution {
  return {
    id,
    project_id: 'p',
    title: id,
    description: '',
    contribution_type: 'technical',
    priority: 'medium',
    status,
    objectives: [],
    deliverables: [],
    acceptance_criteria: [],
    skill_requirements: [],
    created_by: 'u',
    created_at: '',
    updated_at: '',
  };
}

function listResponse(contributions: Contribution[]) {
  return new Response(
    JSON.stringify({ contributions, total: contributions.length }),
    { status: 200 },
  );
}

describe('contributions store fetch cache (#923)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the full-screen spinner only on the first (empty) load', async () => {
    let resolveFetch!: (r: Response) => void;
    const fetchMock = vi.fn().mockImplementation(
      () => new Promise<Response>((res) => { resolveFetch = res; }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const store = useContributionsStore();
    expect(store.isLoading).toBe(false);

    const p = store.fetchContributions();
    // Empty list → foreground fetch flips the blocking loading state on.
    expect(store.isLoading).toBe(true);

    resolveFetch(listResponse([stub('a'), stub('b')]));
    await p;

    expect(store.isLoading).toBe(false);
    expect(store.contributions.map((c) => c.id)).toEqual(['a', 'b']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('skips the refetch entirely when the cached list is still fresh', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(listResponse([stub('a')])));
    vi.stubGlobal('fetch', fetchMock);

    const store = useContributionsStore();
    await store.fetchContributions();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Returning to the page immediately → no second network call, instant render.
    await store.fetchContributions();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.isLoading).toBe(false);
  });

  it('keeps an in-place-patched record on return without a refetch', async () => {
    const fetchMock = vi
      .fn()
      // initial list load
      .mockResolvedValueOnce(listResponse([stub('a', 'offered')]))
      // acceptOffer POST
      .mockResolvedValueOnce(new Response(JSON.stringify(stub('a', 'assigned')), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const store = useContributionsStore();
    await store.fetchContributions();
    await store.acceptOffer('a');
    expect(store.contributions[0]?.status).toBe('assigned');

    // Navigating back within the TTL serves the patched record, no refetch.
    await store.fetchContributions();
    expect(fetchMock).toHaveBeenCalledTimes(2); // list + accept only
    expect(store.contributions[0]?.status).toBe('assigned');
  });

  it('revalidates in the background (no spinner) once the cache is stale', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(listResponse([stub('a')]))
      .mockResolvedValueOnce(listResponse([stub('a'), stub('b')]));
    vi.stubGlobal('fetch', fetchMock);

    const store = useContributionsStore();
    await store.fetchContributions();

    // Advance past the freshness window.
    vi.advanceTimersByTime(31_000);

    const p = store.fetchContributions();
    // Data already present → no blocking spinner during the refresh.
    expect(store.isLoading).toBe(false);
    await p;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(store.contributions.map((c) => c.id)).toEqual(['a', 'b']);
  });

  it('force-reloads even when the cache is fresh', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(listResponse([stub('a')])));
    vi.stubGlobal('fetch', fetchMock);

    const store = useContributionsStore();
    await store.fetchContributions();
    await store.fetchContributions(undefined, { force: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the cached list and suppresses the error when a background refresh fails', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(listResponse([stub('a')]))
      .mockResolvedValueOnce(new Response('boom', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    const store = useContributionsStore();
    await store.fetchContributions();

    vi.advanceTimersByTime(31_000);
    await store.fetchContributions();

    // The failed background refresh neither blanks the list nor raises an error.
    expect(store.contributions.map((c) => c.id)).toEqual(['a']);
    expect(store.error).toBeNull();
  });

  it('surfaces the error on a first (empty) load failure', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('boom', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    const store = useContributionsStore();
    await store.fetchContributions();

    expect(store.error).toBe('Failed to list contributions');
    expect(store.contributions).toEqual([]);
  });
});
