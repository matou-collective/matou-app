/**
 * useProfileBackfill — fill a member's blank SharedProfile name/email from their
 * Membership credential on app start (#903).
 *
 * Communities founded through the IDSS operator app before the space-creation
 * fallback carried the founder's name/email (#903 part 1) already hold a
 * SharedProfile with an empty `displayName`, so the dashboard renders the
 * founder as "Unknown". Part 1 only helps communities created from here on;
 * this is the retroactive fix: on boot, when the member's own SharedProfile
 * `displayName` is empty and the wallet holds a Membership credential carrying
 * a `name`, fill `displayName` (and `publicEmail` when it too is empty). A name
 * the member has already set is never overwritten.
 *
 * Best-effort and non-blocking: the side effects are injected so the decision
 * and orchestration are unit-testable without a live backend or wallet, and any
 * failure leaves the profile as it was for the next boot to retry.
 */

import { getCommunityDescriptor } from 'src/lib/clientConfig';
import { useKERIClient } from 'src/lib/keri/client';
import { useIdentityStore } from 'src/stores/identity';
import type { CommunityDescriptor } from 'src/lib/descriptor';
import {
  credentialIdentity,
  type HeldCredential,
} from 'src/lib/signin/credential';
import { withLiveStanding } from 'src/lib/keri/communityStanding';
import {
  decideProfileBackfill,
  findOwnMembership,
  type ProfileFields,
} from 'src/lib/profile/backfill';
import { getMyProfiles, createOrUpdateProfile, type ObjectPayload } from 'src/lib/api/client';

/** The outcome of one backfill run, for logging and the boot caller. */
export type ProfileBackfillAction =
  | {
      action: 'none';
      reason: 'no-descriptor' | 'no-profile' | 'no-fill' | 'not-steward-member' | 'write-failed';
    }
  | { action: 'filled'; displayName: string; emailFilled: boolean };

/** Injectable side-effects; production defaults resolve the real client/stores. */
export interface ProfileBackfillDeps {
  getDescriptor(): Promise<CommunityDescriptor>;
  listCredentials(): Promise<HeldCredential[]>;
  holderAid(): string;
  /** The member's own SharedProfile (latest version), or `null` when none exists. */
  getSharedProfile(): Promise<ObjectPayload | null>;
  /**
   * Full-replace the SharedProfile with `data` under its existing `id`. Returns
   * whether the write was accepted — the backend validates the full payload
   * against the SharedProfile schema and rejects it (e.g. a missing required
   * field) rather than throwing, so the caller must check the result (#903).
   */
  saveProfile(id: string, data: Record<string, unknown>): Promise<{ success: boolean; error?: string }>;
}

function latest(profiles: ObjectPayload[] | undefined): ObjectPayload | null {
  if (!profiles || profiles.length === 0) return null;
  return profiles.reduce((a, b) => (b.version > a.version ? b : a));
}

function defaultDeps(): ProfileBackfillDeps {
  const keri = useKERIClient();
  const identity = useIdentityStore();

  const listCredentials = async (): Promise<HeldCredential[]> => {
    const client = keri.getSignifyClient();
    if (!client) return [];
    const held = (await client.credentials().list()) as HeldCredential[];
    return withLiveStanding(held, identity.aidPrefix);
  };

  return {
    getDescriptor: getCommunityDescriptor,
    listCredentials,
    holderAid: () => identity.aidPrefix ?? '',
    getSharedProfile: async () => latest((await getMyProfiles())['SharedProfile']),
    saveProfile: async (id, data) => createOrUpdateProfile('SharedProfile', data, { id }),
  };
}

export function useProfileBackfill(deps: ProfileBackfillDeps = defaultDeps()) {
  /**
   * Decide and, when it applies, run the backfill. Never throws into the boot
   * path — a wallet- or backend-side failure surfaces as a no-op; the profile
   * is left for the next boot to retry.
   */
  async function run(): Promise<ProfileBackfillAction> {
    let descriptor: CommunityDescriptor;
    try {
      descriptor = await deps.getDescriptor();
    } catch {
      return { action: 'none', reason: 'no-descriptor' };
    }

    const profile = await deps.getSharedProfile();
    if (!profile) return { action: 'none', reason: 'no-profile' };

    const current: ProfileFields = {
      displayName: String(profile.data.displayName ?? ''),
      publicEmail: String(profile.data.publicEmail ?? ''),
    };
    // A name the member has set needs no credential lookup (and is never
    // overwritten). Short-circuit before listing credentials.
    if (current.displayName.trim()) return { action: 'none', reason: 'no-fill' };

    const creds = await deps.listCredentials();
    const membership = findOwnMembership(creds, {
      holderAid: deps.holderAid(),
      ...(descriptor.schemas.membership?.said
        ? { membershipSchema: descriptor.schemas.membership.said }
        : {}),
    });
    if (!membership) return { action: 'none', reason: 'not-steward-member' };

    const patch = decideProfileBackfill(current, credentialIdentity(membership));
    if (!patch) return { action: 'none', reason: 'no-fill' };

    // Full-replace: merge the patch onto the existing data so no other field is
    // lost (the profiles endpoint replaces the whole object). The founder's
    // SharedProfile is seeded by HandleCreateCommunity without the required
    // `status` field, so a plain merge would be rejected by the schema (#903) —
    // supply the approved founder's status when none is recorded, never
    // overwriting one the profile already carries.
    const data: Record<string, unknown> = { ...profile.data, ...patch };
    if (!String(data.status ?? '').trim()) data.status = 'approved';

    const result = await deps.saveProfile(profile.id, data);
    if (!result.success) return { action: 'none', reason: 'write-failed' };
    return {
      action: 'filled',
      displayName: patch.displayName,
      emailFilled: patch.publicEmail !== undefined,
    };
  }

  return { run };
}
