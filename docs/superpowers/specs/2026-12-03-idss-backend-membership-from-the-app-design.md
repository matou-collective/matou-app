# Membership and credentials on an IDSS backend are managed from the app — Design

**Status:** Approved design, pre-implementation.
**Date:** 2026-12-03.
**Scope:** matou-app (frontend, with one backend touch for the door client and RBAC role resolution). The screens the *control panel* keeps or retires are idss's (idss DDR 0312); this spec is the shape of the acts that **move into the app**.
**Source of truth:** idss **ADR 0311** ("Membership and credentials are managed in the community app; the control panel reads") and idss **DDR 0312** ("founding asks who's who, and the Members tab becomes a roster"), merged idss#2276. Every decision below is already *ruled by Ben* in that grill (ADR 0311 d.1–17, DDR 0312 d.1–13); this spec does not re-decide them — it draws the app's version of each and names which existing code grows to carry it.
**Grounds in code:** `frontend/src/composables/useAdminActions.ts` (approve, decline, change-role, promote, remove), `frontend/src/composables/usePreCreatedInvite.ts` (the Coa pre-created invite), `frontend/src/stores/wallet.ts` + `frontend/src/lib/walletCredential.ts` (what a wallet credential is), `frontend/src/lib/descriptor.ts` + `frontend/src/lib/clientConfig.ts` (the descriptor read), `backend/internal/contributions/{roles,policy}.go` (RBAC role resolution), `frontend/src/pages/DashboardPage.vue` + `frontend/src/components/dashboard/*` (the admin surface).

**Obligations this spec fulfils** (ADR 0311 "Obligations by repo" → matou-app): read the catalogue from the descriptor; hide custom-role creation; issue any catalogue credential (not only Membership and Administrator); single-credential revoke with the floor ask; suspend / re-admit / remove; demote (reverse rotation) and cancel; the solo-steward nudge; *Invite* minting the gateway token with a preset; push each issued credential to the directory.

**Tickets drawn from this spec** (each re-pointed at the section named):

| Ticket | Title | Section |
|---|---|---|
| #866 | Read the catalogue from the descriptor; hide custom-role creation; roles resolve from the held credential | §3 |
| #867 | Steward door client: challenge, sign with the group AID's current key, push every issued credential | §4 |
| #868 | Issue any catalogue credential; single-credential revoke that asks the last-Administrator floor first | §5 |
| #869 | Suspend, re-admit and remove a member from the app, writing roster state through the door | §6 |
| #870 | Invite on an IDSS backend mints the gateway token with a credential preset; link opens app-first | §7 |
| #871 | Manage the catalogue from the app: create (with the look), rename, change look, retire, delete | §8 |
| #872 | Demote a steward (reverse rotation), cancel a pending rotation, the solo-steward nudge | §9 |

The screens that place each act (§10) and the Coa-only-vs-IDSS differences (§11) are cross-cutting and belong to whichever ticket lands the screen the act lives on.

---

## 1. Why this exists

ADR 0311 moved every signing act — invite, approve, decline, issue, revoke, suspend, re-admit, remove, promote, co-sign, cancel, demote — **out of the control panel and into the community app**, where the second party already is. The panel becomes a reader: a roster and a read-only catalogue (DDR 0312). The reasons it gives, which this spec inherits rather than re-argues:

