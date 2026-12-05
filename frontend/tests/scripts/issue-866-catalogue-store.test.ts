import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

// The catalogue store is the app's single cached view of the descriptor's
// credential catalogue (ADR 0311 §3). This pins acceptance #1 — a catalogue
// change in the descriptor is reflected after refresh — by driving the store
// over a mocked clientConfig whose catalogue changes between reads, and asserts
// refresh() clears the config cache and re-reads.

const { getCredentialCatalogue, clearClientConfigCache } = vi.hoisted(() => ({
  getCredentialCatalogue: vi.fn(),
  clearClientConfigCache: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('src/lib/clientConfig', () => ({ getCredentialCatalogue, clearClientConfigCache }));

import { useCatalogueStore } from 'src/stores/catalogue';
import type { CatalogueEntry } from 'src/lib/descriptor';

function entry(slug: string, over: Partial<CatalogueEntry> = {}): CatalogueEntry {
  return { slug, displayName: slug, description: '', look: {}, builtin: false, retired: false, ...over };
}

describe('catalogue store (#866, acceptance #1)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('loads the catalogue and exposes bySlug / offerable', async () => {
    getCredentialCatalogue.mockResolvedValueOnce([
      entry('membership', { builtin: true, displayName: 'Membership' }),
      entry('finance', { retired: true }),
    ]);
    const store = useCatalogueStore();
    await store.load();
    expect(store.loaded).toBe(true);
    expect(store.entries).toHaveLength(2);
    expect(store.bySlug('membership')?.displayName).toBe('Membership');
    // Retired entries are not offerable for new issuance.
    expect(store.offerable.map((e) => e.slug)).toEqual(['membership']);
  });

  it('reflects a descriptor catalogue change after refresh (clears the cache, re-reads)', async () => {
    getCredentialCatalogue
      .mockResolvedValueOnce([entry('administrator', { displayName: 'Administrator', builtin: true })])
      .mockResolvedValueOnce([entry('administrator', { displayName: 'Rangatira', builtin: true })]);
    const store = useCatalogueStore();

    await store.load();
    expect(store.bySlug('administrator')?.displayName).toBe('Administrator');

    await store.refresh();
    expect(clearClientConfigCache).toHaveBeenCalledOnce();
    // The republished display name is now reflected.
    expect(store.bySlug('administrator')?.displayName).toBe('Rangatira');
  });

  it('records an error without throwing when the read fails', async () => {
    getCredentialCatalogue.mockRejectedValueOnce(new Error('config server down'));
    const store = useCatalogueStore();
    await store.load();
    expect(store.error).toBe('config server down');
    expect(store.entries).toEqual([]);
  });
});
