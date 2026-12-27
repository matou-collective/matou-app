/**
 * Pure helpers for issuing any catalogue credential and for the single-credential
 * revoke's last-Administrator floor ask (idss ADR 0311 d.10/d.11, this repo's
 * #868, spec §5).
 *
 * These are the schema/attribute resolution and the floor-answer reading the
 * `useCredentialIssuance` composable orchestrates. They are kept pure and
 * injectable so the load-bearing guard — "a non-`ok` floor answer NEVER
 * proceeds" — is pinned by a unit test without a live gateway.
 *
 * The floor route and the defensive answer reader below are the one place to
 * re-point; the route-pin test (`tests/scripts/issue-883-steward-routes.test.ts`,
 * #883) checks it against the idss route fixture.
 */

import { ADMINISTRATOR_SLUG, MEMBERSHIP_SLUG, type CatalogueEntry, type CredentialLook } from 'src/lib/descriptor';

/**
 * The last-Administrator floor route, relative to the descriptor's `api_url`
 * (= `.../api/v1/idip`), posted through the steward door BEFORE any revoke of
 * the Administrator credential is signed (spec §5.3). The gateway either serves
 * the credential's TEL state (`200 {state}`) or refuses with an RFC 7807 problem
 * (`409 last_administrator` for the sole live Administrator, also the
 * Automation-owner guard and `revoked`/unreachable reasons). The app holds no
 * copy of the floor ("one answer for every wallet").
 *
 * idss #2381 landed this check behind the steward door from its operator-only
 * home. It is NOT the credentials-namespace guess this repo ruled under ADR 0174
 * (#883): the gateway reuses its existing operator-route handler and wire types,
 * so the slug rides the request **body** (`keriawire.RevocationCheckRequest`),
 * not the path, and the route is a single static path. The floor reader is
 * default-deny, so a path mismatch REFUSES the revoke (never wrongly permits
 * it) — the guard fails safe.
 * idss source: `internal/controlapi/idip_steward_floor.go` (#2381).
 */
export const REVOKE_CHECK_PATH = '/steward/credentials/revoke/check';

