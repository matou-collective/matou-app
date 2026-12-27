/**
 * A held credential, dressed in its community's CURRENT catalogue entry.
 *
 * A credential bakes its name and look at issue, so one issued before the
 * community named or styled it (or before the app baked a look at all) reads
 * differently in the wallet from the same credential in the Credentials
 * catalogue. Every surface that draws a held credential — the wallet card, its
 * detail dialog, the sign-in approve card — passes it through here first, so a
 * credential from THIS community wears the name, colour and mark its community
 * shows for it today, and the surfaces cannot drift apart.
 *
 * Only a credential the community itself issued (`issuerAid === orgAid`) is
 * matched, by its slug: a committee credential's `a.committee`, else
 * `membership`. A credential from any other issuer, or one the catalogue does
 * not list, is returned untouched. What the credential signed is not changed —
 * this is the wallet's presentation only.
 *
 * Pure: the caller supplies the catalogue entries and the org AID.
 */
import type { WalletCredential } from 'src/lib/walletCredential';
import { MEMBERSHIP_SLUG, type CatalogueEntry } from 'src/lib/descriptor';
import { catalogueDisplayName } from 'src/lib/catalogueDisplay';

/** Schemas the community issues that are NOT catalogue credentials. */
export interface NonCatalogueSchemas {
  endorsement?: string;
  eventAttendance?: string;
}

/**
 * The catalogue slug a held credential answers to, or '' when it is not one of
 * this community's catalogue credentials.
 */
export function catalogueSlugForCredential(
  cred: Pick<WalletCredential, 'issuerAid' | 'committee' | 'schemaSaid'>,
  orgAid: string | null | undefined,
  skip: NonCatalogueSchemas = {},
): string {
  if (!orgAid || cred.issuerAid !== orgAid) return '';
  const committee = (cred.committee ?? '').trim();
  if (committee) return committee;
  if (cred.schemaSaid && (cred.schemaSaid === skip.endorsement || cred.schemaSaid === skip.eventAttendance)) {
    return '';
  }
  return MEMBERSHIP_SLUG;
}

/**
 * The credential with its community's current name and look laid over it, or
 * the same object when nothing in the catalogue matches.
 */
export function withCatalogueLook(
  cred: WalletCredential,
  entries: readonly CatalogueEntry[],
  orgAid: string | null | undefined,
  skip: NonCatalogueSchemas = {},
): WalletCredential {
  const slug = catalogueSlugForCredential(cred, orgAid, skip);
  if (!slug) return cred;
  const entry = entries.find((e) => e.slug === slug);
  if (!entry) return cred;
  const look = entry.look ?? {};
  return {
    ...cred,
    catalogueSlug: slug,
    schemaDescription: entry.description?.trim() || cred.schemaDescription,
    display: {
      name: catalogueDisplayName(entry),
      ...(look.icon ? { icon: look.icon } : {}),
      ...(look.background ? { background: look.background } : {}),
      ...(look.image?.url && look.image.digest ? { image: { ...look.image } } : {}),
    },
  };
}
