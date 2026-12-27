/**
 * The steward door client (idss ADR 0311 d.7/d.8, this repo's #867).
 *
 * The door is the only way the app writes to the directory / catalogue / roster
 * on an IDSS backend: fetch a single-use challenge, sign it with the community
 * group AID's CURRENT key, POST the signed act. These tests pin the wire shape,
 * the door-bound signing message, and — load-bearing for the ticket's second
 * acceptance clause — that a refused proof (a rotated-out signer) surfaces the
 * gateway's reason to the steward rather than being swallowed.
 *
 * The idss side settles the exact routes and the signed-message prefix (spec
 * §4.1); a drift there re-points the constants and reds these tests, so neither
 * repo guesses silently.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  openDoor,
  fetchStewardChallenge,
  stewardBoundMessage,
  CHALLENGE_PATH,
  DIRECTORY_CREDENTIALS_PATH,
  type StewardDoorDeps,
} from 'src/lib/keri/steward/door';
import { DoorRefused, DoorUnreachable, userFacingMessage } from 'src/lib/keri/steward/errors';
import { KERIClient } from 'src/lib/keri/client';

const API_URL = 'https://whakatohea.idss.nz/api/v1/idip';
const DOOR = `${API_URL}/steward`;
const ORG_AID = 'EOrgGroupAid0000000000000000000000000000000';

const challengeResponse = { challenge_id: 'nonce-123', door: DOOR, expires_at: '2026-12-05T00:02:00Z' };

/** A signer that records what it was asked to sign and returns a fixed qb64. */
function recordingSigner() {
  const signed: string[] = [];
  const sign = vi.fn(async (message: string) => {
    signed.push(message);
    return '0BStubSignatureQb64';
  });
  return { sign, signed };
}

function deps(fetchImpl: typeof fetch, sign: StewardDoorDeps['sign']): StewardDoorDeps {
  return { apiUrl: API_URL, aid: ORG_AID, sign, fetchImpl };
}

describe('stewardBoundMessage', () => {
  it('binds to the door address, the aid and the nonce with the gateway idss-idp prefix', () => {
    expect(stewardBoundMessage(DOOR, ORG_AID, 'nonce-123')).toBe(
      `idss-idp:${DOOR}:${ORG_AID}:nonce-123`,
    );
  });
});

describe('fetchStewardChallenge', () => {
  it('GETs <api_url>/steward/challenge and reads the challenge + door', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(challengeResponse), { status: 200 }));
    const challenge = await fetchStewardChallenge(API_URL, fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).toHaveBeenCalledWith(API_URL + CHALLENGE_PATH, expect.objectContaining({ method: 'GET' }));
    expect(challenge).toEqual({ challengeId: 'nonce-123', door: DOOR, expiresAt: '2026-12-05T00:02:00Z' });
  });

  it('trims a trailing slash on api_url so the path never doubles', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(challengeResponse), { status: 200 }));
    await fetchStewardChallenge(API_URL + '/', fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).toHaveBeenCalledWith(API_URL + CHALLENGE_PATH, expect.anything());
  });

  it('returns null on a thrown fetch, a non-2xx, or a half-answer (missing door)', async () => {
    const threw = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(await fetchStewardChallenge(API_URL, threw as unknown as typeof fetch)).toBeNull();
    const bad = vi.fn(async () => new Response('{}', { status: 503 }));
    expect(await fetchStewardChallenge(API_URL, bad as unknown as typeof fetch)).toBeNull();
    const half = vi.fn(async () => new Response(JSON.stringify({ challenge_id: 'x' }), { status: 200 }));
    expect(await fetchStewardChallenge(API_URL, half as unknown as typeof fetch)).toBeNull();
  });
});

