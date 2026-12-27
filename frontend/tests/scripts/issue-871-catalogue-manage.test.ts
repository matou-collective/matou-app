/**
 * The pure helpers behind managing the catalogue from the app — create, rename,
 * change-look, retire, delete (idss ADR 0311 d.4/d.6 + DDR 0312 d.3, this repo's
 * #871, spec §8).
 *
 * The load-bearing guards pinned here:
 *   - the slug is derived from the name and FIXED at first create (DDR 0217 r.2),
 *     folding te reo macrons to plain ascii;
 *   - a built-in (`membership` / `administrator`) is NEVER deletable (§8);
 *   - a partial update sends only the touched fields, so a rename cannot clobber
 *     the look and a retire cannot clobber the name (ADR 0311 d.4).
 */
import { describe, it, expect } from 'vitest';
import {
  CATALOGUE_CREATE_PATH,
  catalogueRenamePath,
  catalogueAppearancePath,
  catalogueRetirePath,
  catalogueDeletePath,
  BUILTIN_SLUGS,
  isDeletable,
  deriveSlug,
  validateDraft,
  buildCreatePayload,
  buildRenamePayload,
  buildAppearancePayload,
} from 'src/lib/keri/steward/catalogueManage';
import { MEMBERSHIP_SLUG, ADMINISTRATOR_SLUG } from 'src/lib/descriptor';

describe('catalogue routes (idss #2297, per-verb)', () => {
  it('pins the create route and the slug-keyed per-verb routes under api_url', () => {
    expect(CATALOGUE_CREATE_PATH).toBe('/steward/credentials');
    expect(catalogueRenamePath('harvest-partner')).toBe('/steward/credentials/harvest-partner/rename');
    expect(catalogueAppearancePath('harvest-partner')).toBe('/steward/credentials/harvest-partner/appearance');
    expect(catalogueRetirePath('harvest-partner')).toBe('/steward/credentials/harvest-partner/retire');
    expect(catalogueDeletePath('harvest-partner')).toBe('/steward/credentials/harvest-partner/delete');
  });

  it('url-encodes the slug in a path (a stray separator cannot break the segment)', () => {
    expect(catalogueRenamePath('a/b')).toBe('/steward/credentials/a%2Fb/rename');
  });
});

describe('deriveSlug (fixed at first create, DDR 0217 r.2)', () => {
  it('lower-cases, collapses non-alphanumerics to single hyphens, trims the ends', () => {
    expect(deriveSlug('Harvest Partner')).toBe('harvest-partner');
    expect(deriveSlug('  Kaitiaki  Pass!! ')).toBe('kaitiaki-pass');
    expect(deriveSlug('Board / Komiti 2026')).toBe('board-komiti-2026');
  });

  it('folds te reo macrons to plain ascii so the slug stays ascii', () => {
    expect(deriveSlug('Whakatōhea Rōpū')).toBe('whakatohea-ropu');
    expect(deriveSlug('Mātauranga')).toBe('matauranga');
  });

  it('yields an empty slug for a name with no slug characters', () => {
    expect(deriveSlug('!!!')).toBe('');
    expect(deriveSlug('   ')).toBe('');
  });
});

describe('validateDraft', () => {
  it('requires a name', () => {
    expect(validateDraft({ displayName: '' }, { isCreate: true })).toMatch(/needs a name/i);
    expect(validateDraft({ displayName: '   ' }, { isCreate: true })).toMatch(/needs a name/i);
  });

  it('refuses a name that makes no slug on create', () => {
    expect(validateDraft({ displayName: '???' }, { isCreate: true })).toMatch(/no letters or numbers/i);
  });

  it('refuses a slug that collides with an existing entry on create', () => {
    const existing = new Set(['harvest-partner']);
    expect(
      validateDraft({ displayName: 'Harvest  Partner' }, { isCreate: true, existingSlugs: existing }),
    ).toMatch(/already exists/i);
  });

  it('accepts a well-formed, non-colliding create', () => {
    expect(validateDraft({ displayName: 'Harvest Partner' }, { isCreate: true, existingSlugs: new Set() })).toBeNull();
  });

  it('on edit the slug is fixed, so only the name matters (no collision check)', () => {
    const existing = new Set(['harvest-partner']);
    expect(validateDraft({ displayName: 'Harvest Partner' }, { isCreate: false, existingSlugs: existing })).toBeNull();
    expect(validateDraft({ displayName: '' }, { isCreate: false })).toMatch(/needs a name/i);
  });
});

