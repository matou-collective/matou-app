/**
 * The steward door client (idss ADR 0311 d.7/d.8, this repo's #867).
 *
 * A single signed endpoint under the steward API root `/api/v1/idip`, and the
 * ONLY way the app writes anything to the directory / catalogue / roster on an
 * IDSS backend. It owns three steps and remembers NOTHING between calls — no
 * session, no cookie, no stored key (ADR 0236 §6):
 *
 *   1. Challenge — GET a single-use challenge minted for the door's own address.
 *   2. Sign — sign the challenge AS THE STEWARD'S OWN AID (their member AID in
 *      the community group, `KERIClient.groupMemberAid`), with that AID's
 *      current key. The gateway's standing check is key-state only: the claimed
 *      AID is a steward when one of ITS current signing keys is among the group
 *      AID's current signing keys. The group AID itself is refused
 *      (`not_steward` — "the group itself is not a member of itself"), so the
 *      proof never names the group. This is NOT a new key.
 *   3. Send — POST the act's payload to the act route with the proof in three
 *      headers ({@link STEWARD_PROOF_HEADERS}). The proof NEVER rides in the
 *      body: the gateway's middleware reads it without consuming the body the
 *      verb handler still needs, and a body-borne proof is answered
 *      `401 steward_proof_required`. The gateway verifies the signature against
 *      the steward AID's current key and names that AID in its audit log.
 *
 * Each act opens its OWN door; a challenge is single-use. The mechanics mirror
 * the spaces door (`src/lib/spaces/door.ts`, idss #1608): a fetched challenge, a
 * signature over the door-bound message, posted as snake_case JSON.
 *
 * The gateway routes below are the ones idss #2297 settles (ADR 0311 d.7/d.8);
 * each constant / path builder is the one place to re-point, and the route-pin
 * test (`tests/scripts/issue-883-steward-routes.test.ts`, this repo's #883)
 * checks every app call against the idss route fixture so a drift fails here
 * rather than live. The proof headers and the signed-message prefix are copied
 * from idss `internal/controlapi/idip_steward_door.go` and
 * `internal/keriauth/challenge.go` — not guessed.
 */

import { DoorRefused, DoorUnreachable } from './errors';

/** The challenge route, relative to the descriptor's `api_url` (= `.../api/v1/idip`).
 *  idss source: `internal/controlapi/idip_steward_door.go`. */
export const CHALLENGE_PATH = '/steward/challenge';

/**
 * The directory's credentials route, relative to `api_url` — where an issued
 * credential's bytes are pushed at issuance (spec §4.3). Idempotent on SAID: a
 * re-push of a credential the directory already holds is a no-op (2xx / 409).
 * idss source: `internal/controlapi/idip_directory.go` (idss #2297).
 */
export const DIRECTORY_CREDENTIALS_PATH = '/directory/credentials';

/**
 * The invite route, relative to `api_url` — where a steward mints the gateway's
 * invite token with a credential preset (spec §7, ADR 0311 d.12). The gateway
 * bakes the preset into the token so the joining member is issued those
 * credentials on admission, and answers with the token and the app-first link
 * the wallet shares (W-S0, idss DDR 0230).
 * idss source: `internal/controlapi/idip_steward_invite.go` (idss #2297).
 */
export const STEWARD_INVITES_PATH = '/steward/invites';

/**
 * A member's roster standing the app writes through the door (DDR 0312 d.8):
 * `active` (a live member / re-admitted), `suspended` (doors closed, held
 * credentials dormant) or `removed` (dropped from the directory's list).
 */
export type RosterState = 'active' | 'suspended' | 'removed';

/**
 * The per-verb membership routes, relative to `api_url`, that write a member's
 * roster standing (spec §4.2, §6; ADR 0311 d.11). idss #2297 serves one route
 * per verb — `POST /steward/members/{aid}/suspend`, `/readmit`, `/removal` —
 * rather than a single roster-state write, so the app posts to the verb route
 * with an empty body (the {aid} and verb carry the act). The gateway's doors are
 * what enforce a suspension, so this write is the point of a suspend/re-admit/
 * remove, not a best-effort extra; each route is idempotent, so a retried act
 * converges rather than half-doing the pair.
 * idss source: `internal/controlapi/idip_steward_membership.go` (idss #2297).
 */
