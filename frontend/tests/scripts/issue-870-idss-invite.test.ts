/**
 * The IDSS invite flow (#870, spec §7, idss ADR 0311 d.12).
 *
 * On an IDSS backend the app's Invite mints the GATEWAY's invite token through
 * the steward door with a credential preset — NOT the Coa pre-created invite.
 * These pin: the mint posts to the invite route through the door signed by the
 * group AID's current key; Membership is always in the preset (locked on);
 * single-/multi-use and expiry ride the payload; the result carries the
 * app-first link (the gateway's own when it returns one, else the token); a
 * refused door surfaces the gateway's reason; and a non-IDSS backend is refused
 * without ever opening a door (the Coa path owns that).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { openDoor } = vi.hoisted(() => ({ openDoor: vi.fn() }));
const { getCommunityDescriptor } = vi.hoisted(() => ({ getCommunityDescriptor: vi.fn() }));
const { resolveHeldOrgGroup } = vi.hoisted(() => ({ resolveHeldOrgGroup: vi.fn() }));
const { signGroupMemberChallenge, groupMemberAid } = vi.hoisted(() => ({
  signGroupMemberChallenge: vi.fn(),
  groupMemberAid: vi.fn(),
}));

vi.mock('src/lib/keri/steward/door', async (importOriginal) => {
  const actual = await importOriginal<typeof import('src/lib/keri/steward/door')>();
  return { ...actual, openDoor };
});
vi.mock('src/lib/clientConfig', () => ({ getCommunityDescriptor }));
vi.mock('src/composables/useOrgActInbox', () => ({ resolveHeldOrgGroup }));
vi.mock('src/lib/keri/client', () => ({
  useKERIClient: () => ({
    getSignifyClient: () => ({}),
    signGroupMemberChallenge,
    groupMemberAid,
  }),
}));

import { useIdssInvite } from 'src/composables/useIdssInvite';
import { STEWARD_INVITES_PATH } from 'src/lib/keri/steward/door';
import { DoorRefused } from 'src/lib/keri/steward/errors';

const ORG_AID = 'EOrgGroupAid0000000000000000000000000000000';
const STEWARD_AID = 'EStewardOwnAid00000000000000000000000000000';
const API_URL = 'https://whakatohea.idss.nz/api/v1/idip';

function idssDescriptor(over: Record<string, unknown> = {}) {
  return { version: '1.1', backend_kind: 'idss', api_url: API_URL, ...over };
}

/** A door handle that records every post and answers with `response`. */
function recordingDoor(response: unknown) {
  const posts: Array<{ route: string; payload: Record<string, unknown> }> = [];
  const post = vi.fn(async (route: string, payload: Record<string, unknown> = {}) => {
    posts.push({ route, payload });
    return response;
  });
  return { handle: { post }, posts };
}