describe('openDoor', () => {
  it('fetches a challenge, signs the door-bound message, and posts the proof headers + payload', async () => {
    const signer = recordingSigner();
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith(CHALLENGE_PATH)) {
        return new Response(JSON.stringify(challengeResponse), { status: 200 });
      }
      expect(url).toBe(API_URL + DIRECTORY_CREDENTIALS_PATH);
      // The proof rides in the gateway's three headers, NEVER the body
      // (idss idip_steward_door.go): the body is the verb's own.
      const headers = new Headers(init!.headers);
      expect(headers.get('X-Idss-Steward-Aid')).toBe(ORG_AID);
      expect(headers.get('X-Idss-Steward-Challenge')).toBe('nonce-123');
      expect(headers.get('X-Idss-Steward-Response')).toBe('0BStubSignatureQb64');
      const sent = JSON.parse(init!.body as string);
      expect(sent).toEqual({ said: 'ECredSaid', credential: '-cesr-bytes-' });
      expect(sent).not.toHaveProperty('proof');
      return new Response(JSON.stringify({ accepted: true }), { status: 200 });
    });

    const handle = await openDoor(deps(fetchImpl as unknown as typeof fetch, signer.sign));
    const result = await handle.post(DIRECTORY_CREDENTIALS_PATH, { said: 'ECredSaid', credential: '-cesr-bytes-' });

    expect(result).toEqual({ accepted: true });
    // Signed over the door the CHALLENGE named, not the act route (ADR 0236 §5).
    expect(signer.signed).toEqual([`idss-idp:${DOOR}:${ORG_AID}:nonce-123`]);
  });

  it('resolves undefined for an empty 2xx (e.g. a 204 roster write)', async () => {
    const signer = recordingSigner();
    const fetchImpl = vi.fn(async (url: string) =>
      url.endsWith(CHALLENGE_PATH)
        ? new Response(JSON.stringify(challengeResponse), { status: 200 })
        : new Response(null, { status: 204 }),
    );
    const handle = await openDoor(deps(fetchImpl as unknown as typeof fetch, signer.sign));
    expect(await handle.post('/some/route')).toBeUndefined();
  });

  it('throws DoorUnreachable when the descriptor names no steward API url', async () => {
    const signer = recordingSigner();
    await expect(
      openDoor({ apiUrl: '', aid: ORG_AID, sign: signer.sign, fetchImpl: fetch }),
    ).rejects.toBeInstanceOf(DoorUnreachable);
    expect(signer.sign).not.toHaveBeenCalled();
  });

  it('throws DoorUnreachable when the door mints no challenge — nothing signed', async () => {
    const signer = recordingSigner();
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 503 }));
    await expect(
      openDoor(deps(fetchImpl as unknown as typeof fetch, signer.sign)),
    ).rejects.toBeInstanceOf(DoorUnreachable);
    expect(signer.sign).not.toHaveBeenCalled();
  });

  it('surfaces a refused proof (rotated-out signer) with the gateway reason — the ticket acceptance', async () => {
    const signer = recordingSigner();
    const refusal = { code: 'signature', message: 'Signer is not a current steward of this community.' };
    const fetchImpl = vi.fn(async (url: string) =>
      url.endsWith(CHALLENGE_PATH)
        ? new Response(JSON.stringify(challengeResponse), { status: 200 })
        : new Response(JSON.stringify(refusal), { status: 401 }),
    );
    const handle = await openDoor(deps(fetchImpl as unknown as typeof fetch, signer.sign));

    const err = await handle.post(DIRECTORY_CREDENTIALS_PATH, { said: 'X', credential: 'y' }).catch((e) => e);
    expect(err).toBeInstanceOf(DoorRefused);
    expect(err.status).toBe(401);
    expect(err.code).toBe('signature');
    // The steward sees the gateway's own words, verbatim — not a generic error.
    expect(userFacingMessage(err)).toBe('Signer is not a current steward of this community.');
  });

  it('a non-2xx with an unreadable body still refuses with the HTTP status', async () => {
    const signer = recordingSigner();
    const fetchImpl = vi.fn(async (url: string) =>
      url.endsWith(CHALLENGE_PATH)
        ? new Response(JSON.stringify(challengeResponse), { status: 200 })
        : new Response('not json', { status: 400 }),
    );
    const handle = await openDoor(deps(fetchImpl as unknown as typeof fetch, signer.sign));
    const err = await handle.post(DIRECTORY_CREDENTIALS_PATH, {}).catch((e) => e);
    expect(err).toBeInstanceOf(DoorRefused);
    expect(err.status).toBe(400);
    expect(err.code).toBe('refused');
  });

  it('a thrown fetch on the act POST is DoorUnreachable, never a refusal', async () => {
    const signer = recordingSigner();
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith(CHALLENGE_PATH)) return new Response(JSON.stringify(challengeResponse), { status: 200 });
      throw new TypeError('Failed to fetch');
    });
    const handle = await openDoor(deps(fetchImpl as unknown as typeof fetch, signer.sign));
    await expect(handle.post(DIRECTORY_CREDENTIALS_PATH, {})).rejects.toBeInstanceOf(DoorUnreachable);
  });
});

/**
 * The group-AID signing path the door wires up (reviewer gate, PR #874 round 1).
 * A group AID signs with its member key resolved via identifiers().get() — the
 * FULL HabState carries the `group` keeper block manager.get() needs. A
 * list() summary carries no `group` block, so the personal-AID getSigner (which
 * reads from list()) throws 'No algo specified' and could never sign for a
 * group AID. These tests pin that distinction so the defect cannot return green.
 */
describe('KERIClient.signGroupMemberChallenge', () => {
  const GROUP = 'EGROUPaid0000000000000000000000000000000000';

  function clientWith(hab: Record<string, unknown>, signImpl: (...a: unknown[]) => unknown) {
    const kc = new KERIClient();
    const get = vi.fn(async () => hab);
    const managerGet = vi.fn((h: Record<string, unknown>) => {
      // Mirror signify's IdentifierManagerFactory.get: no algo block → throw.
      if (!h.group && !h.salty && !h.randy && !h.extern) throw new Error('No algo specified');
      return { sign: signImpl };
    });
    const stub = {
      state: vi.fn(async () => ({})),
      identifiers: () => ({
        get,
        list: vi.fn(async () => ({ aids: [{ name: hab.name, prefix: hab.prefix }] })),
      }),
      manager: { get: managerGet },
    };
    (kc as unknown as { client: unknown }).client = stub;
    (kc as unknown as { connected: boolean }).connected = true;
    return { kc, get, managerGet };
  }

  it('resolves the full group hab via identifiers().get and signs non-indexed', async () => {
    const groupHab = { name: 'matou', prefix: GROUP, group: { mhab: {} } };
    const sign = vi.fn(async (_bytes: unknown, indexed?: boolean) => {
      expect(indexed).toBe(false); // Cigar, the shape the other doors post
      return [{ qb64: '0BGroupMemberSig' }];
    });
    const { kc, get } = clientWith(groupHab, sign as unknown as (...a: unknown[]) => unknown);
    const sig = await kc.signGroupMemberChallenge(GROUP, `idss-idp:door:${GROUP}:n1`);
    expect(sig).toBe('0BGroupMemberSig');
    expect(get).toHaveBeenCalledWith(GROUP);
  });

  it('a list() summary hab (no group keeper block) throws — why getSigner cannot sign a group AID', async () => {
    const listSummary = { name: 'matou', prefix: GROUP }; // the shape list() returns
    const { kc } = clientWith(listSummary, vi.fn());
    await expect(kc.signGroupMemberChallenge(GROUP, 'm')).rejects.toThrow(/No algo specified/);
  });
});
