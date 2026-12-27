/**
 * The wallet's view of one held credential, and the words its card wears.
 *
 * Two surfaces draw a held credential as a card — the wallet's Credentials tab
 * and the sign-in approve screen (#683), which shows the credential about to be
 * presented as the very card the member already knows from their wallet. Both
 * map the agent's raw record and word the card through this module, so the two
 * cannot drift apart.
 *
 * Pure: no store, no client. The wallet store supplies the schema titles it
 * fetched; the approve screen reads the schema the agent returned on the record.
 */

import { parseCredentialDisplay, type CredentialDisplay } from 'src/lib/credentialAppearance';
import { ADMINISTRATOR_SLUG } from 'src/lib/descriptor';

export interface WalletCredential {
  said: string;
  schemaSaid: string;
  schemaTitle: string;
  schemaDescription: string;
  issuerAid: string;
  issueeAid: string;
  communityName: string;
  role: string;
  permissions: string[];
  joinedAt: string;
  issuedAt: string;
  status: string;
  // Endorsement-specific
  claim: string;
  endorsementType: string;
  // Event attendance-specific
  eventName: string;
  eventType: string;
  // IDSS committee slug (a.committee), if any
  committee: string;
  // IDSS "look" (a.display), if the community styled the credential
  display?: CredentialDisplay;
  /** The community catalogue slug this credential was matched to, when the
   *  wallet dressed it in its catalogue entry (credentialCatalogueLook). */
  catalogueSlug?: string;
}

/** A schema's title and description, keyed by schema SAID. */
export type SchemaInfoMap = Map<string, { title: string; description: string }>;

/**
 * Map the agent's raw credential record to a {@link WalletCredential}. The
 * schema's title and description come from `schemaMap` when it knows the
 * schema, else from the schema the agent returned on the record itself.
 * `fallbackIssuee` stands in when the credential names no issuee.
 */
export function toWalletCredential(
  cred: Record<string, unknown>,
  schemaMap: SchemaInfoMap = new Map(),
  fallbackIssuee = '',
): WalletCredential {
  const sad = cred.sad as Record<string, unknown> | undefined;
  const attrs = (sad?.a || {}) as Record<string, unknown>;
  const statusObj = cred.status as Record<string, unknown> | undefined;
  const schemaSaid = (sad?.s as string) || '';
  const onRecord =
    cred.schema && typeof cred.schema === 'object' ? (cred.schema as Record<string, unknown>) : undefined;
  const schema = schemaMap.get(schemaSaid);

  return {
    said: (sad?.d as string) || '',
    schemaSaid,
    schemaTitle: schema?.title || (onRecord?.title as string) || '',
    schemaDescription: schema?.description || (onRecord?.description as string) || '',
    issuerAid: (sad?.i as string) || '',
    issueeAid: (attrs.i as string) || fallbackIssuee,
    communityName: (attrs.communityName as string) || '',
    role: (attrs.role as string) || '',
    permissions: (attrs.permissions as string[]) || [],
    joinedAt: (attrs.joinedAt as string) || '',
    issuedAt: (attrs.dt as string) || '',
    status: (statusObj?.s as string) || 'unknown',
    claim: (attrs.claim as string) || '',
    endorsementType: (attrs.endorsementType as string) || '',
    eventName: (attrs.eventName as string) || '',
    eventType: (attrs.eventType as string) || '',
    committee: (attrs.committee as string) || '',
    display: parseCredentialDisplay(attrs.display),
  };
}

/**
 * True when the current member (`myAid`) is the credential's issuer.
 *
 * The wallet uses this to word a card "Issued" (with a "To:" recipient line)
 * versus "Received", and to orient the relationship graph's edges. It must test
 * the *issuer*, not merely that the recipient is someone else: a credential
 * issued to another member can still surface in a member's wallet (e.g. a shared
 * registry), and labelling every such credential "Issued" falsely claims the
 * member issued it (#740).
 */
export function isIssuedByMe(cred: Pick<WalletCredential, 'issuerAid'>, myAid: string): boolean {
  return !!myAid && cred.issuerAid === myAid;
}

/**
 * One role-bearing credential shaped for the backend's
 * `POST /api/v1/sync/credentials` (the backend's `keri.Credential`).
 */
export interface BackendSyncCredential {
  said: string;
  issuer: string;
  recipient: string;
  schema: string;
  data: { communityName: string; role: string; joinedAt: string };
}