describe('isDeletable (built-ins are never deleted, §8)', () => {
  it('refuses the two built-ins by flag and by slug', () => {
    expect(BUILTIN_SLUGS.has(MEMBERSHIP_SLUG)).toBe(true);
    expect(BUILTIN_SLUGS.has(ADMINISTRATOR_SLUG)).toBe(true);
    expect(isDeletable({ slug: MEMBERSHIP_SLUG, builtin: true })).toBe(false);
    expect(isDeletable({ slug: ADMINISTRATOR_SLUG, builtin: true })).toBe(false);
    // Even a mis-flagged built-in slug is refused (belt-and-braces).
    expect(isDeletable({ slug: ADMINISTRATOR_SLUG, builtin: false })).toBe(false);
  });

  it('allows a community credential', () => {
    expect(isDeletable({ slug: 'harvest-partner', builtin: false })).toBe(true);
  });
});

describe('buildCreatePayload', () => {
  it('derives the slug, trims the fields and sends a cleaned look (snake_case on the wire)', () => {
    const payload = buildCreatePayload({
      displayName: '  Harvest Partner  ',
      description: '  Opens the harvest door.  ',
      criteria: '  Active in the rohe.  ',
      look: { icon: 'leaf', background: '#2e7d32', image: undefined },
    });
    expect(payload).toEqual({
      name: 'Harvest Partner',
      description: 'Opens the harvest door.',
      criteria: 'Active in the rohe.',
      appearance: { mark: 'icon', icon: 'leaf', background: '#2e7d32' },
    });
  });

  it('omits an empty criteria and an empty look', () => {
    const payload = buildCreatePayload({ displayName: 'Plain', description: '', criteria: '   ', look: {} });
    expect(payload).toEqual({ name: 'Plain', description: '', appearance: { mark: 'logo' } });
    expect(payload).not.toHaveProperty('criteria');
  });
});

describe('buildRenamePayload (text fields → the rename route)', () => {
  it('a rename sends only the display name (the slug keys the route path)', () => {
    expect(buildRenamePayload({ displayName: '  Harvest Ally  ' })).toEqual({
      name: 'Harvest Ally',
    });
  });

  it('sends ONLY the name — the gateway rename route takes no description or criteria', () => {
    expect(
      buildRenamePayload({ displayName: 'N', description: '  d  ', criteria: '  c  ' }),
    ).toEqual({ name: 'N' });
    // A description/criteria-only edit rides the describe route: no rename post.
    expect(buildRenamePayload({ description: 'd', criteria: 'c' })).toBeNull();
  });

  it('returns null when the update touches no text field (so the caller skips the rename post)', () => {
    expect(buildRenamePayload({ look: { icon: 'anchor' } })).toBeNull();
    expect(buildRenamePayload({ retired: true })).toBeNull();
    expect(buildRenamePayload({})).toBeNull();
  });
});

describe('buildAppearancePayload (look → the appearance route)', () => {
  it('sends the gateway appearance under `appearance`, naming the mark', () => {
    expect(buildAppearancePayload({ icon: 'anchor', background: '#01579b' })).toEqual({
      appearance: { mark: 'icon', icon: 'anchor', background: '#01579b' },
    });
  });

  it('an empty look is the community-logo mark', () => {
    expect(buildAppearancePayload({})).toEqual({ appearance: { mark: 'logo' } });
    expect(buildAppearancePayload(undefined)).toEqual({ appearance: { mark: 'logo' } });
  });

  it('a logo mark keeps its background, lower-cased to the gateway #rrggbb form', () => {
    expect(buildAppearancePayload({ background: '#0F766E' })).toEqual({
      appearance: { mark: 'logo', background: '#0f766e' },
    });
  });

  it('an image mark sends the served URL as a string and no icon', () => {
    expect(
      buildAppearancePayload({ icon: 'leaf', image: { url: 'https://x/credential-images/a.png', digest: 'abc' } }),
    ).toEqual({ appearance: { mark: 'image', image: 'https://x/credential-images/a.png' } });
  });
});
