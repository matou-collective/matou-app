import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import type { CatalogueEntry } from 'src/lib/descriptor';

const getCredentialCatalogue = vi.fn();
const clearClientConfigCache = vi.fn(async () => undefined);
vi.mock('src/lib/clientConfig', () => ({
  getCredentialCatalogue: () => getCredentialCatalogue(),
  clearClientConfigCache: () => clearClientConfigCache(),
}));

import { useCatalogueStore } from 'src/stores/catalogue';

const entry = (look: CatalogueEntry['look']): CatalogueEntry => ({
  slug: 'kaitiaki', displayName: 'Kaitiaki', description: '', look, builtin: false, retired: false,
});
const stale = [entry({ icon: 'sprout' })];
const fresh = [entry({})];
const patch = (es: CatalogueEntry[]) => es.map((e) => ({ ...e, look: {} }));
const reflects = (es: CatalogueEntry[]) => !es[0]?.look.icon;

beforeEach(() => {
  setActivePinia(createPinia());
  getCredentialCatalogue.mockReset();
  clearClientConfigCache.mockClear();
});

describe('catalogue store settle', () => {
  it('shows the write at once and keeps re-reading past a stale descriptor', async () => {
    const store = useCatalogueStore();
    store.entries = stale;
    getCredentialCatalogue.mockResolvedValueOnce(stale).mockResolvedValueOnce(fresh);
    const done = store.settle(patch, reflects, [0, 0, 0]);
    expect(store.entries[0].look.icon).toBeUndefined();
    await done;
    expect(getCredentialCatalogue).toHaveBeenCalledTimes(2);
    expect(store.entries).toEqual(fresh);
  });

  it('never lets a stale read overwrite the write, and leaves the cache empty', async () => {
    const store = useCatalogueStore();
    store.entries = stale;
    getCredentialCatalogue.mockResolvedValue(stale);
    await store.settle(patch, reflects, [0, 0]);
    expect(store.entries[0].look.icon).toBeUndefined();
    expect(clearClientConfigCache).toHaveBeenCalledTimes(3);
  });
});
