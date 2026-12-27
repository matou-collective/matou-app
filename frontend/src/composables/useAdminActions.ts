/**
 * Composable for admin actions on registrations
 * Provides approve, decline, and message functionality
 */
import { ref, readonly } from 'vue';
import { Notify } from 'quasar';
import { useKERIClient } from 'src/lib/keri/client';
import { isLikelyCredentialSaid } from 'src/lib/keri/said';
import { useIdentityStore } from 'stores/identity';
import { useProfilesStore } from 'stores/profiles';
import { fetchOrgConfig } from 'src/api/config';
import { getCommunityDescriptor, getMembershipSchemaSaid, getCredentialCatalogue } from 'src/lib/clientConfig';
import { BACKEND_KIND_IDSS, ADMINISTRATOR_SLUG, MEMBERSHIP_SLUG, type CatalogueEntry } from 'src/lib/descriptor';
import { IDSS_STEWARD_APP_ROLE } from 'src/lib/spaces/steward';
import { resolveCommunityLogoRef } from 'src/lib/credentialAppearance';
import {
  REVOKE_CHECK_PATH,
  readFloorAnswer,
  resolveCatalogueSchema,
  buildCatalogueAttributes,
  usesCommunityLogo,
} from 'src/lib/keri/steward/catalogueIssue';
import {
  CATALOGUE_CREATE_PATH,
  catalogueRenamePath,
  catalogueDescribePath,
  catalogueAppearancePath,
  catalogueRetirePath,
  catalogueDeletePath,
  isDeletable,
  buildCreatePayload,
  deriveSlug,
  buildRenamePayload,
  buildDescribePayload,
  buildAppearancePayload,
  touchesAppearance,
  touchesRetire,
  type CatalogueDraft,
  type CatalogueUpdate,
} from 'src/lib/keri/steward/catalogueManage';
import { buildMembershipAttributes, type MembershipBackend } from 'src/lib/membershipAttributes';
import type { PendingRegistration } from './useRegistrationPolling';
import { buildOobiCandidates } from 'src/lib/registrationResolve';
import { BACKEND_URL, createOrUpdateProfile, getProfileById, grantStewardAdmin, initMemberProfiles, sendRegistrationApprovedNotification, removeMember as removeMemberAPI } from 'src/lib/api/client';
import { resolveIssuingRegistry, resolveOrgRegistryId } from 'src/lib/keri/registry';
import { pushHistoryWhenSigner } from 'src/lib/keri/steward/promotionHistory';
import { findActiveIssuedCredentialSaid, isCredentialRevoked, type WalletCredential } from 'src/lib/keri/notifications';
import { secureStorage } from 'src/lib/secureStorage';
import { NotJoined, RotationCancelled, DoorRefused, DoorUnreachable, userFacingMessage } from 'src/lib/keri/steward/errors';
import { openDoor, DIRECTORY_CREDENTIALS_PATH, rosterStatePath, type RosterState } from 'src/lib/keri/steward/door';

// Membership credential schema — the coa-shared Mātou fallback. An IDSS
// community names its OWN Membership schema in the descriptor; every issuance
// and member lookup below resolves it via resolveMembershipSchema (#615).
/**
 * App-wide pending-rotation state (idss ADR 0311 d.13, #872). A rotation
 * (promote or demote) holds the org group AID between its rounds; this marker
 * is module-scoped so EVERY useAdminActions() caller in the app shares it —
 * which is what makes the two issue clauses real:
 *
 *   - "a second rotation is refused while one waits" — upgrade/demote refuse to
 *     start while `pendingRotation` is set, so two surfaces (or two modals)
 *     can't both pre-rotate the admin key and fork the group;
 *   - "any steward may cancel a pending rotation" — any surface in the app can
 *     call `cancelRotation()` to abort the shared controller, not only the
 *     modal session that started it (the dashboard draws a cancel notice).
 *
 * Cross-DEVICE visibility (a different steward's wallet) is the steward door's
 * shared roster (#867); without it there is no shared rotation state across
 * wallets, so this coordinates within the one app the rotation runs in.
 */
export interface PendingRotation {
  kind: 'promote' | 'demote';
  targetAid: string;
  targetName?: string;
  startedAt: number;
}
const pendingRotationState = ref<PendingRotation | null>(null);
let pendingRotationController: AbortController | null = null;

/** Abort the in-flight rotation's between-rounds wait. Returns false if none. */
function cancelRotation(): boolean {
  if (!pendingRotationController) return false;
  pendingRotationController.abort();
  return true;
}

/** Why a new rotation is refused while one is already in flight. */
function rotationBusyMessage(p: PendingRotation): string {
  const who = p.targetName || `${p.targetAid.slice(0, 12)}…`;
  const act = p.kind === 'promote' ? 'promotion' : 'demotion';
  return `A ${act} of ${who} is already in progress — cancel it or wait for it to finish before starting another.`;
}

export const MEMBERSHIP_SCHEMA_SAID = 'ECg6npd1vQ5mEnoLrsK7DG72gHJXklSa61Ybh559wZOI';
export const ENDORSEMENT_SCHEMA_SAID = 'EIefouRuIuoi9ZtnW3BOCSVeXQSt8k3uJLvmYHfvNPOE';
export const EVENT_ATTENDANCE_SCHEMA_SAID = 'ELhtmIAF5uZp40VJ08P7LJ_A4JH53ybWdvkSA3L-Sw2J';

/**
 * The Membership schema this community issues under (#615): the descriptor's
 * schemas.membership.said, falling back to the Mātou constant for a coa-shared
 * backend. Issuance and every member lookup use it so a credential is issued
 * under, and found by, the same schema — an IDSS membership is of the
 * community's OWN schema, not the hardcoded Mātou one.
 */
async function resolveMembershipSchema(): Promise<string> {
  try {
    return await getMembershipSchemaSaid();
  } catch {
    return MEMBERSHIP_SCHEMA_SAID;
  }
}

/**
 * Which Membership schema body this community takes: an IDSS community's own
 * closed schema (role operator|member, no joinedAt), carrying the descriptor's
 * community display name as `communityName` — what idss's own issuance uses —
 * or the legacy Mātou body. A descriptor that cannot be read is legacy.
 */
async function resolveMembershipBackend(): Promise<MembershipBackend> {
  try {
    const d = await getCommunityDescriptor();
    if (d.backend_kind === BACKEND_KIND_IDSS) {
      return { kind: 'idss', communityName: d.community?.name || d.community?.slug || '' };
    }
  } catch {
    // fall through to the legacy body
  }
  return { kind: 'legacy' };
}

/**
 * The org group AID's prefix IF this wallet holds the group identifier. Never
 * a personal AID: the old name-pattern fallback made a not-yet-joined steward
 * issue memberships from their own identity (registration e2e, 2026-09-30).
 */
export async function resolveOrgGroupPrefix(
  client: { identifiers(): { list(): Promise<{ aids?: Array<{ prefix: string }> }> } },
  config: { organization?: { aid?: string } } | null,
  storedOrgAid: string | null,
): Promise<string> {
  const aids = (await client.identifiers().list()).aids ?? [];
  for (const want of [config?.organization?.aid, storedOrgAid]) {
    if (want && aids.some((a) => a.prefix === want)) return want;
  }
  throw new NotJoined(`wallet holds no identifier for org ${config?.organization?.aid ?? storedOrgAid ?? '(unknown)'}`);
}

