/**
 * Pure helpers for managing the credential catalogue from the app — create,
 * rename, change-look, retire, delete (idss ADR 0311 d.4/d.6 + DDR 0312 d.3,
 * this repo's #871, spec §8).
 *
 * The app WRITES the catalogue through the steward door; the control plane is
 * still its only writer (it owns the record), and the descriptor writer
 * republishes the `credentials` block the app reads (spec §3.1/§8). These
 * helpers are the slug derivation, draft validation, the built-in guard and the
 * snake_case payload builders the `useCatalogueManagement` composable posts —
 * kept pure and injectable so the load-bearing guards ("a built-in is never
 * deleted", "the slug is fixed at first create") are pinned by a unit test
 * without a live gateway.
 *
 * The catalogue routes below are the ones idss #2297 settles
 * (`internal/controlapi/idip_steward_catalogue.go`); each constant / path
 * builder is the one place to re-point, and the route-pin test
 * (`tests/scripts/issue-883-steward-routes.test.ts`, #883) checks every app call
 * against the idss route fixture.
 */

import { ADMINISTRATOR_SLUG, MEMBERSHIP_SLUG, type CredentialLook } from 'src/lib/descriptor';

/**
 * The catalogue routes, relative to the descriptor's `api_url`
 * (= `.../api/v1/idip`). idss #2297 serves one route per act rather than a
 * single update write: create births a new entry (`POST /steward/credentials`),
 * and each edit of an existing entry posts to its own verb route keyed by the
 * entry's stable slug — rename (text fields), appearance (look), retire (the
 * retired flag) and delete (remove the entry after its holders are revoked, §8
 * act 5). The control plane applies the write and the descriptor writer
 * republishes the `credentials` block the app reads back.
 * idss source: `internal/controlapi/idip_steward_catalogue.go`.
 */
export const CATALOGUE_CREATE_PATH = '/steward/credentials';
function catalogueVerbPath(slug: string, verb: string): string {
  return `${CATALOGUE_CREATE_PATH}/${encodeURIComponent(slug)}/${verb}`;
}
export function catalogueRenamePath(slug: string): string {
  return catalogueVerbPath(slug, 'rename');
}
export function catalogueAppearancePath(slug: string): string {
  return catalogueVerbPath(slug, 'appearance');
}
export function catalogueRetirePath(slug: string): string {
  return catalogueVerbPath(slug, 'retire');
}
export function catalogueDeletePath(slug: string): string {
  return catalogueVerbPath(slug, 'delete');
}

/** The two built-ins carry the two app roles (§3.4) and can never be deleted (§8). */
export const BUILTIN_SLUGS: ReadonlySet<string> = new Set([MEMBERSHIP_SLUG, ADMINISTRATOR_SLUG]);

/** A built-in can be renamed and re-looked, but NEVER deleted (§8, spec). */
export function isDeletable(entry: { slug: string; builtin: boolean }): boolean {
  return !entry.builtin && !BUILTIN_SLUGS.has(entry.slug);
}

/**
 * The editable fields of a catalogue entry a steward fills in the create dialog
 * (DDR 0312 d.3): the display name, description, optional free-text criteria and
 * the look. The slug is NOT here — it is derived from the name at first create
 * and fixed thereafter (DDR 0217 r.2); a later rename changes only the display
 * name (and reaches later issuances only, ADR 0311 d.4).
 */
export interface CatalogueDraft {
  displayName: string;
  description: string;
  criteria?: string;
  look: CredentialLook;
}

/**
 * Derive the stable slug from the credential's name at FIRST create (DDR 0217
 * r.2: the slug is fixed at first create; display name and look are editable
 * after). Lower-cased, diacritics folded (te reo macrons — ā/ē/ī/ō/ū — fold to
 * a/e/i/o/u so a slug is plain ascii), every run of non-alphanumerics collapsed
 * to a single hyphen, and the ends trimmed. Returns `''` for a name that holds
 * no slug characters at all (the caller refuses, {@link validateDraft}).
 */