/**
 * The backend role string a held credential grants, resolved from its catalogue
 * slug rather than the `role` attribute IDSS is deleting (idss#1956; ADR 0311
 * §3.4).
 *
 * On an IDSS community the two app roles derive from the two built-in
 * credentials, keyed on the SLUG, never a display name (the community renames
 * freely) and never the `role` string:
 *   - holding **Administrator** (the committee slug `administrator`) → founding
 *     member — synced as `administrator`, which MapKERIRole resolves to the
 *     founding-member bundle on the backend;
 *   - holding **Membership** (no committee slug; the community's Membership
 *     schema) → member.
 * Every other catalogue credential opens a service door (DDR 0273) and grants no
 * app role, so it resolves to `''`.
 *
 * A Coa-only credential carries its `role` string and no committee slug, so it
 * resolves to that string unchanged (§11); an IDSS Membership keeps resolving
 * from its `role` string too until idss#1956 deletes it, after which the
 * membership-schema match supplies plain member.
 */
export function syncRoleForCredential(
  cred: Pick<WalletCredential, 'committee' | 'role' | 'schemaSaid'>,
  membershipSchemaSaid?: string,
): string {
  const slug = (cred.committee ?? '').trim();
  if (slug) {
    // A committee-schema credential: Administrator is the one that carries an
    // app role; every other (finance, cultural, …) is a service-door key.
    return slug === ADMINISTRATOR_SLUG ? ADMINISTRATOR_SLUG : '';
  }
  // No committee slug → a Membership-kind credential. Its `role` string still
  // carries the role on Coa-only and on IDSS until idss#1956 deletes it; once
  // deleted, a Membership of the community's own schema resolves to plain member.
  const role = (cred.role ?? '').trim();
  if (role) return role;
  if (membershipSchemaSaid && cred.schemaSaid === membershipSchemaSaid) return 'member';
  return '';
}

/**
 * The role-bearing credentials a member holds on their own AID, shaped for the
 * backend sync endpoint.
 *
 * The backend resolves a caller's RBAC roles from its local credential cache
 * (CredentialRoleLookup, #739). That cache is populated only from credentials
 * the frontend syncs, or from the community credential tree — which a member
 * cannot read while their any-sync ACL lacks the read key. So a received
 * Operations Steward / Administrator credential that shows in the wallet (read
 * straight from KERIA) never reached the cache, and the member stayed
 * "insufficient permissions" (#744). Syncing every held role credential from the
 * wallet closes that gap, so a received steward credential upgrades the
 * effective role even while the profile/credential trees lag.
 *
 * The role each credential grants is resolved by {@link syncRoleForCredential}
 * (schema + catalogue slug), not read from the `role` attribute, so a received
 * Administrator still upgrades the holder even once IDSS deletes `role`. A
 * credential that grants no app role (someone else's, a service-door key, an
 * endorsement/event credential) is left out; a revoked credential must not
 * re-grant a role, so it is skipped too.
 */
export function roleCredentialsForBackendSync(
  creds: readonly WalletCredential[],
  myAid: string,
  membershipSchemaSaid?: string,
): BackendSyncCredential[] {
  if (!myAid) return [];
  return creds
    .filter((c) => c.issueeAid === myAid && !isRevokedStatus(c.status))
    .map((c) => ({ cred: c, role: syncRoleForCredential(c, membershipSchemaSaid) }))
    .filter(({ role }) => !!role)
    .map(({ cred, role }) => ({
      said: cred.said,
      issuer: cred.issuerAid,
      recipient: cred.issueeAid,
      schema: cred.schemaSaid,
      data: { communityName: cred.communityName, role, joinedAt: cred.joinedAt },
    }));
}

/** True when a credential's status says it has been revoked. */
export function isRevokedStatus(status: string): boolean {
  const s = status.toLowerCase();
  return s === '1' || s === 'revoked';
}

/** The status chip's word: Active, Revoked, or the raw status while pending. */
export function credentialStatusLabel(status: string): string {
  const s = status.toLowerCase();
  if (s === '0' || s === 'issued' || s === 'valid') return 'Active';
  if (s === '1' || s === 'revoked') return 'Revoked';
  return status || 'Pending';
}

/**
 * An IDSS credential names the slug services gate on — the panel card's
 * "services know it as" line. Legacy (Mātou-schema) credentials have none.
 */
export function credentialCardServiceName(
  cred: Pick<WalletCredential, 'display' | 'committee' | 'role' | 'catalogueSlug'>,
): string {
  if (!cred.display && !cred.committee) return '';
  return cred.committee || cred.catalogueSlug || cred.role || '';
}
