/**
 * The pure helpers behind "issue any catalogue credential" and the
 * last-Administrator floor ask (idss ADR 0311 d.10/d.11, this repo's #868,
 * spec §5).
 *
 * The load-bearing guard this ticket turns on is `readFloorAnswer`'s
 * **default-deny**: the floor ask is non-skippable and any non-"ok" answer —
 * "last one", an empty body, an unrecognised shape — refuses. The integrated
 * revoke test (issue-868-revoke-floor) pins that a refused answer means
 * `revokeCredential` is never called; this test pins the reading itself.
 */
import { describe, it, expect } from 'vitest';
import {
  readFloorAnswer,
  resolveCatalogueSchema,
  buildCatalogueAttributes,
  offerableForIssue,
  revokeCheckPath,
} from 'src/lib/keri/steward/catalogueIssue';
import { ADMINISTRATOR_SLUG, MEMBERSHIP_SLUG, type CatalogueEntry } from 'src/lib/descriptor';

const MEMBERSHIP_SAID = 'EMembershipSchemaSaid00000000000000000000000';
const ADMIN_SAID = 'EAdminSchemaSaid000000000000000000000000000';
const CUSTOM_SAID = 'ECustomSchemaSaid00000000000000000000000000';

describe('readFloorAnswer (default-deny)', () => {
  it('allows ONLY an explicit ok that is not also flagged last', () => {
    expect(readFloorAnswer({ ok: true }).allowed).toBe(true);
    expect(readFloorAnswer({ decision: 'ok' }).allowed).toBe(true);
    expect(readFloorAnswer({ ok: true, last: true }).allowed).toBe(false);
  });

  it('refuses a "last one" answer and surfaces the gateway message', () => {
    const a = readFloorAnswer({ last: true, message: 'Whakatōhea has only one Administrator left.' });
    expect(a.allowed).toBe(false);
    expect(a.message).toBe('Whakatōhea has only one Administrator left.');
  });

  it('refuses every ambiguous / malformed shape (no silent proceed)', () => {
    for (const resp of [null, undefined, {}, 'ok', 42, { ok: 'true' }, { decision: 'maybe' }, { allowed: true }]) {
      expect(readFloorAnswer(resp).allowed).toBe(false);
    }
  });

  it('reads the last-one shapes the contract might land ("last"/"last_one"/last flag)', () => {
    expect(readFloorAnswer({ decision: 'last' }).allowed).toBe(false);
    expect(readFloorAnswer({ decision: 'last_one' }).allowed).toBe(false);
    expect(readFloorAnswer({ last_one: true }).allowed).toBe(false);
    // A refusal with no message still shows a sensible default (the steward
    // learns WHY, never a blank).
    expect(readFloorAnswer({ last: true }).message).toMatch(/last Administrator/i);
  });

  it('pins the floor route under api_url (idss #2381, behind the door)', () => {
    expect(revokeCheckPath('administrator')).toBe('/steward/credentials/administrator/revoke-check');
  });
});

describe('resolveCatalogueSchema', () => {
  const schemas = {
    [MEMBERSHIP_SLUG]: { said: MEMBERSHIP_SAID },
    [ADMINISTRATOR_SLUG]: { said: ADMIN_SAID },
    partner: { said: CUSTOM_SAID },
  };

  it('reads each slug\'s schema from the descriptor', () => {
    expect(resolveCatalogueSchema(MEMBERSHIP_SLUG, schemas, 'FALLBACK')).toBe(MEMBERSHIP_SAID);
    expect(resolveCatalogueSchema(ADMINISTRATOR_SLUG, schemas, 'FALLBACK')).toBe(ADMIN_SAID);
    expect(resolveCatalogueSchema('partner', schemas, 'FALLBACK')).toBe(CUSTOM_SAID);
  });

  it('falls back to the membership schema for the built-ins when the block names none', () => {
    expect(resolveCatalogueSchema(MEMBERSHIP_SLUG, {}, 'FALLBACK')).toBe('FALLBACK');
    expect(resolveCatalogueSchema(ADMINISTRATOR_SLUG, {}, 'FALLBACK')).toBe('FALLBACK');
    expect(resolveCatalogueSchema(MEMBERSHIP_SLUG, undefined, 'FALLBACK')).toBe('FALLBACK');
  });

  it('refuses (empty) a community credential with no published schema', () => {
    expect(resolveCatalogueSchema('partner', {}, 'FALLBACK')).toBe('');
  });
});

describe('buildCatalogueAttributes', () => {
  it('bakes the catalogue display name and community name', () => {
    const entry = { displayName: 'Harvest Partner', look: {} };
    expect(buildCatalogueAttributes(entry, 'Whakatōhea')).toEqual({
      communityName: 'Whakatōhea',
      name: 'Harvest Partner',
    });
  });

  it('bakes a non-empty look into the issued ACDC, drops an empty one', () => {
    const withLook = buildCatalogueAttributes(
      { displayName: 'Harvest Partner', look: { background: '#112233' } },
      'Whakatōhea',
    );
    expect(withLook.display).toEqual({ background: '#112233' });
    const noLook = buildCatalogueAttributes({ displayName: 'X', look: {} }, 'Whakatōhea');
    expect(noLook).not.toHaveProperty('display');
  });
});

describe('offerableForIssue', () => {
  const entry = (slug: string, retired = false): CatalogueEntry => ({
    slug,
    displayName: slug,
    description: '',
    look: {},
    builtin: slug === MEMBERSHIP_SLUG || slug === ADMINISTRATOR_SLUG,
    retired,
  });

  it('orders Administrator first, then Membership, then the community\'s own', () => {
    const got = offerableForIssue([entry('partner'), entry(MEMBERSHIP_SLUG), entry(ADMINISTRATOR_SLUG)]);
    expect(got.map((e) => e.slug)).toEqual([ADMINISTRATOR_SLUG, MEMBERSHIP_SLUG, 'partner']);
  });

  it('hides retired entries from new issuance', () => {
    const got = offerableForIssue([entry(MEMBERSHIP_SLUG), entry('partner', true)]);
    expect(got.map((e) => e.slug)).toEqual([MEMBERSHIP_SLUG]);
  });
});