function memberVerbPath(aid: string, verb: string): string {
  return `/steward/members/${encodeURIComponent(aid)}/${verb}`;
}
export function memberSuspendPath(aid: string): string {
  return memberVerbPath(aid, 'suspend');
}
export function memberReadmitPath(aid: string): string {
  return memberVerbPath(aid, 'readmit');
}
export function memberRemovalPath(aid: string): string {
  return memberVerbPath(aid, 'removal');
}

/** The membership verb route for a roster state the app writes through the door. */
export function rosterStatePath(aid: string, state: RosterState): string {
  switch (state) {
    case 'suspended':
      return memberSuspendPath(aid);
    case 'active':
      return memberReadmitPath(aid);
    case 'removed':
      return memberRemovalPath(aid);
  }
}

/**
 * The signing prefix. The steward door verifies with the gateway's shared
 * `keriauth.DoorVerifier`, whose bound message is always
 * `idss-idp:<door url>:<aid>:<nonce>` (idss `keriauth.SignedMessagePrefix`) —
 * the same prefix the sign-in and spaces doors sign. What binds a signature to
 * THIS door is the door URL inside the message (`<api_url>/steward`), not a
 * door-specific prefix: a signature made for another door names another
 * address and is worthless here (ADR 0236 §5).
 */
export const STEWARD_DOOR_MESSAGE_PREFIX = 'idss-idp:';

/**
 * The three headers the steward proof rides in (idss
 * `idip_steward_door.go`: HeaderStewardAID / HeaderStewardChallenge /
 * HeaderStewardResponse). The gateway names them in its CORS grant, so a
 * cross-origin wallet build may send them.
 */
export const STEWARD_PROOF_HEADERS = {
  aid: 'X-Idss-Steward-Aid',
  challenge: 'X-Idss-Steward-Challenge',
  response: 'X-Idss-Steward-Response',
} as const;

/** The single-use challenge the door mints (snake_case on the wire). */
export interface StewardChallenge {
  /** The challenge id / nonce the bound message signs over. */
  challengeId: string;
  /** The door address to sign over — the gateway's own, NOT the act route. */
  door: string;
  /** ISO-8601 expiry (~2 minutes out); illustrative. */
  expiresAt: string;
}

/** The proof the door carries: the steward's AID and its signature over the bound message. */
export interface StewardProof {
  /** The steward's OWN AID (a group member), whose current key signed the challenge. */
  aid: string;
  challenge_id: string;
  /** The qb64 signature over {@link stewardBoundMessage}. */
  response: string;
}

/** A door opened for one act: the challenge is fetched and signed, ready to post. */
export interface DoorHandle {
  /**
   * POST one signed act to a route under `api_url`. Resolves with the gateway's
   * JSON body (or `undefined` for an empty 2xx). Throws {@link DoorRefused} on a
   * non-2xx (carrying the gateway's own reason — e.g. a rotated-out signer) and
   * {@link DoorUnreachable} when the POST never landed. A challenge is
   * single-use, so a second post on the same handle is refused as spent.
   */
  post<T = unknown>(route: string, payload?: Record<string, unknown>): Promise<T>;
}

/** What {@link openDoor} needs to open the door; all injectable for tests. */
export interface StewardDoorDeps {
  /** The descriptor's `api_url` — the steward API root `https://<apex>/api/v1/idip`. */
  apiUrl: string;
  /**
   * The steward's OWN AID — their member AID in the community group
   * (`KERIClient.groupMemberAid`), NOT the group AID, which the gateway refuses.
   */
  aid: string;
  /** Sign a UTF-8 message with that AID's current key → qb64 signature. */
  sign(message: string): Promise<string>;
  /** Injectable fetch for tests; defaults to the global. */
  fetchImpl?: typeof fetch;
}

/** Trim trailing slashes so `api_url` + path never doubles up. */
function base(apiUrl: string): string {
  return apiUrl.replace(/\/+$/, '');
}

/**
 * The door-bound message the steward's wallet signs:
 *   idss-idp:<door url>:<aid>:<challenge>
 * Bound to the door's own address (a signature harvested by a fake door is
 * worthless at the real one) and carrying the single-use challenge nonce.
 */