describe('useIdssInvite (#870)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCommunityDescriptor.mockResolvedValue(idssDescriptor());
    resolveHeldOrgGroup.mockResolvedValue(ORG_AID);
    signGroupMemberChallenge.mockResolvedValue('0BStubSig');
    groupMemberAid.mockResolvedValue(STEWARD_AID);
  });

  it('mints through the door: posts the preset + flags to the invite route, signed as the steward own AID (not the group)', async () => {
    const { handle, posts } = recordingDoor({ token: 'TOK123', app_link: 'matou://join?t=TOK123' });
    openDoor.mockResolvedValue(handle);

    const invite = useIdssInvite();
    const ok = await invite.createInvite({ presetSlugs: ['volunteer'], singleUse: true });

    expect(ok).toBe(true);
    // The door is opened against the descriptor's api_url, naming the STEWARD'S
    // OWN AID — the gateway refuses the group AID itself (not_steward).
    expect(groupMemberAid).toHaveBeenCalledWith(ORG_AID);
    expect(openDoor).toHaveBeenCalledWith(
      expect.objectContaining({ apiUrl: API_URL, aid: STEWARD_AID, sign: expect.any(Function) }),
    );
    // It signs with the group AID's current member key.
    const { sign } = openDoor.mock.calls[0]![0] as { sign: (m: string) => Promise<string> };
    await sign('msg');
    expect(signGroupMemberChallenge).toHaveBeenCalledWith(ORG_AID, 'msg');
    // One post, to the invite-mint route, Membership always in the preset.
    expect(posts).toHaveLength(1);
    expect(posts[0]!.route).toBe(STEWARD_INVITES_PATH);
    expect(posts[0]!.payload.preset).toEqual(['membership', 'volunteer']);
    // The gateway's flag is `multi_use` (keriawire.MintInviteRequest).
    expect(posts[0]!.payload.multi_use).toBe(false);
    expect(posts[0]!.payload).not.toHaveProperty('single_use');
    // The app-first link is the gateway's own.
    expect(invite.result.value).toEqual({ link: 'matou://join?t=TOK123', token: 'TOK123' });
  });

  it('locks Membership on even when the caller omits it, and de-dupes', async () => {
    const { posts } = (() => {
      const r = recordingDoor({ token: 'T' });
      openDoor.mockResolvedValue(r.handle);
      return r;
    })();

    const invite = useIdssInvite();
    await invite.createInvite({ presetSlugs: ['membership', 'volunteer'], singleUse: false });
    expect(posts[0]!.payload.preset).toEqual(['membership', 'volunteer']);
    expect(posts[0]!.payload.multi_use).toBe(true);
  });

  it('never puts Administrator in the preset (founding is the promotion rail, §5.2)', async () => {
    const r = recordingDoor({ token: 'T' });
    openDoor.mockResolvedValue(r.handle);

    const invite = useIdssInvite();
    await invite.createInvite({ presetSlugs: ['administrator', 'volunteer'], singleUse: true });
    expect(r.posts[0]!.payload.preset).toEqual(['membership', 'volunteer']);
  });

  it('carries an expiry when one is set', async () => {
    const { posts } = (() => {
      const r = recordingDoor({ token: 'T' });
      openDoor.mockResolvedValue(r.handle);
      return r;
    })();

    const invite = useIdssInvite();
    await invite.createInvite({ presetSlugs: [], singleUse: true, expiresInDays: 7 });
    expect(typeof posts[0]!.payload.expires_at).toBe('string');
    // ~7 days out.
    const ms = Date.parse(posts[0]!.payload.expires_at as string) - Date.now();
    expect(ms).toBeGreaterThan(6.5 * 24 * 3600 * 1000);
    expect(ms).toBeLessThan(7.5 * 24 * 3600 * 1000);
  });

  it('falls back to the token as the link when the gateway returns none', async () => {
    const r = recordingDoor({ token: 'BARE-TOKEN' });
    openDoor.mockResolvedValue(r.handle);

    const invite = useIdssInvite();
    await invite.createInvite({ presetSlugs: [], singleUse: true });
    expect(invite.result.value).toEqual({ link: 'BARE-TOKEN', token: 'BARE-TOKEN' });
  });

  it('refuses on a non-IDSS backend without ever opening a door', async () => {
    getCommunityDescriptor.mockResolvedValue(idssDescriptor({ backend_kind: 'coa' }));
    const invite = useIdssInvite();
    const ok = await invite.createInvite({ presetSlugs: [], singleUse: true });
    expect(ok).toBe(false);
    expect(openDoor).not.toHaveBeenCalled();
    expect(invite.result.value).toBeNull();
    expect(invite.error.value).toMatch(/IDSS/);
  });

  it('surfaces a refused door with the gateway reason, result stays null', async () => {
    const post = vi.fn(async () => {
      throw new DoorRefused(403, 'rotated_out', 'that signer is no longer a steward.');
    });
    openDoor.mockResolvedValue({ post });

    const invite = useIdssInvite();
    const ok = await invite.createInvite({ presetSlugs: [], singleUse: true });
    expect(ok).toBe(false);
    expect(invite.error.value).toBe('that signer is no longer a steward.');
    expect(invite.result.value).toBeNull();
  });
});