export function deriveSlug(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Validate a create/edit draft. Returns a user-facing reason to refuse, or
 * `null` when the draft is well-formed. A name is required (it names the
 * credential and seeds the slug); on create the derived slug must be non-empty
 * and must not collide with an existing slug (the slug is a stable identity and
 * is never reused). On edit (an existing slug), the slug is fixed, so only the
 * name matters.
 */
export function validateDraft(
  draft: Pick<CatalogueDraft, 'displayName'>,
  opts: { existingSlugs?: ReadonlySet<string>; isCreate: boolean } = { isCreate: true },
): string | null {
  const name = draft.displayName.trim();
  if (!name) return 'A credential needs a name.';
  if (!opts.isCreate) return null;
  const slug = deriveSlug(name);
  if (!slug) return 'That name has no letters or numbers to make a slug from — pick another.';
  if (opts.existingSlugs?.has(slug)) {
    return `A credential with the slug "${slug}" already exists — pick a different name.`;
  }
  return null;
}

/** A look carries a value worth sending only when at least one field is set. */
function cleanLook(look: CredentialLook | undefined): CredentialLook {
  const out: CredentialLook = {};
  if (look?.icon) out.icon = look.icon;
  if (look?.background) out.background = look.background;
  if (look?.image?.url && look.image.digest) out.image = { url: look.image.url, digest: look.image.digest };
  return out;
}

/**
 * The create payload (snake_case on the wire, matching the door's other acts).
 * The slug is derived here and travels with the write so the control plane
 * records the stable identity the app will read back (DDR 0217 r.2). The look
 * is the catalogue's CURRENT look — a later change reaches later issuances only
 * (ADR 0311 d.4), so a held credential keeps the look baked at its issue.
 */
export function buildCreatePayload(draft: CatalogueDraft): Record<string, unknown> {
  const displayName = draft.displayName.trim();
  const payload: Record<string, unknown> = {
    slug: deriveSlug(displayName),
    display_name: displayName,
    description: draft.description.trim(),
    look: cleanLook(draft.look),
  };
  const criteria = draft.criteria?.trim();
  if (criteria) payload.criteria = criteria;
  return payload;
}

/**
 * The fields a steward may change after create (DDR 0217 r.2 / ADR 0311 d.4):
 * the display name (rename), the description, the criteria, the look
 * (change-look) and the retired flag (retire). The slug is never here — it is
 * fixed. Every field is optional so the composable's rename / change-look /
 * retire each sends only what it touches (a partial update), and the control
 * plane leaves the rest of the record untouched.
 */
export interface CatalogueUpdate {
  displayName?: string;
  description?: string;
  criteria?: string;
  look?: CredentialLook;
  retired?: boolean;
}

/**
 * Build the body for the **rename** route — the catalogue entry's text fields
 * (display name, description, criteria). idss #2297 keys the entry by `{slug}`
 * in the route path, so the body carries only the touched text fields. Returns
 * `null` when the update touches no text field, so the caller skips the rename
 * post entirely (the look and the retired flag ride their own verb routes). A
 * rename reaches LATER issuances only (ADR 0311 d.4) — this writes the catalogue
 * record, never an issued ACDC.
 */
export function buildRenamePayload(update: CatalogueUpdate): Record<string, unknown> | null {
  const payload: Record<string, unknown> = {};
  if (update.displayName !== undefined) payload.display_name = update.displayName.trim();
  if (update.description !== undefined) payload.description = update.description.trim();
  if (update.criteria !== undefined) payload.criteria = update.criteria.trim();
  return Object.keys(payload).length ? payload : null;
}

/**
 * Build the body for the **appearance** route — the catalogue entry's look. The
 * entry is keyed by `{slug}` in the route path (idss #2297), so the body carries
 * only the cleaned look. A change-look reaches LATER issuances only (ADR 0311
 * d.4).
 */
export function buildAppearancePayload(look: CredentialLook | undefined): Record<string, unknown> {
  return { look: cleanLook(look) };
}

/** True when an update touches the look, so the caller posts the appearance act. */
export function touchesAppearance(update: CatalogueUpdate): boolean {
  return update.look !== undefined;
}

/** True when an update retires the entry, so the caller posts the retire act. */
export function touchesRetire(update: CatalogueUpdate): boolean {
  return update.retired === true;
}
