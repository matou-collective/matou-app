/**
 * The pure helpers behind "issue any catalogue credential" and the
 * last-Administrator floor ask (idss ADR 0311 d.10/d.11, this repo's #868,
 * spec §5).
 *
 * The load-bearing guard this ticket turns on is `readFloorAnswer`'s
 * **default-deny**: the floor ask is non-skippable and any non-"live" answer —
 * an already-revoked credential, an empty body, an unrecognised shape — refuses.
 * The integrated revoke test (issue-868-revoke-floor) pins that a refused answer
 * means `revokeCredential` is never called; this test pins the reading itself.
 *
 * The 200 shape is the landed idss #2381 `keriawire.RevocationCheckView`
 * (`{ state: "live" | "revoked" }`); a `409` refusal never reaches the reader
 * (the door client throws `DoorRefused`), so it is not exercised here.
 */
import { describe, it, expect } from 'vitest';
import {
  readFloorAnswer,
  resolveCatalogueSchema,
  buildCatalogueAttributes,
  offerableForIssue,
  REVOKE_CHECK_PATH,
} from 'src/lib/keri/steward/catalogueIssue';
import { ADMINISTRATOR_SLUG, MEMBERSHIP_SLUG, type CatalogueEntry } from 'src/lib/descriptor';

const MEMBERSHIP_SAID = 'EMembershipSchemaSaid00000000000000000000000';
const ADMIN_SAID = 'EAdminSchemaSaid000000000000000000000000000';
const CUSTOM_SAID = 'ECustomSchemaSaid00000000000000000000000000';

describe('readFloorAnswer (default-deny)', () => {
  it('allows ONLY an explicit live state', () => {
    expect(readFloorAnswer({ state: 'live' }).allowed).toBe(true);
    expect(readFloorAnswer({ state: 'LIVE' }).allowed).toBe(true);
    expect(readFloorAnswer({ state: 'revoked' }).allowed).toBe(false);
  });

  it('refuses an already-revoked credential with a sensible message', () => {
    const a = readFloorAnswer({ state: 'revoked' });
    expect(a.allowed).toBe(false);
    expect(a.message).toMatch(/already been revoked/i);
    // The gateway's own words win when it supplies a message.
    const b = readFloorAnswer({ state: 'revoked', message: 'That credential was revoked on 3 Jan.' });
    expect(b.message).toBe('That credential was revoked on 3 Jan.');
  });

  it('refuses every ambiguous / malformed shape (no silent proceed)', () => {
    for (const resp of [null, undefined, {}, 'live', 42, { state: 'maybe' }, { live: true }, { allowed: true }]) {
      expect(readFloorAnswer(resp).allowed).toBe(false);
    }
  });

  it('pins the floor route under api_url (idss #2381, behind the door)', () => {
    expect(REVOKE_CHECK_PATH).toBe('/steward/credentials/revoke/check');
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
  const LOGO = { url: 'https://whakatohea.idss.nz/brand/logo', digest: 'a'.repeat(64) };

  it('bakes the idss committee shape: communityName, the slug as `committee`, and a named display', () => {
    const entry = { slug: 'harvest-partner', displayName: 'Harvest Partner', look: {} };
    // No top-level `name`: the committee schema is closed (additionalProperties
    // false) and the name lives in `display.name`, which the schema REQUIRES.
    expect(buildCatalogueAttributes(entry, 'Whakatōhea')).toEqual({
      communityName: 'Whakatōhea',
      committee: 'harvest-partner',
      display: { name: 'Harvest Partner' },
    });
  });

  it('a community-logo mark bakes the community logo as the image, pinned by digest', () => {
    const attrs = buildCatalogueAttributes(
      { slug: 'kaitiaki', displayName: 'Kaitiaki', look: { background: '#0F766E' } },
      'Whakatōhea',
      LOGO,
    );
    expect(attrs.display).toEqual({ name: 'Kaitiaki', background: '#0f766e', image: LOGO });
  });

  it('an icon mark bakes the icon and never the logo', () => {
    const attrs = buildCatalogueAttributes(
      { slug: 'kaitiaki', displayName: 'Kaitiaki', look: { icon: 'leaf', background: '#112233' } },
      'Whakatōhea',
      LOGO,
    );
    expect(attrs.display).toEqual({ name: 'Kaitiaki', icon: 'leaf', background: '#112233' });
  });

  it('an image mark bakes its own image, not the logo', () => {
    const own = { url: 'https://x/credential-images/b.png', digest: 'b'.repeat(64) };
    const attrs = buildCatalogueAttributes(
      { slug: 'kaitiaki', displayName: 'Kaitiaki', look: { image: own } },
      'Whakatōhea',
      LOGO,
    );
    expect(attrs.display).toEqual({ name: 'Kaitiaki', image: own });
  });

  it('a logo mark with no resolvable logo still bakes the named display (the wallet falls back)', () => {
    const attrs = buildCatalogueAttributes(
      { slug: 'kaitiaki', displayName: 'Kaitiaki', look: {} },
      'Whakatōhea',
      null,
    );
    expect(attrs.display).toEqual({ name: 'Kaitiaki' });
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
