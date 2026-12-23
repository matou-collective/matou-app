import { describe, it, expect } from 'vitest';

import {
  roleCredentialsForBackendSync,
  syncRoleForCredential,
  type WalletCredential,
} from 'src/lib/walletCredential';

// ADR 0311 §3.4 / idss#1956: on an IDSS community a member's effective role is
// resolved from the SLUG of the credential they hold, not from the `role`
// attribute idss is deleting. The wallet's role-credential sync must therefore
// identify a role credential by schema + catalogue slug, so a received
// Administrator still upgrades the holder even when `role` is gone — and every
// other catalogue credential (a service-door key) syncs to no app role.

const MEMBERSHIP_SCHEMA = 'EMembershipSchemaSAID00000000000000000000000';
const ME = 'EmemberAID0000000000000000000000000000000000';

function cred(partial: Partial<WalletCredential>): WalletCredential {
  return {
    said: 'ECredSAID',
    schemaSaid: MEMBERSHIP_SCHEMA,
    schemaTitle: '',
    schemaDescription: '',
    issuerAid: 'EorgAID',
    issueeAid: ME,
    communityName: 'Whakatōhea',
    role: '',
    permissions: [],
    joinedAt: '2026-01-01',
    issuedAt: '2026-01-01',
    status: '0',
    claim: '',
    endorsementType: '',
    eventName: '',
    eventType: '',
    committee: '',
    ...partial,
  };
}

describe('syncRoleForCredential — role resolves from the slug (§3.4)', () => {
  it('resolves Administrator (committee slug) to the administrator role, even with no role attr', () => {
    expect(syncRoleForCredential(cred({ committee: 'administrator', role: '' }), MEMBERSHIP_SCHEMA)).toBe(
      'administrator',
    );
  });

  it('resolves a role-less Membership (its own schema) to plain member', () => {
    expect(syncRoleForCredential(cred({ committee: '', role: '' }), MEMBERSHIP_SCHEMA)).toBe('member');
  });

  it('grants no app role to any other catalogue (service-door) credential', () => {
    // Even if a finance komiti credential carried a role attr, it opens a
    // service door and grants no app role on IDSS.
    expect(syncRoleForCredential(cred({ committee: 'finance-komiti', role: 'member' }), MEMBERSHIP_SCHEMA)).toBe('');
  });

  it('keeps resolving a Coa-only credential from its role string (no committee slug)', () => {
    // Coa-only: the role lives on the Membership ACDC as a `role` string and
    // there is no committee concept — resolution is unchanged (§11).
    expect(syncRoleForCredential(cred({ committee: '', role: 'Operations Steward' }))).toBe('Operations Steward');
  });
});

describe('roleCredentialsForBackendSync — §3.4 end to end', () => {
  it('syncs a received Administrator by slug so the backend upgrades the holder', () => {
    const out = roleCredentialsForBackendSync(
      [cred({ said: 'Eadmin', committee: 'administrator', role: '', schemaSaid: 'EcommitteeSchema' })],
      ME,
      MEMBERSHIP_SCHEMA,
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.data.role).toBe('administrator');
  });

  it('never re-grants a role from a revoked credential', () => {
    const out = roleCredentialsForBackendSync(
      [cred({ committee: 'administrator', status: 'revoked' })],
      ME,
      MEMBERSHIP_SCHEMA,
    );
    expect(out).toEqual([]);
  });

  it('leaves out someone else’s credential and service-door keys', () => {
    const out = roleCredentialsForBackendSync(
      [
        cred({ said: 'Emine', committee: '', role: '', schemaSaid: MEMBERSHIP_SCHEMA }), // my membership → member
        cred({ said: 'Eother', issueeAid: 'EsomeoneElse', committee: 'administrator' }), // not mine → out
        cred({ said: 'Edoor', committee: 'finance-komiti' }), // service-door key → no role
      ],
      ME,
      MEMBERSHIP_SCHEMA,
    );
    expect(out.map((c) => c.said)).toEqual(['Emine']);
    expect(out[0]?.data.role).toBe('member');
  });

  it('still syncs a role-stringed Coa-only credential (back-compat)', () => {
    const out = roleCredentialsForBackendSync(
      [cred({ said: 'Ecoa', committee: '', role: 'Community Steward', schemaSaid: 'EcoaSchema' })],
      ME,
      // No membership schema passed (Coa path) — resolution comes from the role string.
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.data.role).toBe('Community Steward');
  });
});
