/**
 * Route-pin test for the steward door (#883).
 *
 * The app's steward-door calls were built against guessed gateway routes and
 * never reconciled with what the gateway serves; on a live community every
 * unmatched act would answer 404. This test pins every door call the app makes
 * against the idss route fixture (copied from the idss control-api constants, see
 * `fixtures/idss-steward-door-routes.ts`), so a drift fails HERE rather than
 * live. When idss re-points a route, the fixture and the app constant below move
 * together and this test proves they still agree.
 *
 * It imports the REAL path constants / builders the app posts to (not copies), so
 * a change to any of them is caught.
 */
import { describe, it, expect } from 'vitest';
import {
  CHALLENGE_PATH,
  DIRECTORY_CREDENTIALS_PATH,
  STEWARD_INVITES_PATH,
  memberSuspendPath,
  memberReadmitPath,
  memberRemovalPath,
  rosterStatePath,
} from 'src/lib/keri/steward/door';
import {
  CATALOGUE_CREATE_PATH,
  catalogueRenamePath,
  catalogueAppearancePath,
  catalogueRetirePath,
  catalogueDeletePath,
} from 'src/lib/keri/steward/catalogueManage';
import { revokeCheckPath } from 'src/lib/keri/steward/catalogueIssue';
import {
  IDSS_STEWARD_DOOR_ROUTES,
  matchesIdssRoute,
} from '../fixtures/idss-steward-door-routes';

const AID = 'EExampleMemberAid0000000000000000000000000';
const SLUG = 'harvest-partner';

// Every steward-door call the app makes, with the concrete path it posts to.
const APP_DOOR_CALLS: Array<{ method: 'GET' | 'POST'; path: string; what: string }> = [
  { method: 'GET', path: CHALLENGE_PATH, what: 'fetch challenge (door.ts)' },
  { method: 'POST', path: DIRECTORY_CREDENTIALS_PATH, what: 'push issued credential (useAdminActions)' },
  { method: 'POST', path: STEWARD_INVITES_PATH, what: 'mint gateway invite (useIdssInvite)' },
  { method: 'POST', path: memberSuspendPath(AID), what: 'suspend member (useAdminActions)' },
  { method: 'POST', path: memberReadmitPath(AID), what: 're-admit member (useAdminActions)' },
  { method: 'POST', path: memberRemovalPath(AID), what: 'remove member (useAdminActions)' },
  { method: 'POST', path: rosterStatePath(AID, 'suspended'), what: "roster state 'suspended'" },
  { method: 'POST', path: rosterStatePath(AID, 'active'), what: "roster state 'active'" },
  { method: 'POST', path: rosterStatePath(AID, 'removed'), what: "roster state 'removed'" },
  { method: 'POST', path: CATALOGUE_CREATE_PATH, what: 'create catalogue credential' },
  { method: 'POST', path: catalogueRenamePath(SLUG), what: 'rename catalogue credential' },
  { method: 'POST', path: catalogueAppearancePath(SLUG), what: 'change catalogue look' },
  { method: 'POST', path: catalogueRetirePath(SLUG), what: 'retire catalogue credential' },
  { method: 'POST', path: catalogueDeletePath(SLUG), what: 'delete catalogue credential' },
  { method: 'POST', path: revokeCheckPath('administrator'), what: 'last-Administrator floor check (#2381)' },
];

describe('steward-door routes are pinned to the idss gateway contract (#883)', () => {
  it.each(APP_DOOR_CALLS)('$what → $method $path matches an idss route', ({ method, path }) => {
    expect(matchesIdssRoute(method, path)).toBe(true);
  });

  it('every app door call maps to exactly one idss route (no ambiguous match)', () => {
    for (const call of APP_DOOR_CALLS) {
      const hits = IDSS_STEWARD_DOOR_ROUTES.filter((r) => {
        if (r.method !== call.method) return false;
        const pattern =
          '^' +
          r.template
            .split('/')
            .map((seg) => (seg === '{aid}' || seg === '{slug}' ? '[^/]+' : seg))
            .join('/') +
          '$';
        return new RegExp(pattern).test(call.path);
      });
      expect(hits, `${call.what} (${call.path})`).toHaveLength(1);
    }
  });

  it('pins the fixed (parameterless) routes to their exact idss paths', () => {
    expect(CHALLENGE_PATH).toBe('/steward/challenge');
    expect(DIRECTORY_CREDENTIALS_PATH).toBe('/directory/credentials');
    expect(STEWARD_INVITES_PATH).toBe('/steward/invites');
    expect(CATALOGUE_CREATE_PATH).toBe('/steward/credentials');
  });

  it('pins the per-verb membership and catalogue routes', () => {
    expect(memberSuspendPath('EAid')).toBe('/steward/members/EAid/suspend');
    expect(memberReadmitPath('EAid')).toBe('/steward/members/EAid/readmit');
    expect(memberRemovalPath('EAid')).toBe('/steward/members/EAid/removal');
    expect(catalogueRenamePath('x')).toBe('/steward/credentials/x/rename');
    expect(catalogueAppearancePath('x')).toBe('/steward/credentials/x/appearance');
    expect(catalogueRetirePath('x')).toBe('/steward/credentials/x/retire');
    expect(catalogueDeletePath('x')).toBe('/steward/credentials/x/delete');
    expect(revokeCheckPath('administrator')).toBe('/steward/credentials/administrator/revoke-check');
  });

  it('maps each roster state to its membership verb route', () => {
    expect(rosterStatePath('EAid', 'suspended')).toBe('/steward/members/EAid/suspend');
    expect(rosterStatePath('EAid', 'active')).toBe('/steward/members/EAid/readmit');
    expect(rosterStatePath('EAid', 'removed')).toBe('/steward/members/EAid/removal');
  });

  it('url-encodes a path parameter so a stray character cannot break out of the segment', () => {
    expect(memberSuspendPath('a/b')).toBe('/steward/members/a%2Fb/suspend');
    expect(catalogueRenamePath('a/b')).toBe('/steward/credentials/a%2Fb/rename');
  });

  it('every fixture template is self-consistent (matches a concrete instance of itself)', () => {
    for (const r of IDSS_STEWARD_DOOR_ROUTES) {
      const concrete = r.template.replace('{aid}', 'EAid').replace('{slug}', 'slug');
      expect(matchesIdssRoute(r.method, concrete), `${r.method} ${r.template} (${r.source})`).toBe(true);
    }
  });

  it('rejects a route the gateway does not serve (the old guessed paths)', () => {
    // The pre-#883 guessed routes must no longer match — a regression guard.
    expect(matchesIdssRoute('POST', '/directory/accept')).toBe(false);
    expect(matchesIdssRoute('POST', '/invites/mint')).toBe(false);
    expect(matchesIdssRoute('POST', '/directory/roster/state')).toBe(false);
    expect(matchesIdssRoute('POST', '/credentials/catalogue/create')).toBe(false);
    expect(matchesIdssRoute('POST', '/credentials/catalogue/update')).toBe(false);
    expect(matchesIdssRoute('POST', '/credentials/catalogue/delete')).toBe(false);
    expect(matchesIdssRoute('POST', '/credentials/revoke/check')).toBe(false);
  });
});
