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
  CATALOGUE_UPDATE_PATH,
  CATALOGUE_DELETE_PATH,
  BUILTIN_SLUGS,
  isDeletable,
  deriveSlug,
  validateDraft,
  buildCreatePayload,
  buildUpdatePayload,
  buildDeletePayload,
} from 'src/lib/keri/steward/catalogueManage';
import { MEMBERSHIP_SLUG, ADMINISTRATOR_SLUG } from 'src/lib/descriptor';

describe('catalogue routes', () => {
  it('pins the three catalogue-write routes under api_url', () => {
    expect(CATALOGUE_CREATE_PATH).toBe('/credentials/catalogue/create');
    expect(CATALOGUE_UPDATE_PATH).toBe('/credentials/catalogue/update');
    expect(CATALOGUE_DELETE_PATH).toBe('/credentials/catalogue/delete');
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
      slug: 'harvest-partner',
      display_name: 'Harvest Partner',
      description: 'Opens the harvest door.',
      criteria: 'Active in the rohe.',
      look: { icon: 'leaf', background: '#2e7d32' },
    });
  });

  it('omits an empty criteria and an empty look', () => {
    const payload = buildCreatePayload({ displayName: 'Plain', description: '', criteria: '   ', look: {} });
    expect(payload).toEqual({ slug: 'plain', display_name: 'Plain', description: '', look: {} });
    expect(payload).not.toHaveProperty('criteria');
  });
});

describe('buildUpdatePayload (partial — rename / change-look / retire)', () => {
  it('a rename sends only the display name (never clobbers the look)', () => {
    expect(buildUpdatePayload('harvest-partner', { displayName: '  Harvest Ally  ' })).toEqual({
      slug: 'harvest-partner',
      display_name: 'Harvest Ally',
    });
  });

  it('a change-look sends only the look', () => {
    expect(buildUpdatePayload('harvest-partner', { look: { icon: 'anchor', background: '#01579b' } })).toEqual({
      slug: 'harvest-partner',
      look: { icon: 'anchor', background: '#01579b' },
    });
  });

  it('a retire sends only the retired flag', () => {
    expect(buildUpdatePayload('harvest-partner', { retired: true })).toEqual({
      slug: 'harvest-partner',
      retired: true,
    });
  });

  it('carries only the touched fields, leaving the rest for the control plane', () => {
    const payload = buildUpdatePayload('x', { displayName: 'N', retired: false });
    expect(payload).toEqual({ slug: 'x', display_name: 'N', retired: false });
    expect(payload).not.toHaveProperty('look');
  });
});

describe('buildDeletePayload', () => {
  it('names the slug to remove', () => {
    expect(buildDeletePayload('harvest-partner')).toEqual({ slug: 'harvest-partner' });
  });
});
