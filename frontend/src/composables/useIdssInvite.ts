/**
 * The IDSS invite flow (spec §7, idss ADR 0311 d.12).
 *
 * On an IDSS backend the app's Invite mints the GATEWAY's invite token through
 * the steward door (§4), carrying a credential PRESET picked from the catalogue
 * (DDR 0217 r.4): single- or multi-use, with an optional expiry. The gateway
 * bakes the preset into the token so the joining member is issued those
 * credentials on admission (the registration exchange carries it, ADR 0235 d.8),
 * and answers with the token and the app-first link the wallet shares (W-S0,
 * idss DDR 0230). The preset picker reads the catalogue (§3.1) and hides retired
 * entries; Membership is locked on (it is what makes the joiner a member).
 *
 * This is NOT `usePreCreatedInvite` — that is the Coa-only pre-created invite
 * (an ephemeral agent + mnemonic + endorsement credential), which stays for
 * Coa-only backends and is never used on IDSS (ADR 0311 d.12). There is no
 * browser join and no ephemeral agent here: one signed door post, one token.
 */
import { ref } from 'vue';
import { useKERIClient } from 'src/lib/keri/client';
import { getCommunityDescriptor } from 'src/lib/clientConfig';
import { BACKEND_KIND_IDSS, MEMBERSHIP_SLUG, ADMINISTRATOR_SLUG } from 'src/lib/descriptor';
import { resolveHeldOrgGroup } from 'src/composables/useOrgActInbox';
import { openDoor, STEWARD_INVITES_PATH } from 'src/lib/keri/steward/door';
import { userFacingMessage } from 'src/lib/keri/steward/errors';

/** What the steward asks the gateway to mint. */
export interface IdssInviteConfig {
  /**
   * The catalogue slugs the joiner is issued on admission. Membership is always
   * included (the composable forces it on) so the token always confers
   * membership; other entries are the extra credentials the preset grants.
   */
  presetSlugs: string[];
  /** Single-use (one joiner) vs multi-use (reusable until expiry). */
  singleUse: boolean;
  /** Optional expiry window in days; omitted → the gateway's default / no expiry. */
  expiresInDays?: number;
}

/** What the gateway minted: the app-first link to share and the raw token. */
export interface IdssInviteResult {
  /** The app-first link / QR payload (W-S0). Falls back to the token when the
   *  gateway returns no link of its own. */
  link: string;
  /** The gateway invite token. */
  token: string;
}

/** The gateway's mint response, read defensively (snake_case on the wire). */
interface MintResponse {
  token?: string;
  invite_token?: string;
  /** idss keriawire.StewardInviteView — the app-first link. */
  app_link?: string;
  link?: string;
  invite_url?: string;
  url?: string;
}

export function useIdssInvite() {
  const keriClient = useKERIClient();

  const isSubmitting = ref(false);
  const error = ref<string | null>(null);
  const result = ref<IdssInviteResult | null>(null);

  /**
   * Mint the gateway invite token through the steward door. Resolves `true` on
   * success (with {@link result} set); `false` with {@link error} set otherwise.
   * Unlike the issuance pushes (§4.3, best-effort), a failed mint is FATAL to the
   * invite — no token was created, so there is nothing to share.
   */
  async function createInvite(config: IdssInviteConfig): Promise<boolean> {
    isSubmitting.value = true;
    error.value = null;
    result.value = null;

    try {
      const descriptor = await getCommunityDescriptor();
      if (descriptor.backend_kind !== BACKEND_KIND_IDSS) {
        throw new Error('The gateway invite is only available on an IDSS backend.');
      }

      const client = keriClient.getSignifyClient();
      if (!client) throw new Error('Not connected to KERIA');
      // A steward is a current signer of the community group AID — the same
      // identifier the door admits (§4). resolveHeldOrgGroup throws NotJoined
      // when this wallet holds no group signer key, so a non-steward is turned
      // away before the door opens.
      const orgAid = await resolveHeldOrgGroup(client);

      const door = await openDoor({
        apiUrl: descriptor.api_url ?? '',
        // The proof names the steward's OWN AID — the gateway refuses the
        // group AID itself — signed with that member's current key.
        aid: await keriClient.groupMemberAid(orgAid),
        sign: (message: string) => keriClient.signGroupMemberChallenge(orgAid, message),
      });

      // Membership is always on: the token must confer membership regardless of
      // what the steward ticked, so the joiner becomes a member on admission.
      // Administrator (the founding built-in) is NEVER in a preset: founding
      // member is conferred by the promotion rail — a group rotation — not by
      // issuing the credential flat (§5.2); an invite that issued Administrator
      // would mint a founding member with no signing power (the #669 guard).
      const preset = Array.from(new Set([MEMBERSHIP_SLUG, ...config.presetSlugs])).filter(
        (slug) => slug !== ADMINISTRATOR_SLUG,
      );
      const payload: Record<string, unknown> = {
        preset,
        // idss keriawire.MintInviteRequest: the flag is `multi_use` (absent =
        // single-use).
        multi_use: !config.singleUse,
      };
      if (config.expiresInDays && config.expiresInDays > 0) {
        const expiry = new Date(Date.now() + config.expiresInDays * 24 * 60 * 60 * 1000);
        payload.expires_at = expiry.toISOString();
      }

      const minted = (await door.post<MintResponse>(STEWARD_INVITES_PATH, payload)) ?? {};
      const token = minted.token ?? minted.invite_token ?? '';
      // Present the gateway's own app-first link when it returns one; otherwise
      // the token is the shareable code (the exact link shape is the gateway's
      // contract to settle — spec §7, §12).
      const link = minted.app_link || minted.link || minted.invite_url || minted.url || token;
      if (!link) {
        throw new Error('The gateway minted no invite token.');
      }
      result.value = { link, token };
      return true;
    } catch (err) {
      error.value = userFacingMessage(err);
      console.error('[IdssInvite] mint failed:', err);
      return false;
    } finally {
      isSubmitting.value = false;
    }
  }

  function reset() {
    isSubmitting.value = false;
    error.value = null;
    result.value = null;
  }

  return { isSubmitting, error, result, createInvite, reset };
}
