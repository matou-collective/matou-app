/**
 * Presentational helpers for the credential catalogue (#888).
 *
 * The catalogue surface must always show a NAME for every credential and must
 * treat the two built-ins (membership + administrator) as Edit-only — no
 * retire / delete. Both depend on fields the gateway descriptor may not yet
 * carry: `displayName` can arrive empty and the `builtin` flag unset until #889
 * wires the gateway's real `name` / `builtin` through. These helpers make the
 * app's own rendering robust in the meantime — they key off the reserved slugs,
 * so a nameless or un-flagged built-in still reads correctly — without touching
 * the descriptor parse (#889's territory). When #889 lands and the entry carries
 * its own name / flag, these simply pass it through.
 */
import { MEMBERSHIP_SLUG, ADMINISTRATOR_SLUG, type CatalogueEntry } from './descriptor';

/** The reserved slugs of the two built-ins — they carry the app's roles (§3.4)
 *  and can never be deleted. */
const BUILTIN_SLUGS = new Set<string>([MEMBERSHIP_SLUG, ADMINISTRATOR_SLUG]);

/** Default names for the known built-ins, used only when the entry carries no
 *  name of its own yet (pre-#889). */
const BUILTIN_NAMES: Record<string, string> = {
  [MEMBERSHIP_SLUG]: 'Membership',
  [ADMINISTRATOR_SLUG]: 'Administrator',
};

/** True for a built-in — by its own `builtin` flag OR its reserved slug, so the
 *  detection holds on a descriptor that does not (yet, #889) set the flag. */
export function isBuiltinCredential(entry: Pick<CatalogueEntry, 'slug' | 'builtin'>): boolean {
  return entry.builtin === true || BUILTIN_SLUGS.has(entry.slug);
}

/** Title-case a slug for display: `harvest-partner` → `Harvest Partner`. */
function titleCaseSlug(slug: string): string {
  return slug
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** A human name for a card / dialog: the entry's own name, else the built-in's
 *  default name, else the slug title-cased — never blank (#888). */
export function catalogueDisplayName(entry: Pick<CatalogueEntry, 'slug' | 'displayName'>): string {
  const own = (entry.displayName ?? '').trim();
  if (own) return own;
  const builtin = BUILTIN_NAMES[entry.slug];
  if (builtin) return builtin;
  return titleCaseSlug(entry.slug);
}