/** The gateway's answer to the floor ask, read defensively (snake_case on the wire). */
export interface FloorAnswer {
  /** True ONLY when the gateway explicitly permits the revoke. Default-deny. */
  allowed: boolean;
  /** The gateway's own refusal sentence to show the steward (its words, not ours). */
  message: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/**
 * Read the door's floor answer from the landed idss #2381 `200` shape
 * (`keriawire.RevocationCheckView` = `{ state: "live" | "revoked" }`). The gate
 * is **default-deny**: `allowed` is true ONLY when the gateway reports the
 * credential still live (`state: "live"`) — a revoke is permitted only against a
 * credential that is actually there to revoke. Every other shape — an already
 * `revoked` credential, an empty body, an unrecognised answer — is refused, so
 * an ambiguous or malformed answer can never be mistaken for permission (spec
 * §5.3 guard). A `409` refusal (last_administrator, Automation-owner, etc.)
 * never reaches here: the door client throws `DoorRefused`, which the caller
 * catches and also treats as refuse. An unreachable door is refused the same
 * way: refuse, never proceed.
 */
export function readFloorAnswer(resp: unknown): FloorAnswer {
  if (!isRecord(resp)) return { allowed: false, message: '' };
  const state = typeof resp.state === 'string' ? resp.state.toLowerCase() : '';
  const allowed = state === 'live';
  const gatewayMsg = typeof resp.message === 'string' ? resp.message.trim() : '';
  const message = gatewayMsg
    ? gatewayMsg
    : state === 'revoked'
      ? 'This credential has already been revoked.'
      : '';
  return { allowed, message };
}

/**
 * The schema SAID a catalogue credential is issued under (spec §5.1). An IDSS
 * descriptor names each built-in's schema in its `schemas` block, keyed by the
 * credential's slug (`schemas.membership`, `schemas.administrator`); a community
 * credential names its own schema the same way once idss publishes it (the
 * open contract point the idss side settles, spec §4.1/§5.1).
 *
 * Falls back for the two built-ins to the Membership schema — a coa-shared
 * backend has no `schemas` block, and today's Administrator standing rides the
 * Membership ACDC's `role` until idss mints a distinct Administrator schema.
 * Returns `''` for a community credential whose schema is not yet published:
 * the app cannot issue what it has no schema for, and the caller refuses with a
 * clear message rather than issue under a guessed schema.
 */
export function resolveCatalogueSchema(
  slug: string,
  schemas: Record<string, { said?: string } | undefined> | undefined,
  membershipSchemaSaid: string,
): string {
  const named = schemas?.[slug]?.said;
  if (named) return named;
  if (slug === MEMBERSHIP_SLUG) return membershipSchemaSaid;
  if (slug === ADMINISTRATOR_SLUG) return schemas?.[ADMINISTRATOR_SLUG]?.said || membershipSchemaSaid;
  return '';
}

/**
 * True when a look's mark is the COMMUNITY LOGO — neither an icon nor an image
 * was chosen (the picker's "Community logo", the gateway's `mark: "logo"`).
 */
export function usesCommunityLogo(look: CredentialLook | undefined): boolean {
  return !look?.icon && !(look?.image?.url && look.image.digest);
}

/**
 * The attribute block baked for a **community** catalogue credential at issuance
 * (spec §5.1: "bake the catalogue's current displayName/look into the issued
 * ACDC"). ADR 0311 d.4 — a later rename or look change reaches later issuances
 * only, so a held credential keeps the name/look baked here.
 *
 * Membership and Administrator are NOT built here — Membership uses
 * `buildMembershipAttributes` (its closed IDSS schema), and Administrator is
 * issued through the steward-promotion ceremony (spec §5.2), never as a plain
 * ACDC.
 *
 * The shape is idss's committee credential (`internal/credschema`:
 * `AuthorCommittee` + `displaySubschema`), a CLOSED schema:
 *
 *   { communityName, committee: <slug>, display: { name, icon?, background?, image? } }
 *
 * `committee` is the slug services gate on; the display NAME is required inside
 * `display` (not beside it), and `display` admits only those four keys in that
 * order. `image` is `{url, digest}` — a referenced mark, never inline bytes.
 *
 * `communityLogo` is the community's logo reference resolved at issue
 * (`resolveCommunityLogoRef`). When the look's mark is the community logo it is
 * baked as the image, so the credential carries the logo itself — pinned by
 * digest, drawn by every wallet — instead of leaving each wallet to draw a
 * generic seal. Absent (no logo, apex unreachable) the display is still baked
 * with its name and background.
 */
export function buildCatalogueAttributes(
  entry: Pick<CatalogueEntry, 'slug' | 'displayName' | 'look'>,
  communityName: string,
  communityLogo?: { url: string; digest: string } | null,
): Record<string, unknown> {
  const look = entry.look ?? {};
  const display: Record<string, unknown> = { name: entry.displayName };
  const ownImage = look.image?.url && look.image.digest ? look.image : null;
  if (!ownImage && look.icon) display.icon = look.icon;
  if (look.background) display.background = look.background.toLowerCase();
  if (ownImage) display.image = { url: ownImage.url, digest: ownImage.digest };
  else if (usesCommunityLogo(look) && communityLogo) {
    display.image = { url: communityLogo.url, digest: communityLogo.digest };
  }
  return { communityName, committee: entry.slug, display };
}

/**
 * The catalogue entries offerable for a new issuance, ordered the way the picker
 * shows them (spec §5.1: Administrator first, then Membership, then the
 * community's own in catalogue order). Retired entries are never offered — their
 * existing holders keep theirs, but they are not issued anew.
 */
export function offerableForIssue(entries: CatalogueEntry[]): CatalogueEntry[] {
  const live = entries.filter((e) => !e.retired);
  const rank = (e: CatalogueEntry): number =>
    e.slug === ADMINISTRATOR_SLUG ? 0 : e.slug === MEMBERSHIP_SLUG ? 1 : 2;
  return [...live].sort((a, b) => rank(a) - rank(b));
}