export function useAdminActions() {
  const keriClient = useKERIClient();
  const identityStore = useIdentityStore();
  const profilesStore = useProfilesStore();

  // State
  const isProcessing = ref(false);
  const processingRegistrationId = ref<string | null>(null);
  const processingStep = ref('');
  const error = ref<string | null>(null);
  const lastAction = ref<{ type: string; success: boolean; registrationId: string } | null>(null);

  /**
   * Surface a non-fatal post-issuance problem to the steward. The approval
   * itself succeeded (credential issued), so these must not fail the flow,
   * but silently console.warn-ing them is how broken states go unnoticed.
   */
  function notifyApprovalWarning(message: string) {
    console.warn('[AdminActions]', message);
    Notify.create({
      type: 'warning',
      message,
      timeout: 0,
      actions: [{ label: 'Dismiss', color: 'white' }],
    });
  }

  /**
   * Resolve an applicant's key state, trying every OOBI form we can build
   * (bare OOBI first — it survives agent re-boots — then the recorded
   * senderOOBI). Returns the failure reasons when nothing resolves so the
   * caller can surface WHY instead of a generic error.
   */
  async function resolveApplicant(
    registration: PendingRegistration,
    timeoutMs = 30000,
  ): Promise<{ ok: boolean; detail: string }> {
    const candidates = buildOobiCandidates({
      applicantAid: registration.applicantAid,
      recordedOobi: registration.applicantOOBI,
      cesrUrl: keriClient.getCesrUrl(),
    });
    if (candidates.length === 0) {
      return { ok: false, detail: 'no OOBI available — the applicant may need to re-register' };
    }
    const failures: string[] = [];
    for (const oobi of candidates) {
      const result = await keriClient.resolveOOBIWithReason(oobi, undefined, timeoutMs);
      if (result.ok) {
        console.log(`[AdminActions] Resolved applicant via ${oobi}`);
        return { ok: true, detail: oobi };
      }
      failures.push(`${oobi} (${result.reason || 'unknown'})`);
    }
    return { ok: false, detail: `tried ${candidates.length} OOBI form(s): ${failures.join('; ')}` };
  }

  /**
   * Mark all notifications for a given applicant as read
   * This handles the case where both IPEX and custom EXN notifications exist
   */
  async function markAllApplicantNotificationsRead(applicantAid: string): Promise<void> {
    try {
      // List all unread notifications
      const allNotes = await keriClient.listNotifications({ read: false });

      // Find notifications from this applicant
      for (const note of allNotes) {
        const attrs = note.a || {};
        const route = attrs.r || '';

        // Check sender AID in notification attributes
        // For pending: attrs.i is the sender
        // For verified: need to check attrs.a.i (embedded) or fetch exchange
        const senderAid = attrs.i || '';
        const embeddedSender = attrs.a?.i || '';

        if (senderAid === applicantAid || embeddedSender === applicantAid) {
          try {
            await keriClient.markNotificationRead(note.i);
            console.log(`[AdminActions] Marked notification ${note.i} as read (applicant: ${applicantAid.slice(0, 12)}...)`);
          } catch (markErr) {
            console.warn(`[AdminActions] Failed to mark notification ${note.i} as read:`, markErr);
          }
          continue;
        }

        // For verified notifications, may need to fetch exchange to get sender
        if (attrs.d && route.includes('/matou/registration/')) {
          try {
            const exchange = await keriClient.getExchange(attrs.d);
            if (exchange?.exn?.i === applicantAid) {
              await keriClient.markNotificationRead(note.i);
              console.log(`[AdminActions] Marked verified notification ${note.i} as read (applicant: ${applicantAid.slice(0, 12)}...)`);
            }
          } catch {
            // Ignore errors fetching exchange
          }
        }
      }
    } catch (err) {
      console.warn('[AdminActions] Failed to mark all applicant notifications as read:', err);
    }
  }

  /**
   * The org group AID prefix this wallet issues from. Never a personal AID —
   * throws NotJoined when the wallet does not hold the group identifier.
   */
  async function getOrgAidName(): Promise<string> {
    const client = keriClient.getSignifyClient();
    if (!client) throw new Error('Not connected to KERIA');
    let config = null;
    try {
      const r = await fetchOrgConfig();
      config = r.status === 'configured' ? r.config : r.status === 'server_unreachable' ? r.cached : null;
    } catch { /* fall through to stored */ }
    return resolveOrgGroupPrefix(client, config, await secureStorage.getItem('matou_org_aid'));
  }

  /**
   * Push an issued credential's bytes to the directory through the steward door
   * (ADR 0311 d.7, spec §4.3). Every credential the app issues is pushed at
   * issuance: the directory no longer refills from a steward unlocking a seat
   * (this amends idss ADR 0291) — it refills from the issuing wallet's push and
   * from sign-in presentations.
   *
   * Only on an IDSS backend: a Coa-only backend has no gateway/directory, so
   * this is a no-op there. Best-effort and NON-FATAL in the spirit of
   * `pushKelToAgent` — the credential is already minted and granted to the
   * member, so a failed push surfaces a warning and is retried on the next act,
   * NEVER fails the issuance (partial-issuance honesty, idss DDR 0217 r.5). The
   * accept route is idempotent on SAID, so a re-push is a no-op on the gateway.
   */
  /**
   * Open the steward door for one act, signed with the community group AID's
   * CURRENT member key (spec §4). The single writer the app has to the gateway's
   * directory / catalogue / roster on an IDSS backend — every act (push at
   * issuance, the last-Administrator floor ask, the catalogue writes) opens its
   * own door. Throws `NotJoined` when this wallet holds no group signer key and
   * `DoorUnreachable` when the descriptor names no steward API url; the caller
   * resolves the org AID first so a non-steward is turned away before signing.
   */
  async function openStewardDoor(apiUrl: string) {
    const orgAid = await getOrgAidName();
    return openDoor({
      apiUrl: apiUrl ?? '',
      // The proof names the steward's OWN AID (their member AID in the group):
      // the gateway refuses the group AID itself and reads standing from the
      // member's current key being among the group's signing keys.
      aid: await keriClient.groupMemberAid(orgAid),
      // Signed with that member's current key, reached through the group hab
      // via identifiers().get() (a list() summary has no `group` keeper block).
      sign: (message: string) => keriClient.signGroupMemberChallenge(orgAid, message),
    });
  }

  async function pushIssuedCredential(credentialSaid: string): Promise<void> {
    let descriptor;
    try {
      descriptor = await getCommunityDescriptor();
    } catch {
      return; // no descriptor → cannot be an IDSS backend; nothing to push to
    }
    if (descriptor.backend_kind !== BACKEND_KIND_IDSS) return;

    try {
      const door = await openStewardDoor(descriptor.api_url ?? '');
      const bytes = await keriClient.exportCredential(credentialSaid);
      await door.post(DIRECTORY_CREDENTIALS_PATH, { said: credentialSaid, credential: bytes });
      console.log('[AdminActions] Pushed issued credential to the directory:', credentialSaid);
    } catch (err) {
      // 409 is the directory already holding this SAID — idempotent success, not
      // a failure (ADR 0311 d.7 guard; the app may re-push freely).
      if (err instanceof DoorRefused && err.status === 409) {
        console.log('[AdminActions] Credential already in the directory (idempotent):', credentialSaid);
        return;
      }
      notifyApprovalWarning(
        `Member credential issued, but it could not be published to the directory yet (${userFacingMessage(err)}). It will be retried on the next steward action.`,
      );
    }
  }

  /**
   * Issue ANY catalogue credential `slug` to member `aid` (ADR 0311 d.9/d.10,
   * spec §5.1). Issue is no longer Membership-only: a steward may issue every
   * offerable catalogue entry. This is the existing signify issue path
   * generalised over the catalogue — read the entry, resolve its schema, bake
   * the catalogue's CURRENT displayName/look into the issued ACDC (ADR 0311 d.4:
   * a later rename reaches later issuances only), issue, and push to the
   * directory (§4.3).
   *
   * Two built-ins are special-cased:
   *   - Administrator is issued through the steward-promotion ceremony, NOT as a
   *     plain ACDC (spec §5.2: on IDSS, promoting to founding member issues
   *     Administrator AND runs the multisig promotion — one ceremony). So the
   *     picker's Administrator entry routes to `upgradeMemberToSteward`.
   *   - Membership keeps its closed IDSS attribute body (`buildMembershipAttributes`).
   *
   * A retired entry is refused (the picker should not offer it; this is the
   * belt-and-braces guard). A community credential with no published schema is
   * refused with a clear message rather than issued under a guessed schema — the
   * schema is the idss-settled open contract point (spec §5.1).
   */
  async function issueCatalogueCredential(params: {
    slug: string;
    memberAid: string;
    subject?: { name?: string; email?: string; preferredUsername?: string };
  }): Promise<boolean> {
    const { slug, memberAid, subject } = params;
    // Administrator is a ceremony, not a plain issue (spec §5.2).
    if (slug === ADMINISTRATOR_SLUG) {
      return upgradeMemberToSteward(memberAid, IDSS_STEWARD_APP_ROLE);
    }
    if (isProcessing.value) {
      console.warn('[AdminActions] Already processing an action');
      return false;
    }
    isProcessing.value = true;
    error.value = null;
    try {
      const client = keriClient.getSignifyClient();
      if (!client) throw new Error('Not connected to KERIA');

      const descriptor = await getCommunityDescriptor();
      const catalogue = await getCredentialCatalogue();
      const entry = catalogue.find((e) => e.slug === slug);
      if (!entry) throw new Error(`No catalogue credential "${slug}" to issue.`);
      if (entry.retired) {
        throw new Error(`"${entry.displayName}" is retired and can no longer be issued to new holders.`);
      }

      processingStep.value = `Issuing ${entry.displayName}...`;
      const orgAidPrefix = await getOrgAidName();
      const aids = await client.identifiers().list();
      const orgAid = aids.aids?.find((a: { prefix: string }) => a.prefix === orgAidPrefix);
      const orgName = orgAid?.name;
      if (!orgName) throw new Error('Could not find org AID name');

      // Ensure KERIA can resolve the member (needed to grant them the ACDC).
      const cesrUrl = keriClient.getCesrUrl();
      if (cesrUrl) {
        await keriClient.resolveOOBI(`${cesrUrl}/oobi/${memberAid}`, undefined, 30000);
      }

      const membershipSchema = await resolveMembershipSchema();
      const schema = resolveCatalogueSchema(slug, descriptor.schemas, membershipSchema);
      if (!schema) {
        throw new Error(
          `"${entry.displayName}" has no published schema yet — it cannot be issued until the community publishes one.`,
        );
      }

      const backend = await resolveMembershipBackend();
      const communityName = backend.kind === 'idss' ? backend.communityName : 'MATOU';
      // Membership keeps its closed IDSS body; every other catalogue credential
      // bakes the catalogue's current name/look (spec §5.1).
      const attributes =
        slug === MEMBERSHIP_SLUG
          ? buildMembershipAttributes(
              backend,
              {
                aid: memberAid,
                name: subject?.name,
                email: subject?.email,
                preferredUsername: subject?.preferredUsername,
              },
              'Member',
            )
          : buildCatalogueAttributes(
              entry,
              communityName,
              // A community-logo mark bakes the logo itself, pinned by digest;
              // best-effort — no logo, no image, the issue still goes ahead.
              usesCommunityLogo(entry.look)
                ? await resolveCommunityLogoRef(descriptor.api_url ?? '')
                : null,
            );

      const orgRegistryId = await resolveIssuingRegistry(orgName);
      const credResult = await keriClient.issueCredential(
        orgName,
        orgRegistryId,
        schema,
        memberAid,
        attributes,
        `Issued ${entry.displayName}`,
      );
      console.log('[AdminActions] Catalogue credential issued:', slug, credResult.said);

      // Push the issued credential to the directory through the steward door
      // (ADR 0311 d.7, spec §4.3). Best-effort and non-fatal — a no-op on a
      // Coa-only backend.
      await pushIssuedCredential(credResult.said);

      lastAction.value = { type: 'issue', success: true, registrationId: memberAid };
      return true;
    } catch (err) {
      error.value = userFacingMessage(err);
      console.error('[AdminActions] issueCatalogueCredential failed:', err);
      lastAction.value = { type: 'issue', success: false, registrationId: memberAid };
      return false;
    } finally {
      isProcessing.value = false;
      processingStep.value = '';
    }
  }

  /** The outcome of a single-credential revoke (spec §5.3). */
  type RevokeOutcome =
    | { outcome: 'revoked' }
    /** The gateway's last-Administrator floor refused — nothing was signed. */
    | { outcome: 'floor'; message: string }
    | { outcome: 'error'; message: string };

  /**
   * Revoke ONE credential a member holds (spec §5.3) — not "remove the member";
   * membership stands. The existing TEL-anchored revoke path, but ADR 0311 d.11
   * adds a gate BEFORE signing a revoke of the **Administrator** credential:
   *
   *   - Ask the last-Administrator floor through the door
   *     (`POST /steward/credentials/revoke/check`, idss #2381) with the slug and
   *     holder AID in the body. The gateway serves the credential's state
   *     (`200 {state: "live"|"revoked"}`) or refuses with a `409` problem
   *     (`last_administrator`, …); the app holds no copy of the floor ("one
   *     answer for every wallet").
   *   - On a refusal — or ANY non-"live" answer, including an unreachable door —
   *     the app REFUSES and shows the gateway's reason; nothing is signed. The
   *     floor ask is non-skippable: a non-"live" answer is NEVER "proceed" (the
   *     ticket's load-bearing guard, pinned by a unit test).
   *   - On "live", sign the revoke, then re-push the (now revoked) credential state
   *     to the directory through the door so the directory reflects the drop.
   *
   * The floor check applies to the Administrator slug specifically; revoking any
   * other catalogue credential needs no floor ask. A revoked Administrator drops
   * the holder to member — the backend role resolution reads the live credential
   * standing (spec §3.4), so the app re-reads the roster after a revoke.
   */
  async function revokeCatalogueCredential(params: {
    slug: string;
    said: string;
    memberAid: string;
  }): Promise<RevokeOutcome> {
    const { slug, said, memberAid } = params;
    if (isProcessing.value) {
      console.warn('[AdminActions] Already processing an action');
      return { outcome: 'error', message: 'Another action is already in progress.' };
    }
    isProcessing.value = true;
    error.value = null;
    try {
      const client = keriClient.getSignifyClient();
      if (!client) throw new Error('Not connected to KERIA');
      const orgAidPrefix = await getOrgAidName();

      // --- The last-Administrator floor ask, BEFORE anything is signed ---
      if (slug === ADMINISTRATOR_SLUG) {
        processingStep.value = 'Checking the last-Administrator floor...';
        let answer;
        try {
          const descriptor = await getCommunityDescriptor();
          const door = await openStewardDoor(descriptor.api_url ?? '');
          const resp = await door.post(REVOKE_CHECK_PATH, { said, slug, aid: memberAid });
          answer = readFloorAnswer(resp);
        } catch (err) {
          // An unreachable / refusing door is treated as REFUSE, never proceed
          // (spec §5.3 guard). Nothing has been signed.
          const message = userFacingMessage(err);
          error.value = message;
          return { outcome: 'floor', message };
        }
        if (!answer.allowed) {
          const message =
            answer.message ||
            'The community declined to revoke this Administrator.';
          error.value = message;
          return { outcome: 'floor', message };
        }
      }

      // --- Sign the revoke (floor passed, or not an Administrator) ---
      processingStep.value = 'Revoking credential...';
      await keriClient.revokeCredential(orgAidPrefix, said);
      console.log('[AdminActions] Catalogue credential revoked:', slug, said);

      // Push the revocation state to the directory through the door so it
      // reflects the drop (spec §5.3). Re-pushing the credential bytes is a
      // no-op-safe way to refresh its TEL standing — idempotent on SAID and
      // best-effort, never fails the revoke.
      await pushIssuedCredential(said);

      lastAction.value = { type: 'revoke', success: true, registrationId: memberAid };
      return { outcome: 'revoked' };
    } catch (err) {
      const message = userFacingMessage(err);
      error.value = message;
      console.error('[AdminActions] revokeCatalogueCredential failed:', err);
      lastAction.value = { type: 'revoke', success: false, registrationId: memberAid };
      return { outcome: 'error', message };
    } finally {
      isProcessing.value = false;
      processingStep.value = '';
    }
  }

  /** One catalogue credential a member currently holds (spec §5.3's revoke list). */
  interface HeldCatalogueCredential {
    slug: string;
    said: string;
    displayName: string;
    builtin: boolean;
  }

  /**
   * The catalogue credentials a member currently holds (active, not revoked),
   * resolved by matching each held ACDC's schema to the descriptor's `schemas`
   * block (keyed by slug) and the catalogue entry (spec §5.3, §3.4). IDSS-only —
   * a Coa-only backend keeps no catalogue, so this is empty there. A credential
   * whose schema the descriptor does not name by slug is skipped (the app shows
   * only what it can name). Used by the manage-credentials UI to list what a
   * member holds and offer a single-credential revoke.
   */
  async function listMemberCatalogueCredentials(memberAid: string): Promise<HeldCatalogueCredential[]> {
    const client = keriClient.getSignifyClient();
    if (!client) return [];
    let descriptor;
    let catalogue;
    try {
      descriptor = await getCommunityDescriptor();
      catalogue = await getCredentialCatalogue();
    } catch {
      return [];
    }
    if (descriptor.backend_kind !== BACKEND_KIND_IDSS) return [];

    const schemaToSlug = new Map<string, string>();
    for (const [slug, s] of Object.entries(descriptor.schemas ?? {})) {
      if (s?.said) schemaToSlug.set(s.said, slug);
    }

    const creds = (await client.credentials().list({ limit: 200 })) as Array<{
      sad: { d: string; s: string; a?: { i?: string } };
      status?: { et?: string };
    }>;
    const held: HeldCatalogueCredential[] = [];
    for (const c of creds) {
      if (c.sad.a?.i !== memberAid) continue;
      if (c.status?.et === 'rev' || c.status?.et === 'brv') continue;
      const slug = schemaToSlug.get(c.sad.s);
      if (!slug) continue;
      const entry = catalogue.find((e) => e.slug === slug);
      held.push({
        slug,
        said: c.sad.d,
        displayName: entry?.displayName ?? slug,
        builtin: entry?.builtin ?? false,
      });
    }
    return held;
  }

  // --- Manage the catalogue (create / rename / change-look / retire / delete) ---
  // ADR 0311 d.4/d.6 + DDR 0312 d.3, this repo's #871 (spec §8). The app WRITES
  // the catalogue through the steward door; the control plane owns the record
  // and the descriptor writer republishes the `credentials` block the app reads
  // back (spec §3.1). Each of the five acts is one signed door post. A built-in
  // (`membership` / `administrator`) can be renamed and re-looked but never
  // deleted — it carries an app role (§3.4). These are IDSS-only: a Coa-only
  // backend keeps no gateway catalogue (§11), so each refuses there.

  /** Open the door against the current descriptor, refusing on a non-IDSS backend. */
  async function openCatalogueDoor() {
    const descriptor = await getCommunityDescriptor();
    if (descriptor.backend_kind !== BACKEND_KIND_IDSS) {
      throw new Error('The credential catalogue is managed only on an IDSS community.');
    }
    return openStewardDoor(descriptor.api_url ?? '');
  }

  /**
   * Create a new catalogue credential (§8 act 1). The slug is derived from the
   * name and fixed at this first create (DDR 0217 r.2); the display name and
   * look are baked into LATER issuances only (ADR 0311 d.4). One signed door
   * post; the descriptor republish makes the new entry visible to every wallet.
   * Returns the created slug, or throws the gateway's reason on refusal.
   */
  async function createCatalogueCredential(draft: CatalogueDraft): Promise<string> {
    if (isProcessing.value) throw new Error('Another action is already in progress.');
    isProcessing.value = true;
    error.value = null;
    try {
      processingStep.value = `Creating ${draft.displayName.trim()}...`;
      const payload = buildCreatePayload(draft);
      const door = await openCatalogueDoor();
      // The gateway derives the slug from the name and answers with the created
      // definition; its slug is the truth, the local derivation the fallback.
      const created = await door.post<{ slug?: string } | undefined>(CATALOGUE_CREATE_PATH, payload);
      return created?.slug || deriveSlug(draft.displayName.trim());
    } catch (err) {
      error.value = userFacingMessage(err);
      console.error('[AdminActions] createCatalogueCredential failed:', err);
      throw err;
    } finally {
      isProcessing.value = false;
      processingStep.value = '';
    }
  }

  /**
   * Apply a partial update to an existing catalogue entry — a rename (§8 act 2),
   * a change-look (§8 act 3) or a retire (§8 act 4). idss #2297 serves one route
   * per verb (rename / appearance / retire), so an update that touches several
   * facets fans out into one signed door post PER verb — a fresh door each time,
   * because a challenge is single-use (a second post on one handle is refused as
   * spent). Only the touched facets are posted, so a rename cannot clobber the
   * look and a retire cannot clobber the name. A rename / look-change reaches
   * LATER issuances only (ADR 0311 d.4): this writes the catalogue record, NEVER
   * an issued ACDC. The posts run in the fixed order rename → appearance →
   * describe → retire so a failure leaves a well-defined partial state (retryable).
   */
  async function updateCatalogueCredential(slug: string, update: CatalogueUpdate): Promise<void> {
    if (isProcessing.value) throw new Error('Another action is already in progress.');
    isProcessing.value = true;
    error.value = null;
    try {
      processingStep.value = 'Updating the credential...';
      const rename = buildRenamePayload(update);
      if (rename) {
        const door = await openCatalogueDoor();
        await door.post(catalogueRenamePath(slug), rename);
      }
      if (touchesAppearance(update)) {
        const door = await openCatalogueDoor();
        await door.post(catalogueAppearancePath(slug), buildAppearancePayload(update.look));
      }
      const describe = buildDescribePayload(update);
      if (describe) {
        const door = await openCatalogueDoor();
        try {
          await door.post(catalogueDescribePath(slug), describe);
        } catch (err) {
          // A gateway from before the describe route answers 404/405: say so
          // plainly rather than "the steward door refused the act".
          // (From a desktop or web build the missing route fails its CORS
          // preflight instead, which surfaces as DoorUnreachable — and the door
          // was reachable a moment ago, for the challenge.)
          const tooOld =
            err instanceof DoorUnreachable ||
            (err instanceof DoorRefused && (err.status === 404 || err.status === 405));
          if (tooOld) {
            throw new Error(
              "This community's gateway is too old to save a credential's description or criteria. Any name or look change was saved. Update the gateway, then try again.",
            );
          }
          throw err;
        }
      }
      if (touchesRetire(update)) {
        const door = await openCatalogueDoor();
        await door.post(catalogueRetirePath(slug), {});
      }
    } catch (err) {
      error.value = userFacingMessage(err);
      console.error('[AdminActions] updateCatalogueCredential failed:', err);
      throw err;
    } finally {
      isProcessing.value = false;
      processingStep.value = '';
    }
  }

  /** Rename a catalogue credential — reaches later issuances only (§8 act 2). */
  function renameCatalogueCredential(slug: string, displayName: string): Promise<void> {
    return updateCatalogueCredential(slug, { displayName });
  }

  /** Change a catalogue credential's look — reaches later issuances only (§8 act 3). */
  function changeCatalogueCredentialLook(slug: string, look: CatalogueUpdate['look']): Promise<void> {
    return updateCatalogueCredential(slug, { look });
  }

  /**
   * Retire a catalogue credential (§8 act 4): mark `retired: true`. Existing
   * holders keep theirs (they render muted until the last is revoked), and the
   * entry is no longer offerable for new issuance (§5.1, §7). A built-in may be
   * retired is NOT allowed here — the two built-ins carry the app roles and must
   * stay offerable; only a community credential is retired.
   */
  function retireCatalogueCredential(slug: string): Promise<void> {
    return updateCatalogueCredential(slug, { retired: true });
  }

  /**
   * The live (non-revoked) holders of a catalogue credential `slug`, resolved by
   * matching every issued ACDC's schema to the descriptor's `schemas` block
   * (keyed by slug), across ALL members (unlike {@link listMemberCatalogueCredentials},
   * which scopes to one member). This is what delete-with-revoke lists before it
   * revokes (§8 act 5): each holder's `aid` and the credential `said` to revoke.
   * IDSS-only; empty on a Coa-only backend (no catalogue).
   */
  async function listCatalogueCredentialHolders(
    slug: string,
  ): Promise<Array<{ aid: string; said: string }>> {
    const client = keriClient.getSignifyClient();
    if (!client) return [];
    let descriptor;
    try {
      descriptor = await getCommunityDescriptor();
    } catch {
      return [];
    }
    if (descriptor.backend_kind !== BACKEND_KIND_IDSS) return [];
    const schemaSaid = descriptor.schemas?.[slug]?.said;
    if (!schemaSaid) return [];

    // Page through the whole credential list — delete-with-revoke must see EVERY
    // holder, so a community past one page cannot have an entry removed while a
    // live credential it issued stays unrevoked.
    const PAGE = 200;
    const holders: Array<{ aid: string; said: string }> = [];
    for (let skip = 0; ; skip += PAGE) {
      const page = (await client.credentials().list({ skip, limit: PAGE })) as Array<{
        sad: { d: string; s: string; a?: { i?: string } };
        status?: { et?: string };
      }>;
      for (const c of page) {
        if (c.sad.s !== schemaSaid) continue;
        if (c.status?.et === 'rev' || c.status?.et === 'brv') continue;
        const aid = c.sad.a?.i;
        if (!aid) continue;
        holders.push({ aid, said: c.sad.d });
      }
      if (page.length < PAGE) break;
    }
    return holders;
  }

  /** The outcome of deleting a catalogue credential (§8 act 5). */
  type DeleteOutcome =
    | { outcome: 'deleted' }
    /** Revoke-from-all was blocked: the last-Administrator floor refused a holder. */
    | { outcome: 'floor'; message: string }
    | { outcome: 'error'; message: string };

  /**
   * Delete a catalogue credential (§8 act 5). Deleting a credential with holders
   * is a one-way, member-facing act, so the app offers only the two safe shapes
   * the control panel already does (ADR 0311 d.6):
   *
   *   - `mode: 'retire'` — stop issuing, keep holders. The gentle shape: it is a
   *     retire (§8 act 4), the entry stays for its existing holders.
   *   - `mode: 'revoke'` — revoke EVERY holder's credential, then remove the
   *     entry. A batch of the §5.3 revoke; the Administrator built-in is
   *     floor-gated per holder (but a built-in is never deleted — see the guard).
   *
   * The order is irreversible-last: every revoke is signed and pushed FIRST, and
   * only once they all succeed is the entry removed through the door — so a
   * failed revoke leaves the entry in place (retryable), never an entry deleted
   * out from under live holders. A floor refusal on any holder aborts the whole
   * delete (nothing further is revoked) and surfaces the gateway's reason.
   *
   * A built-in is refused outright: it carries an app role and is never deleted.
   */
  async function deleteCatalogueCredential(params: {
    entry: Pick<CatalogueEntry, 'slug' | 'displayName' | 'builtin'>;
    mode: 'retire' | 'revoke';
    onProgress?: (done: number, total: number) => void;
  }): Promise<DeleteOutcome> {
    const { entry, mode } = params;
    if (!isDeletable(entry)) {
      const message = `"${entry.displayName}" is a built-in credential and cannot be deleted.`;
      error.value = message;
      return { outcome: 'error', message };
    }

    // The gentle shape is just a retire — keep holders, stop issuing.
    if (mode === 'retire') {
      try {
        await retireCatalogueCredential(entry.slug);
        return { outcome: 'deleted' };
      } catch (err) {
        return { outcome: 'error', message: userFacingMessage(err) };
      }
    }

    // revoke-from-all: revoke every holder (irreversible-last), THEN remove the
    // entry. The revoke path owns the floor ask and the directory push (§5.3).
    let holders: Array<{ aid: string; said: string }>;
    try {
      holders = await listCatalogueCredentialHolders(entry.slug);
    } catch (err) {
      return { outcome: 'error', message: userFacingMessage(err) };
    }

    for (let i = 0; i < holders.length; i++) {
      const h = holders[i]!;
      const result = await revokeCatalogueCredential({ slug: entry.slug, said: h.said, memberAid: h.aid });
      if (result.outcome === 'floor') {
        // A floor refusal aborts the delete — the entry stays, no further
        // revoke is signed. (A community credential is never floor-gated, so
        // this is the belt-and-braces guard if a slug were ever gated.)
        return { outcome: 'floor', message: result.message };
      }
      if (result.outcome === 'error') {
        return { outcome: 'error', message: result.message };
      }
      params.onProgress?.(i + 1, holders.length);
    }

    // Every holder revoked — now remove the entry through the door.
    try {
      const door = await openCatalogueDoor();
      await door.post(catalogueDeletePath(entry.slug), {});
      return { outcome: 'deleted' };
    } catch (err) {
      error.value = userFacingMessage(err);
      console.error('[AdminActions] deleteCatalogueCredential (remove entry) failed:', err);
      return { outcome: 'error', message: userFacingMessage(err) };
    }
  }

  /**
   * Write a member's roster state (active | suspended | removed) through the
   * steward door (ADR 0311 d.11, spec §6/§4.2). idss #2297 serves one route per
   * verb — `POST /steward/members/{aid}/suspend`, `/readmit`, `/removal` — so
   * the state maps to its verb route and posts an empty body (the {aid} and the
   * verb carry the act). The gateway's doors are what enforce a suspension — the
   * app has no notion of it beyond this write — so unlike
   * {@link pushIssuedCredential} this is NOT best-effort: the write is the point
   * of a suspend/re-admit/remove, so a failure THROWS and the caller reports a
   * partial run (retryable), never swallows it.
   *
   * IDSS-only: a Coa-only backend has no gateway/roster to enforce a state
   * (spec §11), so this resolves as a no-op there. Idempotent on the gateway, so
   * a retried act that re-writes an already-held state converges.
   */
  async function writeRosterState(memberAid: string, state: RosterState): Promise<void> {
    let descriptor;
    try {
      descriptor = await getCommunityDescriptor();
    } catch {
      return; // no descriptor → cannot be an IDSS backend; no roster to write
    }
    if (descriptor.backend_kind !== BACKEND_KIND_IDSS) return;

    const door = await openStewardDoor(descriptor.api_url ?? '');
    await door.post(rosterStatePath(memberAid, state), {});
    console.log(`[AdminActions] Wrote roster state '${state}' for`, memberAid);
  }

  /**
   * The SAID of the member's LIVE (non-revoked) Membership credential, or
   * `null` when they genuinely hold none. Server-filtered on (issuee, schema)
   * so it survives signify-ts's 25-row unfiltered-list cap, and revocation-aware
   * so an ALREADY-revoked credential is never handed back as a revoke target (a
   * second rev is rejected at the TEL).
   *
   * Crucially this FAILS CLOSED: a transient `credentials().list()` error
   * PROPAGATES (the caller aborts and retries), it is NOT swallowed into a
   * `null`. `findActiveIssuedCredentialSaid` fails OPEN by design — safe for
   * issuance idempotency ("is it already issued?") but wrong here, where a null
   * tells a suspend/remove to SKIP the revoke; a lookup failure must never be
   * read as "nothing to revoke" and silently leave a live Membership behind.
   */
  async function findLiveMembershipSaid(
    client: NonNullable<ReturnType<typeof keriClient.getSignifyClient>>,
    memberAid: string,
  ): Promise<string | null> {
    const membershipSchema = await resolveMembershipSchema();
    const creds = (await client.credentials().list({
      filter: { '-a-i': memberAid, '-s': membershipSchema },
      limit: 100,
    })) as Array<{ sad: { d: string; s: string; a?: Record<string, unknown> }; status?: { et?: string; s?: string } }>;
    const live = creds.find(
      (c) =>
        c.sad.s === membershipSchema &&
        (c.sad.a?.i as string) === memberAid &&
        !isCredentialRevoked(c as unknown as WalletCredential),
    );
    return live?.sad.d ?? null;
  }

  /**
   * Reflect a member's roster state on their local CommunityProfile so the
   * app's own member list renders it (DDR 0312 d.8: a suspended member draws
   * struck-and-dashed) without waiting for a roster refresh. Best-effort and
   * non-fatal — the authoritative state is the one written through the door;
   * this is only the app's local mirror, so a failure is logged, never thrown.
   */
  async function reflectMembershipStatus(memberAid: string, status: RosterState): Promise<void> {
    try {
      const profileId = `CommunityProfile-${memberAid}`;
      const existing = await getProfileById('CommunityProfile', profileId);
      if (!existing) return; // nothing local to mirror onto
      const existingData = (existing.data || {}) as Record<string, unknown>;
      await createOrUpdateProfile(
        'CommunityProfile',
        { ...existingData, userAID: memberAid, membershipStatus: status },
        { id: profileId },
      );
    } catch (err) {
      console.warn('[AdminActions] Could not mirror membership status locally:', err);
    }
  }

  /**
   * Suspend a member (ADR 0311 d.11, spec §6; #869). A pair of acts, the
   * reversible roster write first so a retry converges:
   *   1. write `suspended` to the roster state through the door — the member's
   *      doors close at the gateway;
   *   2. revoke the member's Membership ACDC (TEL-anchored) so their held
   *      credentials go dormant (DDR 0217 r.6).
   * A partial run (state written, revoke failed) surfaces a warning and is
   * retryable — the roster write is idempotent and the revoke converges, so the
   * next attempt finishes the pair; it is never left half-done.
   *
   * IDSS-only: there is no roster to enforce a suspension on a Coa-only backend.
   */
  async function suspendMember(
    memberAid: string,
    onStep?: (step: string) => void,
  ): Promise<boolean> {
    if (isProcessing.value) {
      console.warn('[AdminActions] Already processing an action');
      return false;
    }
    isProcessing.value = true;
    error.value = null;
    let rosterWritten = false;
    try {
      const client = keriClient.getSignifyClient();
      if (!client) throw new Error('Not connected to KERIA');
      const descriptor = await getCommunityDescriptor().catch(() => null);
      if (descriptor?.backend_kind !== BACKEND_KIND_IDSS) {
        throw new Error('Suspend is only available on an IDSS community.');
      }

      // 1. The reversible leg first (spec §6 "irreversible-last").
      onStep?.('Marking suspended...');
      await writeRosterState(memberAid, 'suspended');
      rosterWritten = true;

      // 2. Revoke the Membership credential — held credentials go dormant.
      onStep?.('Revoking membership credential...');
      const orgAidPrefix = await getOrgAidName();
      const said = await findLiveMembershipSaid(client, memberAid);
      if (said) {
        await keriClient.revokeCredential(orgAidPrefix, said);
        console.log('[AdminActions] Membership credential revoked on suspend:', said);
      } else {
        // Already revoked (a repeat suspend) or never issued — nothing to
        // revoke; the roster write above is the whole act. Converges on retry.
        console.warn('[AdminActions] No live membership credential to revoke on suspend');
      }

      await reflectMembershipStatus(memberAid, 'suspended');
      onStep?.('Complete');
      lastAction.value = { type: 'suspend', success: true, registrationId: memberAid };
      return true;
    } catch (err) {
      const msg = userFacingMessage(err);
      console.error('[AdminActions] Suspend member failed:', err);
      error.value = msg;
      if (rosterWritten) {
        notifyApprovalWarning(
          `Member marked suspended on the roster, but revoking their membership did not complete (${msg}). It will be retried on the next steward action.`,
        );
      }
      lastAction.value = { type: 'suspend', success: false, registrationId: memberAid };
      return false;
    } finally {
      isProcessing.value = false;
    }
  }

  /**
   * Re-admit a suspended member (ADR 0311 d.11, spec §6; #869) — the inverse of
   * {@link suspendMember}. Again the reversible roster write first:
   *   1. write `active` to the roster state through the door;
   *   2. issue a fresh Membership credential (role `member`) and push it to the
   *      directory — reuses {@link reissueMembershipCredential}, which revokes
   *      any live Membership and issues a new one, then pushes (spec §4.3).
   * A partial run (state written, re-issue failed) surfaces a warning and is
   * retryable.
   *
   * IDSS-only: re-admit has no meaning without a gateway roster (spec §11).
   */
  async function readmitMember(
    memberAid: string,
    onStep?: (step: string) => void,
  ): Promise<boolean> {
    if (isProcessing.value) {
      console.warn('[AdminActions] Already processing an action');
      return false;
    }
    isProcessing.value = true;
    error.value = null;
    let rosterWritten = false;
    try {
      const descriptor = await getCommunityDescriptor().catch(() => null);
      if (descriptor?.backend_kind !== BACKEND_KIND_IDSS) {
        throw new Error('Re-admit is only available on an IDSS community.');
      }

      // 1. The reversible leg first.
      onStep?.('Marking active...');
      await writeRosterState(memberAid, 'active');
      rosterWritten = true;

      // 2. Issue a fresh Membership (role member) + push to the directory.
      onStep?.('Re-issuing membership credential...');
      const reissued = await reissueMembershipCredential(memberAid, 'member', onStep);
      if (!reissued) throw new Error('membership re-issue did not complete');

      await reflectMembershipStatus(memberAid, 'active');
      onStep?.('Complete');
      lastAction.value = { type: 'readmit', success: true, registrationId: memberAid };
      return true;
    } catch (err) {
      const msg = userFacingMessage(err);
      console.error('[AdminActions] Re-admit member failed:', err);
      error.value = msg;
      if (rosterWritten) {
        notifyApprovalWarning(
          `Member marked active on the roster, but re-issuing their membership did not complete (${msg}). It will be retried on the next steward action.`,
        );
      }
      lastAction.value = { type: 'readmit', success: false, registrationId: memberAid };
      return false;
    } finally {
      isProcessing.value = false;
    }
  }

  /**
   * Approve a registration and issue membership credential
   * @param registration - The registration to approve
   * @returns Success status
   */
  /**
   * `true` when a completed approval is already on record for `applicantAid`
   * with `credentialSaid`: the SharedProfile status is 'approved' (step 6c) AND
   * the CommunityProfile carries that SAID (step 6b) — read exactly the way
   * those steps read-merge before writing. Any missing/placeholder value means
   * a prior run stopped short, so the caller must finish it (#488). Best-effort:
   * a failed read counts as "not recorded" so the repair path runs.
   */
  async function isApprovalRecorded(applicantAid: string, credentialSaid: string): Promise<boolean> {
    try {
      const [shared, community] = await Promise.all([
        getProfileById('SharedProfile', `SharedProfile-${applicantAid}`),
        getProfileById('CommunityProfile', `CommunityProfile-${applicantAid}`),
      ]);
      const sharedData = (shared?.data || {}) as Record<string, unknown>;
      const communityData = (community?.data || {}) as Record<string, unknown>;
      return sharedData.status === 'approved' && communityData.credential === credentialSaid;
    } catch (err) {
      console.warn('[AdminActions] Could not read approval state; assuming unfinished:', err);
      return false;
    }
  }

  async function approveRegistration(registration: PendingRegistration): Promise<boolean> {
    if (isProcessing.value) {
      console.warn('[AdminActions] Already processing an action');
      return false;
    }

    isProcessing.value = true;
    processingRegistrationId.value = registration.notificationId;
    processingStep.value = 'Preparing...';
    error.value = null;

    try {
      const client = keriClient.getSignifyClient();
      if (!client) {
        throw new Error('Not connected to KERIA');
      }

      // Resolve the community's Membership schema once (#615) — used for both
      // the idempotency lookup and the issuance below so they always agree.
      const membershipSchema = await resolveMembershipSchema();

      // 0. Cross-device idempotency (#480, #488, #466). isProcessing is
      //    per-JS-instance, so two linked steward devices sharing one KERIA
      //    agent can both reach Approve for the same applicant (near-
      //    simultaneous clicks, or a stale pending list on the second device).
      //    On a shared agent both devices see the same wallet, so an ACTIVE
      //    membership credential already issued to this applicant means another
      //    device — or an earlier run that died between issue and grant — has
      //    already minted the ACDC. We must NOT re-issue a duplicate ACDC / TEL
      //    event, but we must NOT bail either: re-grant that exact SAID and run
      //    the profile flip below, otherwise a partial run leaves the applicant
      //    with an issued-but-never-granted credential and a registration that
      //    only looks approved (#488). The IPEX admit is idempotent on the
      //    receiver (#477), so re-granting a credential the applicant already
      //    holds is harmless. Revoked credentials are ignored, so a removed-
      //    then-reapplied member still gets a fresh issuance below.
      //    Best-effort — a client-side wallet lookup, not a server-side
      //    compare-and-set, so a truly simultaneous double-issue can still race
      //    (spec §3.5).
      const existingCredentialSaid = await findActiveIssuedCredentialSaid(
        client,
        membershipSchema,
        registration.applicantAid,
      );
      if (existingCredentialSaid) {
        // Distinguish "another device FINISHED this approval" (stale pending
        // list) from "a prior run died between issue and grant" (#488). The
        // profiles are the record: step 6b writes the SAID onto the
        // CommunityProfile and 6c flips the SharedProfile to approved, so when
        // both already say so there is nothing left to repair — re-running the
        // flow would only rewrite the member's profiles and mint a second
        // invite. Keep the #483 no-op for that case; otherwise fall through
        // and re-grant + finish the flip below.
        if (await isApprovalRecorded(registration.applicantAid, existingCredentialSaid)) {
          console.log(
            `[AdminActions] Membership credential ${existingCredentialSaid.slice(0, 12)}... already issued to ${registration.applicantAid.slice(0, 12)}... and profiles approved — treating as approved on another device`,
          );
          // Re-push to the directory even on the already-approved no-op: if the
          // device that issued failed its push, this is the "retried on the next
          // steward action" path (ADR 0311 d.7). Idempotent on SAID, so a
          // credential the directory already holds is a no-op on the gateway.
          await pushIssuedCredential(existingCredentialSaid);
          await markAllApplicantNotificationsRead(registration.applicantAid);
          Notify.create({
            type: 'info',
            message: 'This applicant was already approved on another device.',
          });
          lastAction.value = {
            type: 'approve',
            success: true,
            registrationId: registration.notificationId,
          };
          return true;
        }
        console.log(
          `[AdminActions] Membership credential ${existingCredentialSaid.slice(0, 12)}... already issued to ${registration.applicantAid.slice(0, 12)}... but approval unfinished — re-granting instead of re-issuing`,
        );
      }

      // 1. Get org config for registry ID
      processingStep.value = 'Loading organisation configuration...';
      const configResult = await fetchOrgConfig();
      if (configResult.status === 'not_configured') {
        throw new Error('Organization not configured');
      }

      const config = configResult.status === 'configured'
        ? configResult.config
        : configResult.cached;

      if (!config?.registry?.id) {
        throw new Error('No registry configured for credential issuance');
      }

      // 2. Resolve applicant OOBI (required for IPEX grant delivery).
      // Tries bare OOBI first, then the recorded senderOOBI — the recorded
      // agent-form OOBI goes stale when the applicant's agent is re-created.
      processingStep.value = 'Resolving applicant identity...';
      const resolved = await resolveApplicant(registration);
      if (!resolved.ok) {
        throw new Error(`Could not resolve the applicant's identity — unable to deliver credential (${resolved.detail}).`);
      }

      // 3. Get the issuing AID name
      const issuerAidName = await getOrgAidName();
      console.log(`[AdminActions] Issuing credential from AID: ${issuerAidName}`);

      // 4. Initialize member profiles FIRST — ensures profiles are in the sync
      processingStep.value = 'Creating member profiles...';
      //    node before the member receives the invite and joins the space.
      //    This eliminates the race condition where the member joins before
      //    their profiles are synced.
      let credentialSaid = 'pending'; // Updated after credential issuance
      // Carry the applicant's registration answers as an opaque map keyed by
      // SharedProfile schema field names. This is what lets an org-added custom
      // registration question flow through untouched — the backend validates the
      // whole map against the org schema rather than copying a fixed field list.
      // Only include keys the applicant actually supplied so schema defaults and
      // required-field checks behave predictably.
      const p = registration.profile;
      const profileData: Record<string, unknown> = {};
      const carry = (key: string, value: unknown) => {
        if (value !== undefined && value !== null && value !== '') profileData[key] = value;
      };
      carry('displayName', p?.name);
      carry('publicEmail', p?.email);
      carry('bio', p?.bio);
      carry('participationInterests', p?.interests);
      carry('customInterests', p?.customInterests);
      carry('location', p?.location);
      carry('indigenousCommunity', p?.indigenousCommunity);
      carry('joinReason', p?.joinReason);
      carry('facebookUrl', p?.facebookUrl);
      carry('linkedinUrl', p?.linkedinUrl);
      carry('twitterUrl', p?.twitterUrl);
      carry('instagramUrl', p?.instagramUrl);
      carry('githubUrl', p?.githubUrl);
      carry('gitlabUrl', p?.gitlabUrl);
      // NOTE: custom kit questions (registration.profile.customAnswers) are
      // carried by label; mapping them onto their schema field slugs so they
      // ride this same opaque map is a follow-up slice (#300/#301). The map
      // mechanism here already carries any such key through untouched.
      const initResult = await initMemberProfiles({
        memberAid: registration.applicantAid,
        credentialSaid: credentialSaid,
        role: 'Member',
        // Keep the member in the pending list until issuance succeeds (6c
        // flips this to 'approved') so a failed approval can be retried.
        status: 'pending',
        // Avatar is resolved server-side from the base64 payload, so it stays a
        // typed field rather than travelling in profileData.
        avatar: registration.profile?.avatarFileRef,
        avatarData: registration.profile?.avatarData,
        avatarMimeType: registration.profile?.avatarMimeType,
        profileData,
      });
      if (!initResult.success) {
        throw new Error(`Failed to initialize member profiles: ${initResult.error || 'unknown error'}`);
      }
      console.log('[AdminActions] Member profiles created for:', registration.applicantAid);

      // 5. Generate space invite so we can embed the invite data in the
      processingStep.value = 'Generating community space invite...';
      //    IPEX grant's message field (reliable delivery).
      // The invite is the member's only path into the community space, so a
      // failure here aborts the approval BEFORE the credential is issued —
      // otherwise the member ends up credentialed but stranded at the invite
      // step of the pending screen. Nothing irreversible has happened yet;
      // the steward can simply retry.
      let grantMessage = '';
      let inviteResponse: Response;
      try {
        inviteResponse = await fetch(`${BACKEND_URL}/api/v1/spaces/community/invite`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recipientAid: registration.applicantAid,
            credentialSaid: credentialSaid,
            schema: 'EMatouMembershipSchemaV1',
          }),
          signal: AbortSignal.timeout(30000),
        });
      } catch (inviteErr) {
        const msg = inviteErr instanceof Error ? inviteErr.message : String(inviteErr);
        throw new Error(`Community space invite failed (${msg}). Approval aborted before credential issuance — please retry.`);
      }
      if (!inviteResponse.ok) {
        const body = await inviteResponse.text();
        throw new Error(`Community space invite failed (${inviteResponse.status}: ${body}). Approval aborted before credential issuance — please retry.`);
      }
      const inviteResult = await inviteResponse.json() as {
        success: boolean;
        communitySpaceId?: string;
        inviteKey?: string;
        readOnlyInviteKey?: string;
        readOnlySpaceId?: string;
      };
      console.log('[AdminActions] Invite generated:', inviteResult);
      if (!inviteResult.inviteKey) {
        throw new Error('Community space invite response contained no invite key. Approval aborted before credential issuance — please retry.');
      }
      // Embed invite data in the IPEX grant message for reliable delivery
      grantMessage = JSON.stringify({
        type: 'space_invite',
        spaceId: inviteResult.communitySpaceId,
        inviteKey: inviteResult.inviteKey,
        readOnlyInviteKey: inviteResult.readOnlyInviteKey,
        readOnlySpaceId: inviteResult.readOnlySpaceId,
      });

      // 6. Issue membership credential — OR, when a prior (possibly partial)
      //    run on another device already minted one for this applicant,
      //    re-grant that existing SAID instead of issuing a duplicate (#488).
      if (existingCredentialSaid) {
        processingStep.value = 'Re-sending membership credential...';
        console.log('[AdminActions] Re-granting existing membership credential to:', registration.applicantAid);
        await keriClient.grantCredential(
          issuerAidName,
          existingCredentialSaid,
          registration.applicantAid,
          grantMessage,
        );
        credentialSaid = existingCredentialSaid;
        console.log('[AdminActions] Credential re-granted:', credentialSaid);
        Notify.create({
          type: 'info',
          message: 'This applicant was already issued a membership credential on another device — re-sent.',
        });
      } else {
        processingStep.value = 'Issuing membership credential...';
        // The body follows the community's Membership schema: the Mātou one
        // (communityName 'MATOU', role 'Member', joinedAt) on a legacy backend,
        // the IDSS one (communityName, preferred_username, name, role 'member',
        // optional email) on an IDSS community.
        const credentialData = buildMembershipAttributes(
          await resolveMembershipBackend(),
          {
            aid: registration.applicantAid,
            name: registration.profile?.name,
            email: registration.profile?.email,
          },
          'Member',
        );

        console.log('[AdminActions] Issuing membership credential to:', registration.applicantAid);
        // Every steward issues into the ONE org registry: `community.registry`
        // in the IDSS descriptor, else the org config's `registry.id` (legacy).
        // No steward creates its own registry. A promoted steward's agent
        // adopts the org registry (ensureOrgRegistryAdopted, gated by steward
        // readiness), and because KERIA does not sync TEL events between
        // group members, each act is replayed into the other stewards' agents
        // over /multisig/iss|rev (spec 2026-09-30 §3.2–§3.4).
        const orgRegistryId = await resolveIssuingRegistry(issuerAidName);
        const credResult = await keriClient.issueCredential(
          issuerAidName,
          orgRegistryId,
          membershipSchema,
          registration.applicantAid,
          credentialData,
          grantMessage
        );

        console.log('[AdminActions] Credential issued:', credResult.said);
        credentialSaid = credResult.said;
      }

      // Push the issuer's KEL (org group AID, incl. the ixn anchoring this
      // credential's registry event) into the applicant's agent. Without it
      // a credential issued by an upgraded steward sits in the applicant's
      // Verifier/Tevery escrow ("Missing anchor") until group key state
      // happens to arrive — observed at ~5.5 minutes, far past every poll
      // window. Best-effort: the applicant also re-queries key state while
      // polling.
      await keriClient.pushKelToAgent(issuerAidName, registration.applicantAid);

      // 6a-bis. Push the issued Membership credential to the directory through
      //     the steward door (ADR 0311 d.7, spec §4.3). On an IDSS backend this
      //     is what makes the approved member appear in the control-panel roster
      //     without any seat; on a Coa-only backend it is a no-op. Best-effort:
      //     a failed push warns and is retried later, never fails the approval.
      await pushIssuedCredential(credentialSaid);

      // 6b. Update CommunityProfile with real credential SAID.
      //     The CommunityProfile was created in step 4 by initMemberProfiles with
      //     credentialSaid='pending'. It carries only the admin-managed membership
      //     fields (#299 moved the display/social fields to the SharedProfile, where
      //     they belong). createOrUpdateProfile is full-replace, so we still read
      //     existing data and merge to preserve any admin-added membership fields.
      //     Note: personal endorsement registries are created lazily by each member
      //     via useEndorsements when they first try to endorse someone.
      try {
        const profileId = `CommunityProfile-${registration.applicantAid}`;
        const existing = await getProfileById('CommunityProfile', profileId);
        const existingData = (existing?.data || {}) as Record<string, unknown>;
        const now = new Date().toISOString();
        const merged = {
          ...existingData,
          userAID: registration.applicantAid,
          credential: credentialSaid,
          role: 'Member',
          credentials: [credentialSaid],
          memberSince: (existingData.memberSince as string) || now,
          lastActiveAt: now,
        };
        const result = await createOrUpdateProfile('CommunityProfile', merged, { id: profileId });
        if (result.success) {
          console.log('[AdminActions] Updated CommunityProfile with credential SAID:', credentialSaid);
        } else {
          notifyApprovalWarning(`Member approved, but their profile still shows a placeholder credential (${result.error ?? 'unknown error'}).`);
        }
      } catch (updateErr) {
        notifyApprovalWarning(`Member approved, but their profile still shows a placeholder credential (${updateErr instanceof Error ? updateErr.message : String(updateErr)}).`);
      }

      // 6c. Flip SharedProfile status pending -> approved. The profile was
      //     written with status='pending' in step 4; only now that the
      //     credential exists does the member leave the pending list.
      //     createOrUpdateProfile is full-replace, so read-merge first.
      try {
        const sharedId = `SharedProfile-${registration.applicantAid}`;
        const existingShared = await getProfileById('SharedProfile', sharedId);
        const existingSharedData = (existingShared?.data || {}) as Record<string, unknown>;
        const sharedResult = await createOrUpdateProfile('SharedProfile', {
          ...existingSharedData,
          aid: registration.applicantAid,
          status: 'approved',
          updatedAt: new Date().toISOString(),
        }, { id: sharedId });
        if (sharedResult.success) {
          console.log('[AdminActions] SharedProfile status flipped to approved');
        } else {
          notifyApprovalWarning(`Member approved, but they may still appear in the pending list (${sharedResult.error ?? 'unknown error'}).`);
        }
      } catch (statusErr) {
        notifyApprovalWarning(`Member approved, but they may still appear in the pending list (${statusErr instanceof Error ? statusErr.message : String(statusErr)}).`);
      }

      // 7. Email approval notification (non-blocking)
      processingStep.value = 'Sending approval notification...';
      if (registration.profile?.email) {
        try {
          await sendRegistrationApprovedNotification({
            applicantEmail: registration.profile.email,
            applicantName: registration.profile.name || 'Member',
          });
        } catch (notifyErr) {
          console.warn('[AdminActions] Approval notification deferred:', notifyErr);
        }
      }

      // 8. Mark ALL notifications for this applicant as read
      processingStep.value = 'Finalising...';
      // (handles both IPEX and custom EXN notifications)
      await markAllApplicantNotificationsRead(registration.applicantAid);

      // 9. Refresh the community-profiles stores so the just-approved member —
      //    and their role — appears in the UI immediately, without a manual
      //    page reload and without relying solely on the SSE profile:updated
      //    broadcast converging (issue #383). The role badge reads from
      //    CommunityProfile (read-only space), the member list from
      //    SharedProfile, so both stores are reloaded. Belt-and-suspenders,
      //    mirroring the decline/remove-member handlers. Non-fatal: the
      //    credential is already issued, so a refresh failure must not fail the
      //    approval — the SSE broadcast remains as a fallback.
      try {
        await Promise.all([
          profilesStore.loadCommunityProfiles(),
          profilesStore.loadCommunityReadOnlyProfiles(),
        ]);
      } catch (refreshErr) {
        console.warn('[AdminActions] Post-approval profile refresh failed:', refreshErr);
      }

      lastAction.value = {
        type: 'approve',
        success: true,
        registrationId: registration.notificationId,
      };

      return true;
    } catch (err) {
      // A StewardRefusal (NotJoined / GroupBehind / ...) shows its plain words.
      const errorMsg = userFacingMessage(err);
      console.error('[AdminActions] Approve failed:', err);
      error.value = errorMsg;

      lastAction.value = {
        type: 'approve',
        success: false,
        registrationId: registration.notificationId,
      };

      return false;
    } finally {
      isProcessing.value = false;
      processingRegistrationId.value = null;
      processingStep.value = '';
    }
  }

  /**
   * Revoke a member's current membership credential and re-issue it with a new
   * role, then update the member's CommunityProfile (role + credential SAID).
   *
   * This is the credential-backed half of a role change (issue #20, item 3):
   * a role change is only legitimate when the membership credential is
   * re-issued, so the profile role and the credential role can never drift.
   * TEL-anchored revocation of the old credential gives the change audit +
   * revocation for free. Shared by BOTH the steward-upgrade path (which also
   * does multisig rotation) and plain non-steward role changes.
   *
   * Reports progress via onStep using the same 'Revoking old credential...' /
   * 'Issuing new credential...' messages the ChangeRoleModal stepper expects.
   *
   * @param memberAid - The member's personal AID prefix
   * @param newRole   - The role to encode in the new credential
   */
  async function reissueMembershipCredential(
    memberAid: string,
    newRole: string,
    onStep?: (step: string) => void,
  ): Promise<boolean> {
    const client = keriClient.getSignifyClient();
    if (!client) {
      console.error('[AdminActions] No SignifyClient for credential re-issue');
      return false;
    }

    // Resolve the org AID (credential issuer) and its local alias.
    const orgAidPrefix = await getOrgAidName();
    const aids = await client.identifiers().list();
    const orgAid = aids.aids?.find((a: { prefix: string }) => a.prefix === orgAidPrefix);
    const orgName = orgAid?.name;
    if (!orgName) throw new Error('Could not find org AID name');

    // Ensure KERIA can resolve the member (needed to grant them the new ACDC).
    const cesrUrl = keriClient.getCesrUrl();
    if (cesrUrl) {
      await keriClient.resolveOOBI(`${cesrUrl}/oobi/${memberAid}`, undefined, 30000);
    }

    // --- Revoke the old membership credential (TEL-anchored) ---
    processingStep.value = 'Revoking old credential...';
    onStep?.('Revoking old credential...');
    const configResult = await fetchOrgConfig();
    if (configResult.status !== 'configured') throw new Error('Org config not available');
    if (!configResult.config.registry?.id) throw new Error('Registry not found in org config');
    const membershipSchema = await resolveMembershipSchema();
    // Server-filtered on (issuee, schema) so the lookup survives an org agent
    // holding more than signify-ts's 25-row unfiltered cap, and revocation-aware
    // so an ALREADY-revoked credential (e.g. the member was suspended and this
    // is the re-admit re-issue) is never re-revoked — a second `rev` is rejected
    // at the TEL and would strand the act.
    const creds = (await client.credentials().list({
      filter: { '-a-i': memberAid, '-s': membershipSchema },
      limit: 100,
    })) as Array<{ sad: { d: string; s: string; a?: Record<string, unknown> }; status?: { et?: string; s?: string } }>;
    const isMatch = (c: { sad: { s: string; a?: Record<string, unknown> } }) =>
      c.sad.s === membershipSchema && (c.sad.a?.i as string) === memberAid;
    const liveCred = creds.find((c) => isMatch(c) && !isCredentialRevoked(c as unknown as WalletCredential));
    // Carry prior attributes from a live credential if there is one, else from
    // the (revoked) prior credential — the member's name/email must survive.
    const oldCred = liveCred ?? creds.find(isMatch);
    if (liveCred) {
      await keriClient.revokeCredential(orgAid!.prefix, liveCred.sad.d);
      console.log('[AdminActions] Old credential revoked:', liveCred.sad.d);
    } else if (oldCred) {
      console.log('[AdminActions] Existing membership already revoked — issuing fresh without re-revoke');
    } else {
      console.warn('[AdminActions] No existing membership credential found to revoke');
    }

    // --- Issue a new membership credential carrying the new role ---
    processingStep.value = 'Issuing new credential...';
    onStep?.('Issuing new credential...');
    // Same rule as the approve path: on an IDSS backend the re-issued
    // membership comes from the one community registry (ADR 0235 decision 4);
    // on a legacy backend it uses the steward's own group-AID registry.
    const orgRegistryId = await resolveIssuingRegistry(orgName);
    // On IDSS the re-issued ACDC keeps the member's handle / name / e-mail from
    // their prior credential (falling back to their SharedProfile) and maps the
    // app role onto operator|member; the CommunityProfile below keeps the app's
    // own role string. On a legacy backend the body is the Mātou one.
    const backend = await resolveMembershipBackend();
    const prior = oldCred?.sad.a ?? {};
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
    let priorName = str(prior.name);
    let priorEmail = str(prior.email);
    if (backend.kind === 'idss' && !priorName) {
      const shared = await getProfileById('SharedProfile', `SharedProfile-${memberAid}`);
      const sharedData = (shared?.data || {}) as Record<string, unknown>;
      priorName = str(sharedData.displayName);
      priorEmail = priorEmail ?? str(sharedData.publicEmail);
    }
    const credResult = await keriClient.issueCredential(
      orgName,
      orgRegistryId,
      membershipSchema,
      memberAid,
      buildMembershipAttributes(
        backend,
        {
          aid: memberAid,
          name: priorName,
          preferredUsername: str(prior.preferred_username),
          email: priorEmail,
        },
        newRole,
      ),
      `Role updated to ${newRole}`,
    );
    console.log('[AdminActions] New credential issued:', credResult.said);

    // Push the re-issued credential to the directory through the steward door
    // (ADR 0311 d.7, spec §4.3) so the directory reflects the member's new
    // standing. IDSS-only and best-effort — a no-op on a Coa-only backend.
    await pushIssuedCredential(credResult.said);

    // Update CommunityProfile with the new credential SAID + role. Read the
    // existing profile first (createOrUpdateProfile is full-replace) so display
    // fields and the original memberSince survive.
    const profileId = `CommunityProfile-${memberAid}`;
    const existing = await getProfileById('CommunityProfile', profileId);
    const existingData = (existing?.data || {}) as Record<string, unknown>;
    const now = new Date().toISOString();
    const priorCredentials = Array.isArray(existingData.credentials)
      ? (existingData.credentials as string[])
      : [];
    const merged = {
      ...existingData,
      userAID: memberAid,
      credential: credResult.said,
      role: newRole,
      credentials: [...priorCredentials, credResult.said].filter(
        (v, i, arr) => arr.indexOf(v) === i,
      ),
      memberSince: (existingData.memberSince as string) || now,
      lastActiveAt: now,
    };
    await createOrUpdateProfile('CommunityProfile', merged, { id: profileId });
    return true;
  }

  /**
   * Upgrade a member to steward: multisig rotation + credential revoke/re-issue.
   * Reports progress via onStep callback.
   */
  async function upgradeMemberToSteward(
    stewardAid: string,
    newRole: string,
    onStep?: (step: string) => void,
    opts: { signal?: AbortSignal } = {},
  ): Promise<boolean> {
    const client = keriClient.getSignifyClient();
    if (!client) {
      console.error('[AdminActions] No SignifyClient for steward upgrade');
      return false;
    }

    // "A second rotation is refused while one waits" (#872): refuse to start a
    // promotion while any rotation holds the group between rounds.
    if (pendingRotationState.value) {
      error.value = rotationBusyMessage(pendingRotationState.value);
      return false;
    }

    // The shared controller every surface can cancel (#872). An opts.signal
    // from the originating modal is linked in so its own Cancel button still
    // works alongside the app-wide cancelRotation().
    const controller = new AbortController();
    pendingRotationController = controller;
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    pendingRotationState.value = { kind: 'promote', targetAid: stewardAid, startedAt: Date.now() };

    isProcessing.value = true;
    processingStep.value = 'Preparing...';
    error.value = null;

    try {
      // --- Step 1: Resolve steward identity ---
      processingStep.value = 'Resolving steward identity...';
      onStep?.('Resolving steward identity...');
      console.log(`[AdminActions] Adding steward ${stewardAid.slice(0, 12)}... to org multisig`);

      const orgAidPrefix = await getOrgAidName();
      // Start from the group's witnessed KEL and every peer steward's act
      // applied: the promotion rotates this wallet's key, after which an
      // unapplied act signed under the old key state can't be replayed.
      // syncGroupFromWitnesses refuses (throws) rather than fail open;
      // drain() never rejects, so its leftovers are read from `pending`.
      await keriClient.syncGroupFromWitnesses(orgAidPrefix);
      const { useOrgActInbox } = await import('src/composables/useOrgActInbox');
      const inbox = useOrgActInbox();
      await inbox.drain();
      if (inbox.pending.value > 0) {
        throw new Error(`Changes from other stewards not applied yet — try again (${inbox.lastError.value ?? `${inbox.pending.value} pending`})`);
      }
      const aids = await client.identifiers().list();
      const orgAid = aids.aids?.find((a: { prefix: string }) => a.prefix === orgAidPrefix);
      const orgName = orgAid?.name;
      if (!orgName) throw new Error('Could not find org AID name');

      const personalAid = aids.aids?.find((a: { prefix: string; name: string }) =>
        a.prefix !== orgAidPrefix && !a.name?.includes('org')
      );
      if (!personalAid) throw new Error('Could not find admin personal AID');

      const cesrUrl = keriClient.getCesrUrl();
      const stewardOOBI = `${cesrUrl}/oobi/${stewardAid}`;
      await keriClient.resolveOOBI(stewardOOBI, undefined, 30000);

      // Capture the steward's current sn BEFORE round 1. The steward rotates
      // their personal AID exactly once (in response to round 1), so the
      // expected sn afterwards is current + 1. We must NOT hardcode '1': a
      // steward who already rotated during onboarding starts at sn >= 1, so a
      // fixed '1' makes waitForMemberRotation return immediately (the rotation
      // hasn't actually happened yet) and round 2 then commits the stale
      // pre-rotation key — the cause of the flaky "Invalid signing index = -1".
      const snOp = await client.keyStates().query(stewardAid, undefined, undefined);
      const snRes = await client.operations().wait(snOp, { signal: AbortSignal.timeout(30000) });
      const stewardState = snRes.response as { s?: string; k?: string[] };
      const stewardSn0 = parseInt((stewardState?.s ?? '0'), 16);

      // Idempotency / resume: if the steward's CURRENT signing key is already
      // one of the group's current signing keys, both multisig rounds have
      // completed (round 2 is what puts the member into `k`). Re-running them
      // would rotate admin + group twice more and re-open the round-1/round-2
      // coordination race for nothing. This is the resume path after an
      // interrupted upgrade — e.g. 2026-09-07, when the rounds finished but the
      // credential re-issue never ran because KERIA hung mid-flow.
      // identifiers().list() returns name/prefix only (KERIA info(full=False));
      // key state is ONLY on identifiers().get(). Reading `.state` off the list
      // entry silently yields [] and the pre-checks below all fall through to
      // the full rounds (2026-09-08 01:43: that burned two more admin keys).
      const orgFull = await client.identifiers().get(orgName);
      const adminFull = await client.identifiers().get(personalAid.name);
      const groupState = (orgFull?.state ?? {}) as { k?: string[]; n?: string[]; s?: string };
      const groupKeys = groupState.k ?? [];
      const groupNextDigs = groupState.n ?? [];
      const stewardKeys = stewardState?.k ?? [];
      const alreadySigner = stewardKeys.length > 0 && stewardKeys.some(k => groupKeys.includes(k));
      // Admin's own key must ALSO still be the one the group commits. If an
      // earlier run rotated admin's personal AID (round 1 / round 2 step (a))
      // and then died before the matching group rotation, the group still
      // lists admin's PREVIOUS key: every group-signed op (credential revoke /
      // issue below) would fail with "Invalid signing index = -1".
      const adminState = (adminFull?.state ?? {}) as { k?: string[]; s?: string };
      const adminKeys = adminState.k ?? [];
      const adminInGroup = adminKeys.some(k => groupKeys.includes(k));
      if (groupKeys.length === 0 || adminKeys.length === 0) {
        throw new Error(`Could not read key state for ${orgName} / ${personalAid.name} — refusing to guess the multisig state`);
      }
      if (alreadySigner && adminInGroup) {
        console.log(`[AdminActions] steward ${stewardAid.slice(0, 12)}... is already a signer of ${orgName} (group sn=${groupState.s}); skipping multisig rounds`);
        onStep?.('Inviting steward (round 1)...');
        onStep?.('Waiting for steward to accept...');
        onStep?.('Promoting steward to signer (round 2)...');
      } else if (alreadySigner && !adminInGroup) {
        // Re-align: the group pre-committed admin's CURRENT key as a next key
        // (its `n` holds the digest of the key admin has since rotated to), so
        // one group rotation committing [admin-current, steward-current] is
        // valid and restores admin as a signer. This is round 2 WITHOUT its
        // pre-rotation step — rotating admin again would move past the
        // committed next key and KERIA would reject the group rotation.
        const signify = await import('signify-ts');
        const adminNextMatch = adminKeys.some((k) => {
          const dig = new signify.Diger({ code: signify.MtrDex.Blake3_256 }, new signify.Verfer({ qb64: k }).qb64b);
          return groupNextDigs.includes(dig.qb64);
        });
        if (!adminNextMatch) {
          throw new Error(
            `Org group ${orgName} commits neither admin's current key nor its digest as a next key ` +
            `(admin sn=${adminState.s}, group sn=${groupState.s}). ` +
            'The group cannot be re-aligned automatically — manual KERI recovery needed.',
          );
        }
        console.log(`[AdminActions] steward already a signer but admin rotated past the group's committed key; re-aligning ${orgName} with one group rotation (no pre-rotation)`);
        onStep?.('Inviting steward (round 1)...');
        onStep?.('Waiting for steward to accept...');
        processingStep.value = 'Promoting steward to signer (round 2)...';
        onStep?.('Promoting steward to signer (round 2)...');
        await keriClient.addMemberRound2(orgName, stewardAid, personalAid.name, stewardSn0.toString(16), { preRotate: false });
        console.log('[AdminActions] Org group re-aligned with admin key state');
      } else {
        const expectedStewardSn = (stewardSn0 + 1).toString(16);
        console.log(`[AdminActions] steward at sn=${stewardSn0}; expecting sn=${expectedStewardSn} after round-1 rotation`);

        // --- Step 2a: Round 1 — admin pre-rotates, group rotation adds member to rstates ---
        processingStep.value = 'Inviting steward (round 1)...';
        onStep?.('Inviting steward (round 1)...');
        await keriClient.addMemberRound1(orgName, stewardAid, personalAid.name);

        // --- Step 2b: Wait for the steward's frontend to accept and rotate ---
        processingStep.value = 'Waiting for steward to accept...';
        onStep?.('Waiting for steward to accept...');
        // The between-rounds wait is the cancel window (#872): aborting here
        // throws RotationCancelled, so round 2 never commits and the group is
        // left at its pre-round-2 key state. The signal is the app-wide shared
        // controller, so any steward surface — not only the originating modal —
        // can cancel via cancelRotation().
        await keriClient.waitForMemberRotation(stewardAid, expectedStewardSn, { timeoutMs: 5 * 60_000, signal: controller.signal });

        // --- Step 2c: Round 2 — admin pre-rotates again, member becomes signer ---
        processingStep.value = 'Promoting steward to signer (round 2)...';
        onStep?.('Promoting steward to signer (round 2)...');
        await keriClient.addMemberRound2(orgName, stewardAid, personalAid.name, expectedStewardSn);
        console.log('[AdminActions] Steward added to org multisig');
      }

      // --- Steps 3-4: Revoke the old credential + issue a new one with the
      // updated role, and update the profile. Shared with the non-steward
      // role-change path so profile role and credential role can never drift.
      const reissued = await reissueMembershipCredential(stewardAid, newRole, onStep);
      if (!reissued) throw new Error('Credential re-issue failed during steward upgrade');

      // Elevate the new steward's any-sync permission to Admin on both community
      // and community-readonly spaces. Writer alone is not enough: writing the
      // CommunityProfile needs Writer on readonly, but creating new community/
      // readonly invites for incoming members needs Admin (CanManageAccounts).
      // Without this, the steward's init-member call returns 500 and the
      // subsequent community/invite call returns "insufficient permissions".
      const grantResult = await grantStewardAdmin(stewardAid);
      if (!grantResult.success) {
        console.warn('[AdminActions] grantStewardAdmin failed:', grantResult.error);
      } else {
        console.log('[AdminActions] Granted Admin permission to new steward on community + readonly spaces');
      }

      // Spec §3.5: push the org's credential history to the other signers
      // (now including the new steward) right after the promotion. Best-effort
      // and in the background — never fails or delays the promotion; the next
      // sign-in's readiness check retries anything undelivered.
      void pushHistoryWhenSigner(orgAidPrefix, {
        sync: (g) => keriClient.syncGroupFromWitnesses(g),
        keyState: (g) => keriClient.groupKeyState(g),
        resolveRegistry: () => resolveOrgRegistryId(),
        pushHistory: (g, r) => keriClient.pushOrgHistory(g, r),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      });

      onStep?.('Complete');
      console.log('[AdminActions] Steward upgrade complete');
      return true;
    } catch (err) {
      if (err instanceof RotationCancelled) {
        // The steward cancelled during the between-rounds wait (#872): round 2
        // never committed, so the member was NOT promoted. Not an error.
        console.log('[AdminActions] Steward promotion cancelled before it completed');
        error.value = 'Promotion cancelled — the member was not made a steward.';
        return false;
      }
      console.error('[AdminActions] Failed to upgrade steward:', err);
      error.value = userFacingMessage(err);
      return false;
    } finally {
      isProcessing.value = false;
      processingStep.value = '';
      if (pendingRotationController === controller) {
        pendingRotationController = null;
        pendingRotationState.value = null;
      }
    }
  }

  /**
   * Demote a steward (idss ADR 0311 d.13, #872): the reverse of
   * {@link upgradeMemberToSteward}. Drops the steward's key from the org group
   * AID (a single reverse rotation), then re-issues the member their Membership
   * credential at the non-steward role — ordering rotation-then-credential
   * exactly as the promotion orders it.
   *
   * Sync-before-act is mandatory: start from the witnessed group KEL with every
   * peer steward's act applied, or the reverse rotation forks the group (the
   * same guard promote uses). The 1-of-1 floor is enforced below (the KERI
   * client refuses to leave the group with no signer) — the last steward is
   * refused outright.
   *
   * NOTE (#868 dependency): ADR 0311 d.13 also revokes the Administrator
   * credential the promotion issued, floor-gated through the steward door
   * (§5.3 — you cannot demote the last Administrator). Issuing/revoking the
   * Administrator credential and the door floor-ask are #868's; until they
   * land, promotion carries the steward role on the Membership credential and
   * this demotion reverts it there. When #868 lands, the Administrator revoke
   * (floor-gated) is appended here after the reverse rotation.
   *
   * @param stewardAid - Personal AID prefix of the steward to demote
   * @param newRole - Non-steward role to re-issue Membership at (default 'Member')
   */
  async function demoteSteward(
    stewardAid: string,
    newRole = 'Member',
    onStep?: (step: string) => void,
  ): Promise<boolean> {
    const client = keriClient.getSignifyClient();
    if (!client) {
      console.error('[AdminActions] No SignifyClient for steward demotion');
      return false;
    }

    // "A second rotation is refused while one waits" (#872) — a demotion is a
    // group rotation too, so it shares the one in-flight marker with promote.
    // A two-party demotion is a SINGLE rotation with no between-wallet wait, so
    // it is not cancellable: pendingRotationController stays null
    // (cancelRotation() is a no-op during a demote), which is correct —
    // aborting after the acting steward pre-rotated would strand the group.
    if (pendingRotationState.value) {
      error.value = rotationBusyMessage(pendingRotationState.value);
      return false;
    }
    pendingRotationController = null;
    pendingRotationState.value = { kind: 'demote', targetAid: stewardAid, startedAt: Date.now() };

    isProcessing.value = true;
    processingStep.value = 'Preparing...';
    error.value = null;

    try {
      processingStep.value = 'Resolving steward identity...';
      onStep?.('Resolving steward identity...');
      console.log(`[AdminActions] Demoting steward ${stewardAid.slice(0, 12)}... from org multisig`);

      const orgAidPrefix = await getOrgAidName();
      // Sync-before-act: the demotion rotates this wallet's key, after which an
      // unapplied act signed under the old key state can't be replayed. Same
      // fork guard the promotion uses.
      await keriClient.syncGroupFromWitnesses(orgAidPrefix);
      const { useOrgActInbox } = await import('src/composables/useOrgActInbox');
      const inbox = useOrgActInbox();
      await inbox.drain();
      if (inbox.pending.value > 0) {
        throw new Error(`Changes from other stewards not applied yet — try again (${inbox.lastError.value ?? `${inbox.pending.value} pending`})`);
      }

      const aids = await client.identifiers().list();
      const orgAid = aids.aids?.find((a: { prefix: string }) => a.prefix === orgAidPrefix);
      const orgName = orgAid?.name;
      if (!orgName) throw new Error('Could not find org AID name');

      const personalAid = aids.aids?.find((a: { prefix: string; name: string }) =>
        a.prefix !== orgAidPrefix && !a.name?.includes('org')
      );
      if (!personalAid) throw new Error('Could not find admin personal AID');
      if (personalAid.prefix === stewardAid) {
        throw new Error('A steward cannot demote themselves — ask another steward.');
      }

      // Resolve the demoted steward so currentGroupSigners can read its key
      // state and attribute it to the group's signing keys.
      const cesrUrl = keriClient.getCesrUrl();
      if (cesrUrl) {
        await keriClient.resolveOOBI(`${cesrUrl}/oobi/${stewardAid}`, undefined, 30000);
      }

      // --- Step 1: reverse rotation — drop the steward's key from the group ---
      processingStep.value = 'Removing steward (reverse rotation)...';
      onStep?.('Removing steward (reverse rotation)...');
      await keriClient.removeMemberFromOrgMultisig(orgName, stewardAid, personalAid.name);
      console.log('[AdminActions] Steward removed from org multisig');

      // --- Steps 2-3: re-issue Membership at the non-steward role (revoke the
      // steward-role credential + issue a member one), ordered rotation-then-
      // credential exactly as the promotion orders it. ---
      const reissued = await reissueMembershipCredential(stewardAid, newRole, onStep);
      if (!reissued) throw new Error('Credential re-issue failed during steward demotion');

      onStep?.('Complete');
      console.log('[AdminActions] Steward demotion complete');
      return true;
    } catch (err) {
      console.error('[AdminActions] Failed to demote steward:', err);
      error.value = userFacingMessage(err);
      return false;
    } finally {
      isProcessing.value = false;
      processingStep.value = '';
      // Only one rotation runs at a time (the concurrency guard refuses a
      // second), so this demotion owns the marker — clear it unconditionally
      // (a ref proxies its object value, so an identity check would never
      // match the raw marker).
      pendingRotationController = null;
      pendingRotationState.value = null;
    }
  }

  /**
   * Adopt witnesses on the current org's group AID. Used to migrate orgs
   * created before the witness-fix landed (`toad: 0, wits: []`) into a
   * witness-backed shape so the multisig member-promotion flow can run.
   *
   * Idempotent: a no-op for orgs that already have witnesses.
   */
  async function runAdoptWitnesses(
    onStep?: (step: string) => void,
  ): Promise<'migrated' | 'already-migrated' | 'failed'> {
    const client = keriClient.getSignifyClient();
    if (!client) {
      console.error('[AdminActions] No SignifyClient for adopt-witnesses');
      return 'failed';
    }
    if (isProcessing.value) {
      console.warn('[AdminActions] Already processing — refusing concurrent adopt-witnesses');
      return 'failed';
    }
    isProcessing.value = true;
    processingStep.value = 'Adopting witnesses...';
    onStep?.('Adopting witnesses...');
    error.value = null;

    try {
      const orgAidPrefix = await getOrgAidName();
      const aids = await client.identifiers().list();
      const orgAid = aids.aids?.find((a: { prefix: string }) => a.prefix === orgAidPrefix);
      const orgName = orgAid?.name;
      if (!orgName) throw new Error('Could not find org AID name');

      const personalAid = aids.aids?.find((a: { prefix: string; name: string }) =>
        a.prefix !== orgAidPrefix && !a.name?.includes('org')
      );
      if (!personalAid) throw new Error('Could not find admin personal AID');

      const result = await keriClient.adoptOrgWitnesses(orgName, personalAid.name);
      onStep?.('Complete');
      console.log(`[AdminActions] adopt-witnesses result: ${result}`);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[AdminActions] Adopt witnesses failed:', err);
      error.value = msg;
      return 'failed';
    } finally {
      isProcessing.value = false;
      processingStep.value = '';
    }
  }

  /** @deprecated Use upgradeMemberToSteward instead */
  async function addStewardToOrgMultisig(stewardAid: string): Promise<boolean> {
    return upgradeMemberToSteward(stewardAid, 'Community Steward');
  }

  /**
   * Decline a registration and send rejection notification
   * @param registration - The registration to decline
   * @param reason - Optional reason for decline
   * @returns Success status
   */
  async function declineRegistration(
    registration: PendingRegistration,
    reason?: string
  ): Promise<boolean> {
    if (isProcessing.value) {
      console.warn('[AdminActions] Already processing an action');
      return false;
    }

    isProcessing.value = true;
    processingRegistrationId.value = registration.notificationId;
    error.value = null;

    try {
      const currentAID = identityStore.currentAID;
      if (!currentAID) {
        throw new Error('No identity found');
      }

      // 1. Resolve applicant identity (full fallback chain). The decline is
      // still recorded locally if this fails, but the failure must be
      // visible: an unreachable applicant will never receive the notice.
      const resolved = await resolveApplicant(registration, 60000);
      if (!resolved.ok) {
        notifyApprovalWarning(
          `Applicant could not be reached — the decline was recorded but they will not receive a notification (${resolved.detail}).`
        );
      }

      // 2. Send rejection EXN
      const payload = {
        type: 'rejection',
        reason: reason || 'Your registration has been declined.',
        declinedAt: new Date().toISOString(),
        originalRegistration: registration.exnSaid,
      };

      console.log('[AdminActions] Sending decline notification to:', registration.applicantAid);
      const result = await keriClient.sendEXN(
        currentAID.prefix,
        registration.applicantAid,
        '/matou/registration/decline',
        payload
      );

      if (!result.success) {
        console.warn('[AdminActions] Could not send decline notification:', result.error);
        // Continue anyway - still mark as processed
      }

      // 3. Mark ALL notifications for this applicant as read
      // (handles both IPEX and custom EXN notifications)
      await markAllApplicantNotificationsRead(registration.applicantAid);

      // 4. Update SharedProfile status to declined.
      // createOrUpdateProfile is full-replace + validates required fields,
      // so we must read the existing profile and merge — sending only
      // { status: 'declined' } fails validation silently and the entry
      // keeps showing as pending.
      const profileId = `SharedProfile-${registration.applicantAid}`;
      try {
        const existing = await getProfileById('SharedProfile', profileId);
        if (!existing) {
          console.warn('[AdminActions] No existing SharedProfile to mark declined:', profileId);
        } else {
          const merged = { ...(existing.data || {}), status: 'declined' };
          const result = await createOrUpdateProfile('SharedProfile', merged, { id: profileId });
          if (result.success) {
            console.log('[AdminActions] Updated SharedProfile status to declined for:', registration.applicantAid);
          } else {
            console.warn('[AdminActions] Failed to update SharedProfile status to declined:', result.error);
          }
        }
      } catch (profileErr) {
        console.warn('[AdminActions] Failed to update SharedProfile status to declined:', profileErr);
      }

      lastAction.value = {
        type: 'decline',
        success: true,
        registrationId: registration.notificationId,
      };

      return true;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error('[AdminActions] Decline failed:', err);
      error.value = errorMsg;

      lastAction.value = {
        type: 'decline',
        success: false,
        registrationId: registration.notificationId,
      };

      return false;
    } finally {
      isProcessing.value = false;
      processingRegistrationId.value = null;
    }
  }

  /**
   * Send a message to an applicant
   * @param registration - The registration to message
   * @param message - The message content
   * @returns Success status
   */
  async function sendMessageToApplicant(
    registration: PendingRegistration,
    message: string
  ): Promise<boolean> {
    if (isProcessing.value) {
      console.warn('[AdminActions] Already processing an action');
      return false;
    }

    isProcessing.value = true;
    error.value = null;

    try {
      const currentAID = identityStore.currentAID;
      if (!currentAID) {
        throw new Error('No identity found');
      }

      // 1. Resolve applicant identity (full fallback chain). A message has
      // no local fallback — if the applicant is unreachable, fail loudly
      // instead of pretending the message was sent.
      const resolved = await resolveApplicant(registration, 60000);
      if (!resolved.ok) {
        throw new Error(`Could not reach the applicant — message not sent (${resolved.detail}).`);
      }

      // 2. Send message EXN
      const payload = {
        type: 'message',
        content: message,
        sentAt: new Date().toISOString(),
        regardingRegistration: registration.exnSaid,
      };

      console.log('[AdminActions] Sending message to:', registration.applicantAid);
      const result = await keriClient.sendEXN(
        currentAID.prefix,
        registration.applicantAid,
        '/matou/registration/message',
        payload
      );

      if (!result.success) {
        throw new Error(result.error || 'Failed to send message');
      }

      lastAction.value = {
        type: 'message',
        success: true,
        registrationId: registration.notificationId,
      };

      return true;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error('[AdminActions] Send message failed:', err);
      error.value = errorMsg;

      lastAction.value = {
        type: 'message',
        success: false,
        registrationId: registration.notificationId,
      };

      return false;
    } finally {
      isProcessing.value = false;
    }
  }

  /**
   * Remove a member: revoke their membership credential and soft-delete their profiles.
   * @param memberAid - The member's AID prefix
   * @param credentialSaid - A hint at the member's credential SAID; the live
   *   credential is resolved authoritatively from the agent, so this may be a
   *   'pending' placeholder or an already-revoked SAID (a suspended member).
   * @param reason - Optional removal reason
   * @param onStep - Optional progress callback
   * @returns Success status
   */
  async function removeMember(
    memberAid: string,
    credentialSaid: string,
    reason?: string,
    onStep?: (step: string) => void,
  ): Promise<boolean> {
    if (isProcessing.value) {
      console.warn('[AdminActions] Already processing an action');
      return false;
    }

    isProcessing.value = true;
    error.value = null;

    try {
      const client = keriClient.getSignifyClient();
      if (!client) throw new Error('Not connected to KERIA');

      // --- Step 1: Resolve the org AID ---
      onStep?.('Resolving org identity...');
      const orgAidPrefix = await getOrgAidName();

      // --- Step 2: Revoke the member's LIVE membership credential ---
      // Resolved authoritatively from the agent (server-filtered on (issuee,
      // schema), revocation-aware). The passed `credentialSaid` is only a hint:
      // it can be a 'pending' placeholder (which a raw KERIA revoke turns into a
      // GET /credentials/pending → 500), or — when the member was SUSPENDED
      // first — point at an already-revoked credential. A second `rev` on a
      // revoked credential is rejected at the TEL and would strand the removal
      // before the soft-delete and the `removed` roster write. So revoke only a
      // credential that is actually live, and skip cleanly when there is none.
      onStep?.('Revoking credential...');
      const saidToRevoke = await findLiveMembershipSaid(client, memberAid);
      if (saidToRevoke) {
        await keriClient.revokeCredential(orgAidPrefix, saidToRevoke);
        console.log('[AdminActions] Credential revoked:', saidToRevoke);
      } else {
        const hint = isLikelyCredentialSaid(credentialSaid) ? credentialSaid : 'placeholder';
        console.log(
          `[AdminActions] No live membership to revoke for ${memberAid} (hint: ${hint}) — already revoked or none; proceeding to soft-delete + roster`,
        );
      }

      // --- Step 3: Soft-delete profiles on the backend ---
      onStep?.('Removing member profiles...');
      const removeResult = await removeMemberAPI(memberAid, reason);
      if (!removeResult.success) {
        throw new Error(removeResult.error || 'Failed to remove member profiles');
      }
      console.log('[AdminActions] Member profiles removed for:', memberAid);

      // --- Step 4 (IDSS): write the `removed` roster state through the door so
      //     the directory stops listing the member (spec §6). Appended to the
      //     existing remove shape; best-effort like the credential push — the
      //     member is already revoked and soft-deleted, so a failed write warns
      //     and is retried on the next steward action, never un-removes them.
      onStep?.('Updating directory...');
      try {
        await writeRosterState(memberAid, 'removed');
      } catch (doorErr) {
        notifyApprovalWarning(
          `Member removed, but the directory could not be updated yet (${userFacingMessage(doorErr)}). It will be retried on the next steward action.`,
        );
      }

      onStep?.('Complete');
      lastAction.value = {
        type: 'remove',
        success: true,
        registrationId: memberAid,
      };

      return true;
    } catch (err) {
      const errorMsg = userFacingMessage(err);
      console.error('[AdminActions] Remove member failed:', err);
      error.value = errorMsg;

      lastAction.value = {
        type: 'remove',
        success: false,
        registrationId: memberAid,
      };

      return false;
    } finally {
      isProcessing.value = false;
    }
  }

  /**
   * Clear error state
   */
  function clearError() {
    error.value = null;
  }

  return {
    // State
    isProcessing,
    processingRegistrationId,
    processingStep,
    error,
    lastAction,

    // Actions
    approveRegistration,
    addStewardToOrgMultisig,
    upgradeMemberToSteward,
    demoteSteward,
    // #872: app-wide pending-rotation state + cancel, shared across surfaces.
    pendingRotation: readonly(pendingRotationState),
    cancelRotation,
    reissueMembershipCredential,
    pushIssuedCredential,
    issueCatalogueCredential,
    revokeCatalogueCredential,
    listMemberCatalogueCredentials,
    createCatalogueCredential,
    updateCatalogueCredential,
    renameCatalogueCredential,
    changeCatalogueCredentialLook,
    retireCatalogueCredential,
    listCatalogueCredentialHolders,
    deleteCatalogueCredential,
    suspendMember,
    readmitMember,
    runAdoptWitnesses,
    declineRegistration,
    sendMessageToApplicant,
    removeMember,
    clearError,
  };
}
