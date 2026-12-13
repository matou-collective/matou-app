/**
 * Contract test for the credential-catalogue field names (issue #889).
 *
 * Ben reported that names chosen at founding ("Uri o Te Whakatōhea
 * Researchers", "Operator", "Kaitiaki") reached the idss gateway but showed as
 * blank slugs in the app. Cause: the two sides disagreed on the field. The
 * gateway publishes the chosen name as `name` (idss `internal/orgconfig/doc.go`
 * — `Credential.Name "name"`) and the mark as `look.mark`; the app's catalogue
 * parser read `displayName` / `look.icon` and ignored the rest, so every entry
 * had an empty name and the built-ins were offered Retire/Delete.
 *
 * This test pins the app's parser against ONE shared sample — the live gateway
 * block Ben's community served, verbatim in
 * `fixtures/descriptor/issue-889-catalogue-sample.json`. idss mirrors the same
 * sample on its side (idss #2599/#2600), so a field-name drift reds a test on
 * whichever repo moved first rather than silently blanking a community's names.
 *
 * Ruling (a) under ADR 0174: the app reads `name` and keeps `displayName` as a
 * backward-compatible fallback. Ruling (b): the catalogue names come from the
 * community; the app's own role labels ("Member", "Founding Member") are fixed
 * app words and are NOT catalogue names.
 */
import { describe, it, expect } from 'vitest';

import {
  parseDescriptor,
  credentialCatalogue,
  MEMBERSHIP_SLUG,
  ADMINISTRATOR_SLUG,
} from 'src/lib/descriptor';
import { isDeletable } from 'src/lib/keri/steward/catalogueManage';

import sample from './fixtures/descriptor/issue-889-catalogue-sample.json';

describe('credential-catalogue field-name contract (issue #889)', () => {
  it('reads the community-chosen name from the gateway `name` field', () => {
    const cat = credentialCatalogue(parseDescriptor(sample));
    const byslug = Object.fromEntries(cat.map((e) => [e.slug, e]));

    // The exact names Ben chose at founding reach the app verbatim.
    expect(byslug.membership?.displayName).toBe('Uri o Te Whakatōhea Researchers');
    expect(byslug.administrator?.displayName).toBe('Operator');
    expect(byslug.kaitiaki?.displayName).toBe('Kaitiaki');

    // None is blank — the pre-#889 bug was every name empty.
    expect(cat.every((e) => e.displayName.trim() !== '')).toBe(true);
  });

  it('keeps `displayName` as a backward-compatible fallback (ruling (a))', () => {
    // A producer that still sends the old field name is not broken.
    const d = parseDescriptor({
      version: '1.1',
      backend_kind: 'idss',
      admins: [],
      schemas: {},
      credentials: [{ slug: 'legacy', displayName: 'Old Field Name', description: '' }],
    });
    expect(credentialCatalogue(d)[0]?.displayName).toBe('Old Field Name');
  });

  it('prefers `name` over `displayName` when both are present', () => {
    const d = parseDescriptor({
      version: '1.1',
      backend_kind: 'idss',
      admins: [],
      schemas: {},
      credentials: [{ slug: 'x', name: 'Chosen', displayName: 'Stale', description: '' }],
    });
    expect(credentialCatalogue(d)[0]?.displayName).toBe('Chosen');
  });

  it('recognises the built-in slugs even when the gateway sends no `builtin` flag', () => {
    const cat = credentialCatalogue(parseDescriptor(sample));
    const byslug = Object.fromEntries(cat.map((e) => [e.slug, e]));

    // membership + administrator are built-ins (the sample carries no `builtin`
    // key — the gateway does not send it yet, issue #889 criterion 2).
    expect(byslug[MEMBERSHIP_SLUG]?.builtin).toBe(true);
    expect(byslug[ADMINISTRATOR_SLUG]?.builtin).toBe(true);
    expect(byslug.kaitiaki?.builtin).toBe(false);

    // So the built-ins are Edit-only — never Retire/Delete.
    expect(isDeletable(byslug[MEMBERSHIP_SLUG]!)).toBe(false);
    expect(isDeletable(byslug[ADMINISTRATOR_SLUG]!)).toBe(false);
    expect(isDeletable(byslug.kaitiaki!)).toBe(true);
  });

  it('honours `look.mark`: a `logo` mark is the community seal, an `icon` mark reads the icon', () => {
    const cat = credentialCatalogue(parseDescriptor(sample));
    const byslug = Object.fromEntries(cat.map((e) => [e.slug, e]));

    // `mark: "logo"` → an empty mark; CredentialLookMark draws the community
    // seal (BadgeCheck) for a look with no icon and no image.
    expect(byslug.membership?.look.icon).toBeUndefined();
    expect(byslug.membership?.look.image).toBeUndefined();
    expect(byslug.administrator?.look.icon).toBeUndefined();

    // `mark: "icon"` → the named Lucide icon and its background.
    expect(byslug.kaitiaki?.look.icon).toBe('sprout');
    expect(byslug.kaitiaki?.look.background).toBe('#7a4a1f');
  });

  it('a `logo` mark renders the seal even if a stale icon/image rides along', () => {
    const d = parseDescriptor({
      version: '1.1',
      backend_kind: 'idss',
      admins: [],
      schemas: {},
      credentials: [
        {
          slug: 'membership',
          name: 'Members',
          description: '',
          look: { mark: 'logo', icon: 'sprout', image: { url: 'https://x/i.png', digest: 'abc' } },
        },
      ],
    });
    const look = credentialCatalogue(d)[0]?.look;
    expect(look?.icon).toBeUndefined();
    expect(look?.image).toBeUndefined();
  });
});