export function stewardBoundMessage(door: string, aid: string, nonce: string): string {
  return `${STEWARD_DOOR_MESSAGE_PREFIX}${door}:${aid}:${nonce}`;
}

/**
 * GET `<api_url>/steward/challenge` and read the challenge + the door address to
 * sign over. Returns `null` when the door cannot be reached or answers anything
 * but a well-formed 2xx challenge — the caller treats that as unreachable
 * (nothing is signed on the strength of a half-answer). `fetchImpl` is
 * injectable so tests drive it without a live door.
 */
export async function fetchStewardChallenge(
  apiUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<StewardChallenge | null> {
  const url = base(apiUrl) + CHALLENGE_PATH;
  let res: Response;
  try {
    res = await fetchImpl(url, { method: 'GET', headers: { Accept: 'application/json' } });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  let parsed: { challenge_id?: string; door?: string; expires_at?: string } | null;
  try {
    parsed = (await res.json()) as { challenge_id?: string; door?: string; expires_at?: string } | null;
  } catch {
    return null;
  }
  const challengeId = parsed?.challenge_id ?? '';
  const door = parsed?.door ?? '';
  // Both the nonce and the door address are load-bearing: a signature over a
  // missing door is worthless, so refuse a half-answer rather than sign nothing.
  if (!challengeId || !door) return null;
  return { challengeId, door, expiresAt: parsed?.expires_at ?? '' };
}

/**
 * POST a signed act to the door and map the answer. The proof goes in the
 * {@link STEWARD_PROOF_HEADERS}; the body is the verb's own payload and nothing
 * else. A 2xx resolves with the
 * JSON body (or `undefined` when empty). Every non-2xx is a {@link DoorRefused}
 * carrying the gateway's own `{code, message}` — read defensively, a body that
 * will not parse still refuses with the HTTP status. A thrown fetch is
 * {@link DoorUnreachable}, never mistaken for a refusal.
 */
async function postToDoor<T>(
  url: string,
  proof: StewardProof,
  payload: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [STEWARD_PROOF_HEADERS.aid]: proof.aid,
        [STEWARD_PROOF_HEADERS.challenge]: proof.challenge_id,
        [STEWARD_PROOF_HEADERS.response]: proof.response,
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    throw new DoorUnreachable(err instanceof Error ? err.message : String(err));
  }

  if (res.ok) {
    try {
      return (await res.json()) as T;
    } catch {
      return undefined as T;
    }
  }

  type ProblemBody = { code?: string; message?: string };
  let parsed: ProblemBody | null = null;
  try {
    parsed = (await res.json()) as ProblemBody;
  } catch {
    parsed = null;
  }
  throw new DoorRefused(
    res.status,
    parsed?.code ?? 'refused',
    parsed?.message ?? `the steward door refused the act (HTTP ${res.status}).`,
  );
}

/**
 * Open the steward door for one act: fetch a challenge and sign it as the
 * steward's own AID, returning a {@link DoorHandle} to post the act. The
 * challenge is single-use, so each act calls `openDoor` again.
 *
 * Throws {@link DoorUnreachable} when the descriptor names no steward API url or
 * the door mints no challenge. (The caller resolves the group AID first, so a
 * wallet that holds no group signer key is turned away before the door opens —
 * it throws `NotJoined` there.)
 */
export async function openDoor(deps: StewardDoorDeps): Promise<DoorHandle> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const apiUrl = base(deps.apiUrl);
  if (!apiUrl) {
    throw new DoorUnreachable('the descriptor names no steward API url (api_url)');
  }
  const challenge = await fetchStewardChallenge(apiUrl, fetchImpl);
  if (!challenge) {
    throw new DoorUnreachable('the steward door did not mint a challenge');
  }
  const response = await deps.sign(stewardBoundMessage(challenge.door, deps.aid, challenge.challengeId));
  const proof: StewardProof = { aid: deps.aid, challenge_id: challenge.challengeId, response };
  return {
    post<T = unknown>(route: string, payload: Record<string, unknown> = {}): Promise<T> {
      return postToDoor<T>(apiUrl + route, proof, payload, fetchImpl);
    },
  };
}
