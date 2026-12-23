/**
 * Backfilling a member's SharedProfile name/email from their Membership
 * credential (#903).
 *
 * A founder who founded through the IDSS operator app holds a Membership
 * credential carrying their `name` and `email`. Communities founded before the
 * space-creation fallback carried those fields (see
 * {@link ../spaces/fallback.communitySpacesRequestBody}) already hold a
 * SharedProfile with an empty `displayName`, so they render the founder as
 * "Unknown". This module decides whether to fill that profile from the held
 * credential on app start — and never overwrites a name the member has set.
 *
 * The decision is pure so it is unit-testable without a live backend or wallet.
 */

import {
  credentialIdentity,
  credentialSlug,
  isRevoked,
  type CredentialIdentity,
  type HeldCredential,
} from 'src/lib/signin/credential';

/** The SharedProfile fields the backfill reads and may fill. */
export interface ProfileFields {
  displayName: string;
  publicEmail: string;
}

/** The fields to write; `publicEmail` present only when it too was empty and
 *  the credential carried one. */
export interface ProfilePatch {
  displayName: string;
  publicEmail?: string;
}

/**
 * Decide what, if anything, to backfill into the member's SharedProfile.
 *
 *  - A `displayName` the member has already set is left alone → `null` (and
 *    the email is left alone with it — the member owns a set profile).
 *  - A credential with no `name` changes nothing → `null`.
 *  - Otherwise fill `displayName` from the credential's name, and `publicEmail`
 *    from its email only when the profile's email is also empty.
 */
export function decideProfileBackfill(
  current: ProfileFields,
  credential: CredentialIdentity,
): ProfilePatch | null {
  if (current.displayName.trim()) return null;
  if (!credential.name) return null;
  const patch: ProfilePatch = { displayName: credential.name };
  if (!current.publicEmail.trim() && credential.email) patch.publicEmail = credential.email;
  return patch;
}

/** What identifies the member's own Membership credential for the backfill. */
export interface MembershipMatch {
  /** The community's Membership schema SAID; when set, the credential must match. */
  membershipSchema?: string;
  /** This member's AID; when set, the credential must be issued to them. */
  holderAid?: string;
}

/**
 * True when `cred` is this member's live Membership credential: a credential
 * carrying no committee slug (a Membership, not a komiti credential), not
 * revoked, of the Membership schema when one is named, and issued to this
 * member when the holder is known.
 */
export function isOwnMembership(cred: HeldCredential, match: MembershipMatch): boolean {
  const sad = cred.sad;
  if (!sad) return false;
  if (isRevoked(cred)) return false;
  if (credentialSlug(cred)) return false;
  if (match.membershipSchema && sad.s !== match.membershipSchema) return false;
  if (match.holderAid && sad.a?.i && sad.a.i !== match.holderAid) return false;
  return true;
}

/**
 * Find the member's own Membership credential, or `null` when the wallet holds
 * none. Prefers one that carries a `name` (the whole point of the backfill), so
 * a nameless Membership never shadows a named one.
 */
export function findOwnMembership(
  creds: readonly HeldCredential[],
  match: MembershipMatch,
): HeldCredential | null {
  const own = creds.filter((c) => isOwnMembership(c, match));
  return own.find((c) => credentialIdentity(c).name !== '') ?? own[0] ?? null;
}
