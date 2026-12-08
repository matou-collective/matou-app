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
 * the Administrator credential is signed (spec §5.3). The gateway answers "ok"
 * or "last one"; the app holds no copy of the floor ("one answer for every
 * wallet"). The body carries `{said, holder}` — the slug keys the route path.
 *
 * idss #2381 moves this check behind the steward door from its operator-only
 * home; the exact route is pending #2381's merge. This repo ruled it under
 * ADR 0174 (#883) to the credentials-namespace pattern idss #2297 settles for
 * the other catalogue acts (`/steward/credentials/{slug}/…`), flagged
 * `pending #2381` in the route fixture so it re-points in one place when #2381
 * lands. The floor reader is default-deny, so a path mismatch REFUSES the
 * revoke (never wrongly permits it) — the guard fails safe.
 * idss source: `internal/controlapi/idip_steward_catalogue.go` (#2381, pending).
 */
export function revokeCheckPath(slug: string): string {
  return `/steward/credentials/${encodeURIComponent(slug)}/revoke-check`;
}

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
 * Read the door's floor answer. The gate is **default-deny**: `allowed` is true
 * only when the gateway says so unambiguously (`ok: true`, or `decision: "ok"`)
 * AND does not also flag "last one". Every other shape — a "last one", an empty
 * body, an unrecognised answer — is refused, so an ambiguous or malformed answer
 * can never be mistaken for permission (spec §5.3 guard). The caller treats a
 * thrown / unreachable door the same way: refuse, never proceed.
 */
export function readFloorAnswer(resp: unknown): FloorAnswer {
  if (!isRecord(resp)) return { allowed: false, message: '' };
  const decision = typeof resp.decision === 'string' ? resp.decision.toLowerCase() : '';
  const isLast =
    resp.last === true ||
    resp.last_one === true ||
    decision === 'last' ||
    decision === 'last_one' ||
    decision === 'last-one';
  const allowed = !isLast && (resp.ok === true || decision === 'ok');
  const gatewayMsg = typeof resp.message === 'string' ? resp.message.trim() : '';
  const message = gatewayMsg
    ? gatewayMsg
    : isLast
      ? 'This is the last Administrator — revoking it would leave the community with no administrators.'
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

/** A credential's baked `look` carries a value worth sending only when non-empty. */
function hasLook(look: CredentialLook | undefined): look is CredentialLook {
  return !!look && (!!look.icon || !!look.background || !!look.image);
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
 * ACDC. The community-credential schema shape is the idss-settled open contract
 * point (spec §5.1); this bakes the two fields the ADR names and nothing it has
 * no schema for.
 */
export function buildCatalogueAttributes(
  entry: Pick<CatalogueEntry, 'displayName' | 'look'>,
  communityName: string,
): Record<string, unknown> {
  return {
    communityName,
    name: entry.displayName,
    ...(hasLook(entry.look) ? { display: entry.look } : {}),
  };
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