- **The panel's signing path never worked live.** The seat unlock (idss ADR 0282) shipped and was closed as an arc without a live proof; every panel act sat behind it (ADR 0311 context). A reader never meets an act that fails for want of a seat.
- **The app already signs most of it.** matou-app has join, approve (issues Membership from the group AID over signify — `useAdminActions.ts:229`), decline, change-role (revoke-and-reissue — `reissueMembershipCredential`), promote (the multisig rotation — `upgradeMemberToSteward`), remove. **Absent:** suspend, a single-credential revoke, issuing a community credential, defining one or its look, demote, cancel a rotation, and an IDSS-shaped invite. This spec is exactly that gap.
- **`role` can finally be deleted (idss#1956).** Today the app's role is a `role` string on the Membership ACDC and nothing else carries it. A **credential catalogue the app reads** is the carrier that deletion needs; the two app roles derive from two built-in credentials, not from the string.

**The boundary this spec holds:** on an **IDSS** backend, two roles and a catalogue read from the gateway; on a **Coa-only** backend, nothing below changes — app roles stay in any-sync, the RBAC policy editor stays, the pre-created invite stays (§11). The backend kind is `descriptor.backend_kind === BACKEND_KIND_IDSS` (`frontend/src/lib/descriptor.ts:28`); every switch in this spec keys on it.

---

## 2. Model — two roles, one catalogue, one door

Three nouns carry the whole design. Two are new to the app's vocabulary (ADR 0311 adds them to idss's `CONTEXT.md`); this spec adopts the same words.

- **Credential catalogue** — the community's list of every credential it defines: `slug`, `displayName`, `description`, optional `criteria`, `look` (the appearance), and a `retired` flag. On IDSS it is a **control-plane record** (the definitions store beside the roster, idss `internal/keria/definitions.go`); its **only writer is the control plane**, and the app writes it *through the steward door* (§8). Every wallet **reads** it from a new `credentials` block the descriptor writer publishes beside `anysync`, `app` and `schemas` (§3).
- **Steward door** — a single signed endpoint under the steward API root `/api/v1/idip` (idss side). It takes a single-use challenge and a signature the gateway checks against the **community group identity's current signing keys** — the same key the app already rotates. A current signer of the group AID is a steward; nobody else opens it. **Nothing is remembered:** no session, no cookie, no stored key (§4).
- **The two roles.** On IDSS the app has exactly two: **member** (holds the Membership built-in, slug `membership`) and **founding member** (holds the Administrator built-in, slug `administrator`). Every other catalogue credential **opens service doors** (idss DDR 0273) and draws in the wallet — it grants **no app powers** (ADR 0311 d.3). Custom-role creation (the RolePolicy editor, the 2026-08-09 RBAC spec) is **hidden on IDSS** (§3.3).

**Signing model is unchanged.** The org group AID stays 1-of-N (the 2026-09-30 steward-peer-registry spec): any single steward issues, revokes, promotes or demotes; no founder is needed. Every new act below issues/revokes from the one `community.registry` (`resolveIssuingRegistry`) and replays into peer stewards' agents exactly as the existing acts do. This spec adds **no new KERI ceremony** except the reverse rotation (§9), which is the existing promotion run backwards.

---

## 3. Read the catalogue; hide custom roles; resolve roles from the credential — **#866**

### 3.1 The descriptor gains a `credentials` block

The descriptor (`CommunityDescriptor`, `frontend/src/lib/descriptor.ts`) today carries `community`, `anysync`, `schemas`, and an optional `app`. ADR 0311 d.6 adds a sibling **`credentials`** block the descriptor writer publishes, so every wallet sees one catalogue without asking the gateway. Shape (mirrors the control-plane record, idss DDR 0217 r.10):

```
credentials: CatalogueEntry[]           // present only on an IDSS descriptor
CatalogueEntry {
  slug:        string   // stable identity, fixed at first issue; "membership" / "administrator" for the built-ins
  displayName: string   // the community's chosen name, shown on cards and baked at issuance (§3.4)
  description: string
  criteria?:   string   // optional, free text
  look:        CredentialLook   // mark (logo/icon/image) + background swatch — the wallet already renders this (CredentialMark.vue)
  builtin:     boolean  // true for membership + administrator
  retired:     boolean  // retired credentials still render for existing holders; no new issuance
}
```

