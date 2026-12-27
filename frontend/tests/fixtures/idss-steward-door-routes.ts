/**
 * The idss gateway's steward-door routes, copied from the idss control-api route
 * constants (idss #2297, ADR 0311 d.7/d.8), with the source file named on every
 * entry. This is the contract the app's steward-door calls are pinned against:
 * `tests/scripts/issue-883-steward-routes.test.ts` checks that EVERY door call
 * the app makes targets a route listed here, so a drift between the app and the
 * gateway fails in CI rather than live on a community (this repo's #883).
 *
 * All templates are relative to the descriptor's `api_url`
 * (= `https://<apex>/api/v1/idip`). A `{aid}` / `{slug}` segment is a path
 * parameter the app fills in; the route-pin test matches a concrete app path
 * against these templates.
 *
 * If idss re-points or renames a route, update it HERE (and the matching app
 * constant / path builder) — the fixture is the single source of truth the test
 * enforces, copied from idss rather than guessed.
 */

export interface IdssRoute {
  method: 'GET' | 'POST';
  /** Template relative to `api_url`; `{aid}`/`{slug}` are path parameters. */
  template: string;
  /** The idss control-api source file the route is copied from. */
  source: string;
}

export const IDSS_STEWARD_DOOR_ROUTES: readonly IdssRoute[] = [
  // internal/controlapi/idip_steward_door.go — the single-use challenge.
  { method: 'GET', template: '/steward/challenge', source: 'idip_steward_door.go' },

  // internal/controlapi/idip_directory.go — the issued-credential push (§4.3).
  { method: 'POST', template: '/directory/credentials', source: 'idip_directory.go' },

  // internal/controlapi/idip_steward_invite.go — mint the gateway invite (§7).
  { method: 'POST', template: '/steward/invites', source: 'idip_steward_invite.go' },

  // internal/controlapi/idip_steward_membership.go — per-verb roster writes (§6).
  // The app writes suspend / readmit / removal; the removal plan / retry / status
  // routes are served by the gateway but not yet called by the app.
  { method: 'POST', template: '/steward/members/{aid}/suspend', source: 'idip_steward_membership.go' },
  { method: 'POST', template: '/steward/members/{aid}/readmit', source: 'idip_steward_membership.go' },
  { method: 'POST', template: '/steward/members/{aid}/removal', source: 'idip_steward_membership.go' },
  { method: 'GET', template: '/steward/members/{aid}/removal', source: 'idip_steward_membership.go' },
  { method: 'POST', template: '/steward/members/{aid}/removal/retry', source: 'idip_steward_membership.go' },
  { method: 'GET', template: '/steward/members/{aid}/removal/status', source: 'idip_steward_membership.go' },

  // internal/controlapi/idip_steward_catalogue.go — manage the catalogue (§8).
  { method: 'POST', template: '/steward/credentials', source: 'idip_steward_catalogue.go' },
  { method: 'POST', template: '/steward/credentials/{slug}/rename', source: 'idip_steward_catalogue.go' },
  { method: 'POST', template: '/steward/credentials/{slug}/describe', source: 'idip_steward_catalogue.go' },
  { method: 'POST', template: '/steward/credentials/{slug}/appearance', source: 'idip_steward_catalogue.go' },
  { method: 'POST', template: '/steward/credentials/{slug}/retire', source: 'idip_steward_catalogue.go' },
  { method: 'POST', template: '/steward/credentials/{slug}/delete', source: 'idip_steward_catalogue.go' },

  // internal/controlapi/idip_steward_floor.go (idss #2381) — the
  // last-Administrator revoke floor check, landed behind the door from its
  // operator-only home. The gateway reuses its existing operator-route handler
  // and wire types (`keriawire.RevocationCheckRequest`/`View`), so the slug
  // rides the request BODY (`{said, slug?, aid?}`), not the path, and the route
  // is a single static path. On `200 {state}` the app reads the answer; a `409`
  // problem (`last_administrator`, …) refuses. The floor reader is default-deny,
  // so a mismatch refuses the revoke (never wrongly permits it) — fails safe.
  { method: 'POST', template: '/steward/credentials/revoke/check', source: 'idip_steward_floor.go' },
] as const;

/**
 * True when a concrete path (with path parameters filled in) matches an idss
 * route template of the given method. `{aid}`/`{slug}` match a single
 * non-empty, non-`/` segment.
 */
export function matchesIdssRoute(method: 'GET' | 'POST', path: string): boolean {
  return IDSS_STEWARD_DOOR_ROUTES.some((r) => {
    if (r.method !== method) return false;
    const pattern =
      '^' +
      r.template
        .split('/')
        .map((seg) => (seg === '{aid}' || seg === '{slug}' ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        .join('/') +
      '$';
    return new RegExp(pattern).test(path);
  });
}
