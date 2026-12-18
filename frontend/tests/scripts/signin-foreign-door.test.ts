/**
 * The sign-in door check (#893, idss #2647). Every branded kit claims the one
 * `matou://` scheme, so the OS can open the wrong community's app for a sign-in
 * link. `isDoorForThisApp` is the decision the OS deep-link handler asks (the
 * in-app scanner does not — option B): a link's `door` belongs to this app only
 * when it is the app's home door or a door the member has already trusted.
 *
 * This drives the REAL knownDoors store (only secureStorage + the descriptor's
 * getSigninUrl are faked), so the home-door / trusted-door / foreign-door
 * branches are proven against the store's actual normalization.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

// In-memory secureStorage so the real knownDoors store persists without a browser.
const mem = new Map<string, string>();
vi.mock('src/lib/secureStorage', () => ({
  secureStorage: {
    getItem: vi.fn(async (k: string) => mem.get(k) ?? null),
    setItem: vi.fn(async (k: string, v: string) => void mem.set(k, v)),
    removeItem: vi.fn(async (k: string) => void mem.delete(k)),
  },
}));

// The baked descriptor's home door — resolved straight from the config when the
// store has not yet been seeded (the approve page seeds it only on mount).
let homeDoor: string | undefined = 'https://id.example.nz/login';
vi.mock('src/lib/clientConfig', () => ({
  getSigninUrl: vi.fn(async () => homeDoor),
}));

import { isDoorForThisApp } from 'src/lib/signin/foreignDoor';
import { useKnownDoorsStore } from 'src/stores/knownDoors';

describe('isDoorForThisApp (#893)', () => {
  beforeEach(() => {
    mem.clear();
    homeDoor = 'https://id.example.nz/login';
    setActivePinia(createPinia());
  });

  it('accepts the home door resolved from the descriptor, before the store is seeded', async () => {
    // The OS deep-link arrives before the approve page seeds the home door, so
    // the store is empty — the door must still be recognised from the config.
    expect(await isDoorForThisApp('https://id.example.nz/login')).toBe(true);
  });

  it('accepts the home door once the store has seeded it', async () => {
    const known = useKnownDoorsStore();
    await known.seedHome('https://id.example.nz/login', 'Home');
    expect(await isDoorForThisApp('https://id.example.nz/login')).toBe(true);
  });

  it('ignores a trailing slash either side (the store door rule)', async () => {
    expect(await isDoorForThisApp('https://id.example.nz/login/')).toBe(true);
    homeDoor = 'https://id.example.nz/login/';
    setActivePinia(createPinia());
    expect(await isDoorForThisApp('https://id.example.nz/login')).toBe(true);
  });

  it('accepts a door the member has already trusted', async () => {
    const known = useKnownDoorsStore();
    await known.seedHome('https://id.example.nz/login', 'Home');
    await known.trust('https://id.other.example.nz/login', 'Other');
    expect(await isDoorForThisApp('https://id.other.example.nz/login')).toBe(true);
  });

  it('refuses a door that is neither the home door nor a trusted one', async () => {
    expect(await isDoorForThisApp('https://id.other.example.nz/login')).toBe(false);
  });

  it('refuses every door when there is no descriptor and nothing trusted', async () => {
    homeDoor = undefined;
    expect(await isDoorForThisApp('https://id.example.nz/login')).toBe(false);
  });

  it('refuses an empty door', async () => {
    expect(await isDoorForThisApp('')).toBe(false);
  });
});