- **Parse it in `parseCommunityDescriptor`** beside `schemas`, defensively (unknown/extra fields ignored, same as the existing parse). A descriptor **without** a `credentials` block (every live IDSS community today, and every Coa-only descriptor) yields an **empty catalogue** — ADR 0311 d.17 "no backfill": live communities already hold `membership` + `administrator` under the default names, so the app seeds those two synthetically when the block is absent (display names from the existing descriptor `community.name` fallback path, matching `resolveMembershipBackend`).
- **Expose it in `clientConfig.ts`** as `getCredentialCatalogue(): Promise<CatalogueEntry[]>`, cached beside `getCommunityDescriptor()`. This is the single read every catalogue surface uses (the wallet cards, the issue picker §5, the invite preset §7, the roster's read-only cards). It is **read-only** from the app's side; the app mutates the catalogue only through the door (§8), and sees its edit after the descriptor writer republishes.

### 3.2 `look` renders from the catalogue, not only from the held credential

The wallet already renders a credential's baked-in look (`CredentialMark.vue`, `WalletCredentialCard.vue`). The catalogue read lets the app draw a credential's **current** look before anyone holds it — on the issue picker, the invite preset, and the roster cards. A held credential keeps the look baked at issue (DDR 0217 r.11); the catalogue shows the current one. These can differ after a look change (§8), by design.

### 3.3 Custom-role creation is hidden on IDSS

The 2026-08-09 RBAC spec's role-policy editor (`RolePolicy`, `backend/internal/contributions/policy.go`; `ActionManageRolePolicy`) stays **whole on a Coa-only backend** and is **hidden on IDSS** (ADR 0311 d.3: "two lists, two homes — never a third thing that maps one onto the other"). Concretely:

- The frontend route/section that opens the Roles & Permissions editor is gated on `backend_kind !== idss`.
- No backend change to `RolePolicy` itself — it simply has no editor surface on IDSS, and (§3.4) the default policy still governs the two roles the two built-ins resolve to.
- **Rejected** (ADR 0311): a catalogue that also carries app-role grants (a third list mapping credentials onto app roles). Two roles on IDSS, full stop.

### 3.4 Roles resolve from the held credential, not the `role` string

`MapKERIRole` (`backend/internal/contributions/roles.go:30`) already resolves `administrator` (the built-in's fixed slug, `KERIRoleAdministrator`) to the founding-member bundle **from the credential, not the role string** — the groundwork idss#1956 needs is in place:

```go
case "Founding Member", "operator", KERIRoleAdministrator:
    return []Role{RoleMember, RoleContributor, RoleFoundingMember, RoleOperationsSteward, RoleProjectSteward, RoleProjectLead}
```

This spec's obligation is to make that the **only** carrier on IDSS:

- Holding **Membership** (`membership`) → `member`; holding **Administrator** (`administrator`) → founding member. Both resolve from the **slug of the held credential**, keyed in `MapKERIRole`, never from a display name (the community renames freely, §3.5) and never from the `role` string idss is deleting.
- The wallet's role-credential sync to the backend (`wallet.ts:172`, `syncRoleCredentialsToBackend` → `roleCredentialsForBackendSync`) must identify a role credential by **schema + catalogue slug**, so a received Administrator still upgrades the holder's effective role when the community trees won't sync (#744 path). Every **other** catalogue credential syncs too but maps to **no role** — it is a service-door key (DDR 0273), drawn in the wallet, nothing more.
- **Guard:** the slug match is exact and case-sensitive; a renamed display name must never change a resolved role. A unit test pins `MapKERIRole("administrator")` and a held-credential-by-slug resolution against a catalogue whose Administrator has been renamed.

---

## 4. The steward door client — **#867**

### 4.1 What it is

A small frontend module — `frontend/src/lib/keri/steward/door.ts` — that opens the gateway's steward door and is the **only** way the app writes anything to the directory/catalogue/roster on IDSS. It owns three steps and remembers nothing between calls (ADR 0311 d.8):

1. **Challenge.** `GET`/`POST` a single-use challenge minted for the door's own address from `/api/v1/idip/steward/challenge` (exact route per idss#867's idss counterpart). The mechanics mirror the spaces door (idss `internal/controlapi/spaces.go`, idss#1608).
2. **Sign.** Sign the challenge with a **current signer key of the community group AID** — the same identifier `getOrgAidName()` (`useAdminActions.ts:190`) resolves and `syncGroupFromWitnesses` keeps current. Reuse the existing signing path; this is not a new key. The door is opened by a **steward** (a current signer), never by `role: operator`, a roster `IsOperator`, or holding Administrator — the standing check is key-state only.
3. **Send.** POST the signed challenge plus the act's payload to the door's act route. The gateway verifies the signature against the group AID's current signing keys and names the steward's AID in its audit log.

```
openDoor(): Promise<DoorHandle>            // challenge + sign; throws NotJoined if this wallet holds no group signer key
DoorHandle.post(route, payload): Promise<T> // one signed act; throws on non-2xx with the gateway's reason
```

No session, no cookie, no stored key (ADR 0236 §6). Each act opens its own door; a challenge is single-use.

### 4.2 The acts the door carries

One client, one place that knows the door exists. The acts (each a route under `/api/v1/idip`):

- **Write the catalogue** — create / rename / change-look / retire / delete (§8).
- **Accept an issued credential** — push to the directory's accept route (§4.3).
- **Mint an invite token** with a credential preset (§7).
- **Ask the last-Administrator floor** — `POST /api/v1/idip/credentials/revoke/check` (§5.3).
- **Write a member's suspended / re-admitted / removed roster state** (§6).
- **Read the roster** (the panel also reads it; the app reads it where it needs the directory's view).

### 4.3 Push at issuance

ADR 0311 d.7: **every credential the app issues is pushed to the directory through the door**, at issuance. This amends idss ADR 0291 — the directory no longer refills from a steward unlocking a seat; it refills **from the issuing wallet's push** and from sign-in presentations. Concretely, a `pushIssuedCredential(said, bytes)` step is appended to **each** issuance path:

- **approve** (`approveRegistration`, `useAdminActions.ts:229`) — after `issueCredential`/re-grant and before the profile flips.
- **re-issue** (`reissueMembershipCredential`) — after the new credential is issued.
- **issue any catalogue credential** (§5) and **re-admit** (§6).

The push posts the credential's bytes to the directory's accept route through the door. It is **best-effort and non-fatal** in the same spirit as the existing `pushKelToAgent` (`useAdminActions.ts:497`): the credential is already minted and granted to the member, so a failed push must surface a warning (the `notifyApprovalWarning` pattern, `useAdminActions.ts:98`) and be retried on the next act, **never** fail the issuance. A presentation at a sign-in door still fills the directory as a backstop.

**Guard (idempotency):** pushing a credential the directory already holds is a no-op on the gateway (the accept route is idempotent on SAID); the app may re-push freely, matching the cross-device idempotency the approve path already tolerates (`useAdminActions.ts:250`).

---

## 5. Issue any catalogue credential; single-credential revoke with the floor ask — **#868**

### 5.1 Issue is no longer Membership-only

Today the app issues only Membership (approve) and re-issues it on a role change. ADR 0311 d.9/d.10: a steward may **issue any catalogue credential** from the app. The issuance is the existing signify path (`keriClient.issueCredential(issuerAidName, orgRegistryId, schema, holderAid, attributes, grantMessage)` — `useAdminActions.ts:477`) generalised over the catalogue:

- The **schema** is the catalogue entry's schema (built-ins keep the Membership/Administrator schemas; a community credential names its own schema SAID in the catalogue entry or shares the community's credential schema — the idss side settles which, #867/#868's counterpart). The app reads it from the catalogue, exactly as `resolveMembershipSchema` reads Membership's from the descriptor today.
- The **look and display name are baked at issuance** from the catalogue entry as it stands *now* (ADR 0311 d.4: a later rename reaches later issuances only). This is the app's obligation — bake the catalogue's current `displayName`/`look` into the issued ACDC's attributes/look fields.
- **Push to the directory** (§4.3) after issue.
- A retired catalogue entry (`retired: true`) is **not offerable** for new issuance (the picker hides or disables it); existing holders keep theirs.

**A new composable** `useCredentialIssuance` (or an added method on `useAdminActions`) owns "issue catalogue credential `slug` to member `aid`", with the catalogue read, schema resolve, issue, push, and the warning-on-failure pattern the approve path uses.

### 5.2 Issuing Administrator is an app act now

idss DDR 0288 d.2 (Administrator issued from the panel's picker) is **retired**: Administrator is issued from the app like any credential (ADR 0311). On IDSS, promoting a member to founding member therefore issues the Administrator credential (§5.1) **and**, because founding member is a steward, runs the multisig promotion (§9 / existing `upgradeMemberToSteward`). The two are one ceremony from the steward's point of view; the app orders them as `upgradeMemberToSteward` already orders rotation-then-reissue.

### 5.3 Single-credential revoke asks the floor first

The app can revoke **one** credential a member holds (not only "remove the member"). The revoke is the existing TEL-anchored path (`keriClient.revokeCredential(orgAidPrefix, said)` — `useAdminActions.ts:1226`), but ADR 0311 d.11 adds a gate **before** signing a revoke of the **Administrator** credential:

- Ask the **last-Administrator floor** through the door: `POST /api/v1/idip/credentials/revoke/check` with the credential/holder. The gateway answers "ok" or "last one".
- On **"last one"**, the app **refuses** and shows the gateway's refusal (the floor is a gateway rule; the app holds no copy — "one answer for every wallet"). This is the app's to *show* (idss DDR 0312 retired AC-X1, the panel's refusal screen).
- On **"ok"**, sign the revoke, then push the revocation state to the directory through the door.
- The floor check applies to the Administrator slug specifically; revoking any other catalogue credential needs no floor ask.
- **After a revoke**, re-sync the holder's role: a revoked Administrator drops the holder to member (the backend role resolution §3.4 reads the live credential standing — `withLiveStanding`, `wallet.ts:133`).

**Guard:** the floor ask is non-skippable — the revoke composable calls the check and treats any non-"ok" answer (including an unreachable door) as **refuse**, never as "proceed". A unit test pins "last one → no revokeCredential call".

---

## 6. Suspend, re-admit, remove — roster states through the door — **#869**

ADR 0311 d.11: **suspend and re-admit are roster states** written through the door, because the gateway's doors are what enforce a suspension and the app has no notion of it. The Membership revoke/re-issue that go with them (DDR 0217 r.6) are the app's **signing** acts. So each is a pair: a roster-state write (door) + a KERI act (signify).

- **Suspend** — write `suspended` to the member's roster state through the door; the member's doors close at the gateway. The member's credentials go **dormant** (DDR 0217 r.6) — on the roster they draw struck-and-dashed (DDR 0312 d.8). Whether suspend also revokes the Membership ACDC or only marks it dormant is the idss floor's call reflected in the door contract; the app follows the door: it writes the state and performs whatever KERI act the door's contract names (revoke-and-hold vs. mark-dormant). **Open contract point for #869's idss counterpart** — the app implements against whichever the door returns; this spec does not widen it.
- **Re-admit** — write `active` through the door **and** re-issue the Membership credential (the existing `reissueMembershipCredential` path, role `member`), then push it to the directory (§4.3). Re-admit is the inverse of suspend and reuses the re-issue machinery already built for role changes.
- **Remove** — the existing `removeMember` (`useAdminActions.ts:1180`): revoke the membership credential (TEL-anchored) + soft-delete profiles. On IDSS it **also** writes the `removed` roster state through the door so the directory stops listing the member. Remove keeps its existing shape; the door write is appended.

**STATUS column (DDR 0312 d.8):** the roster reads `active` / `suspended` from the directory and the roster. The app writes those states; the panel only reads them. `remove` drops the member from the directory's list entirely.

**Guard:** each act writes the roster state and performs its KERI act; a partial run (state written, KERI act failed, or vice-versa) surfaces a warning and is retryable, mirroring the approve path's partial-run handling (`isApprovalRecorded`, `useAdminActions.ts:214`). Order the irreversible-last: write the reversible roster state first where possible, or make the pair idempotent so a retry converges.

---

## 7. Invite on an IDSS backend — mint the gateway token with a preset, app-first — **#870**

ADR 0311 d.12: on an IDSS backend the app's **Invite** mints the **gateway's invite token through the door**, carrying a **credential preset** picked from the catalogue (DDR 0217 r.4 stands). The link opens **app-first** (W-S0, idss DDR 0230); the preset rides the registration exchange (ADR 0235 d.8 stands as to the exchange). **There is no browser join and no browser invite on IDIP** — the browser join is kanidm's.

- **The existing `usePreCreatedInvite.ts` is NOT used on IDSS.** It stays for **Coa-only** backends, which must work without a gateway (§11). ADR 0311 d.12 is explicit: "Coa's pre-created invite stays for Coa-only backends; it is not used on an IDSS backend." Do not extend `usePreCreatedInvite` to hit the door — write a **new** IDSS invite path.
- **New composable** `useIdssInvite` (wired to the existing `InviteMemberModal.vue`, switched on `backend_kind`): pick a catalogue credential as the **preset** (default Membership), open the door (§4), `post` to the invite-mint route, receive the **gateway invite token**, and present an **app-first** link (the W-S0 deep link idss already defines for the wallet). No ephemeral agent, no mnemonic, no endorsement credential — that machinery is the Coa pre-created invite's and stays there.
- The preset is a catalogue slug; the gateway bakes it into the token so the member is issued that credential on admission (the exchange carries it). The preset picker reads the catalogue (§3.1) and hides retired entries.

**`InviteMemberModal.vue`** gains a backend switch: IDSS → `useIdssInvite` (preset picker + app-first link); Coa-only → the existing `usePreCreatedInvite` flow, unchanged.

---

## 8. Manage the catalogue from the app — **#871**

ADR 0311 d.6 + DDR 0312 d.3 + DDR 0217 r.1/r.10: the app **writes** the catalogue through the door; the control plane is still its only writer (it owns the record), and the descriptor writer republishes the `credentials` block the app reads (§3.1). The app draws the catalogue as **credential cards** in the control panel's card anatomy (DDR 0217 r.10: mark tile, name, Built-in/Credential tag, slug line, description). Five acts, each a door post (§4.2):

1. **Create** — the control panel's create-a-credential **dialog, verbatim** (DDR 0312 d.3: fields `credential-name`, `credential-description-input`, `credential-criteria-input`, the appearance picker — `mark-logo`/`mark-icon`/`mark-image` + background swatches — and the `slug-preview`). This is the one place a new catalogue entry is born. The dialog carries the line *"This credential opens doors; it gives no powers in the app."* (ADR 0311 d.3). The **slug is fixed at first create** (DDR 0217 r.2); display name and look are editable after.
2. **Rename** — change the `displayName` (DDR 0217 r.2, display-only). Reaches **later issuances only** (ADR 0311 d.4): a held credential keeps the name baked at issue. The app must never rewrite an issued ACDC on rename.
3. **Change look** — the appearance picker again; reaches later issuances only (DDR 0217 r.11, already how look works).
4. **Retire** — mark `retired: true`. Existing holders keep theirs (render muted with a holders count until the last is revoked, DDR 0312 d.10); the credential is not offerable for new issuance (§5.1, §7).
5. **Delete** — ADR 0311 d.6 / the control panel's existing delete: **revoke-from-all or retire**. Deleting a credential that has holders is a one-way, member-facing act (it revokes a credential members hold), so the app offers the two safe shapes the panel already does — **retire** (stop issuing, keep holders) or **revoke-from-all** (revoke every holder's, then remove the entry). Revoke-from-all is a batch of the §5.3 revoke; the Administrator built-in is floor-gated per holder.

The **appearance picker** is a frontend component the app needs its own copy of (the panel's lives in idss). It renders the `CredentialLook` the wallet already draws (`CredentialMark.vue`), so the picker and the card share one look model.

**Built-ins** (`membership`, `administrator`) can be **renamed** and have their **look changed** (that is exactly what founding's names step seeds, DDR 0312 d.2) but **not deleted** — they carry the two roles (§3.4). The founding **names step** itself (DDR 0312 d.1–7) is idss's (it runs in the Coa founding walk, before an app may exist); the app only renames/re-looks them afterward.

---

## 9. Rotations — demote, cancel, the solo-steward nudge — **#872**

ADR 0311 d.13: rotations are a ceremony between wallets; the panel draws none of it (it retires the pending-rotation strip, DDR 0217 r.7, and the solo-steward nudge moves to the app). The app already has **promote** and **co-sign** (`upgradeMemberToSteward`, the multisig rounds, `useAdminActions.ts:747`). This ticket adds the three that are missing:

- **Demote (the reverse rotation)** — remove a steward from the org group AID: the inverse of `upgradeMemberToSteward`'s two-round add. It is a group rotation that drops the demoted steward's key from the signers (and pre-rotates the remaining signers), then **revokes the Administrator credential** (floor-gated, §5.3 — you cannot demote the last Administrator) and re-issues the member their Membership. Reuse the round machinery (`addMemberRound1`/`addMemberRound2` have a removal counterpart, or add `removeMemberRound*` on the KERI client); the app orders rotation-then-credential exactly as promote orders it. **Sync-before-act** (`syncGroupFromWitnesses` + drain the act inbox, `useAdminActions.ts:774`) is mandatory — the same fork guard promote uses.
- **Cancel a pending rotation** — a promotion waits for the invitee's wallet to accept and rotate (`waitForMemberRotation`, `useAdminActions.ts:879`, a 5-minute wait). The steward who started it can **cancel** before round 2 commits: abandon the wait and leave the group at its pre-round-2 key state (round 1's group rotation added the invitee to `rstates` but not to `k`; cancelling means simply not running round 2, and surfacing that the promotion did not complete). No new KEL event is needed to cancel an un-committed promotion; the app just stops and tells the steward.
- **The solo-steward nudge** (idss ADR 0197) — when the group has exactly **one** signer (read from the group's current signers, `currentGroupSigners`), the app nudges the lone steward to promote a second, so the community is not one lost device away from being un-administrable. This lives in the app's admin surface now (it was the panel's); it reads the signer count and shows a dismissible notice (the `StewardInboxNotice.vue` pattern).

The panel draws **none** of this — not even a read-only strip (ADR 0311 d.13, rejected: "a strip with no act behind it invites a click that goes nowhere"). The panel shows who is a steward from the group identity's key history, and nothing about rotations in flight.

---

## 10. The screens — where each act lives

The admin surface is `frontend/src/pages/DashboardPage.vue` with the `components/dashboard/*` modals and the member-profile dialog; credential cards live in `components/wallet/*`. Where ADR 0311's moved acts land:

| Act | Home in the app | Grows from |
|---|---|---|
| Approve / decline a registration | Pending list → member dialog | `DashboardPage.vue` pending section; `useAdminActions` approve/decline (exists) |
| Issue any catalogue credential | Member dialog → "Issue credential" picker (catalogue cards) | new `useCredentialIssuance` (§5.1) |
| Single-credential revoke | Member dialog → the member's credential list | §5.3 + existing `revokeCredential` |
| Suspend / re-admit | Member dialog, STATUS control | §6 + door |
| Remove | Member dialog (exists) | `removeMember` + door write (§6) |
| Change role (member↔founding) | ChangeRoleModal | `ChangeRoleModal.vue` + `upgradeMemberToSteward` (exists); issuing Administrator §5.2 |
| Promote / co-sign | ChangeRoleModal / steward inbox | `upgradeMemberToSteward`, `useOrgActInbox` (exists) |
| Demote / cancel | ChangeRoleModal / member dialog | §9 (new) |
| Solo-steward nudge | Dashboard notice | `StewardInboxNotice.vue` pattern (§9) |
| Invite (IDSS) | InviteMemberModal | `useIdssInvite` (§7) |
| Manage the catalogue | A new "Credentials" admin section (catalogue cards + create dialog) | §8 (new) |
| Catalogue cards in the wallet | Wallet credentials tab (exists) | `WalletCredentialCard.vue`, `CredentialMark.vue` |

The catalogue-management section (§8) and the credential-issue picker (§5) are the two genuinely **new screens**; everything else grows an existing modal or list. Admin surfaces gate on `isSteward` / `canManageMembers` (`useAdminAccess`, `DashboardPage.vue:302`) exactly as today — a steward is a current group signer, which is also who the door admits (§4), so the gate and the door agree.

---

## 11. Coa-only vs IDSS — stated once

Every switch below keys on `descriptor.backend_kind === BACKEND_KIND_IDSS`.

| Concern | Coa-only backend | IDSS backend |
|---|---|---|
| Roles | app roles in any-sync; the RolePolicy editor is shown | **two roles** (member, founding member) from two built-in credentials; the RolePolicy editor is **hidden** (§3.3) |
| Role carrier | `role` string on the Membership ACDC + RolePolicy | the **held credential's slug** (§3.4); idss deletes the `role` string |
| Catalogue | n/a (no gateway catalogue) | read from the descriptor's `credentials` block; managed through the door (§3, §8) |
| Writing to a gateway | n/a | everything goes **through the steward door** (§4) |
| Push at issuance | n/a | every issued credential pushed to the directory (§4.3) |
| Invite | `usePreCreatedInvite` (ephemeral agent + mnemonic + endorsement) — **unchanged** | `useIdssInvite` mints the gateway token with a preset; app-first link (§7) |
| Browser join / sign-in | unchanged | **gone** — the wallet door only (ADR 0311 d.14); this spec does not draw the sign-in-door removal (idss's, now) but must not assume a browser join exists on IDSS |
| Suspend / re-admit | n/a (no gateway to enforce) | roster states through the door + KERI act (§6) |

The guiding rule (ADR 0311 d.3): **two lists, two homes** — app roles in any-sync for Coa-only, community credentials on the gateway for IDSS, never a third thing mapping one onto the other. A Coa-only build must keep working with no gateway at all.

---

## 12. What this spec does **not** cover (idss's, or out of scope)

- The **steward door, challenge route, accept route and the descriptor's `credentials` block** on the **gateway side** — idss's obligation (idss#2278–#2290). This spec consumes their contracts; it does not define them. Open contract points flagged above (§6 suspend's revoke-vs-dormant; §5.1 a community credential's schema source) are settled by the door contract and implemented against it.
- The **founding names step** (DDR 0312 d.1–7) and the **roster-only Members tab** (DDR 0312 d.8–13) — idss draws those; Coa carries the two names in the IDSS-originated submission as the app's role labels.
- Deletion of the **panel's signing handlers, the seat unlock and the twelve-words door** — idss's, each on its own proof (ADR 0311 d.16).
- **Order of landing** (ADR 0311 d.16): each panel act is deleted only when its **app counterpart is proven on a live community**. The app legs (this spec's tickets) land first; nothing freezes a live IDIP community while the app catches up. An app-driven drive walk (idss#1979) must exist before the drive's membership legs move to the app.

## 13. Acceptance (this ticket, #865)

- [x] Spec written at `docs/superpowers/specs/2026-12-03-idss-backend-membership-from-the-app-design.md`, from ADR 0311 + DDR 0312 and the IDSS-backend code.
- [x] Reviewed against the ADR's "Obligations by repo" → matou-app: catalogue read (§3), hide custom roles (§3.3), issue any catalogue credential (§5.1), single-credential revoke + floor ask (§5.3), suspend/re-admit/remove (§6), demote + cancel (§9), solo-steward nudge (§9), invite with preset (§7), push at issuance (§4.3) — each has a section.
- [x] Sibling tickets #866–#872 re-pointed at the sections (§3–§9; table at the top), by comment on each.
