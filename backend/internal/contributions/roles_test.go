// backend/internal/contributions/roles_test.go
package contributions

import "testing"

func TestMapKERIRole(t *testing.T) {
	// Existing KERI roles should map to contribution roles
	roles := MapKERIRole("Operations Steward")
	if !HasRole(roles, RoleOperationsSteward) {
		t.Error("expected Operations Steward to map to RoleOperationsSteward")
	}
	// "Community Steward" maps to both community steward AND project steward
	roles = MapKERIRole("Community Steward")
	if !HasRole(roles, RoleCommunitySteward) {
		t.Error("expected Community Steward mapping")
	}
	// Unknown role falls back to plain member
	roles = MapKERIRole("Unknown Role")
	if len(roles) != 1 || !HasRole(roles, RoleMember) {
		t.Errorf("expected [member] for unknown role, got %v", roles)
	}
}

// TestMapKERIRole_Administrator proves the Administrator credential slug
// (idss#1948, ADR 0286 d.13) resolves to the same founding-member bundle the
// legacy "operator"/"Founding Member" role string yields — so an IDSS founder
// keeps their any-sync community-scope write rights once IDSS deletes the role
// string. The "Founding Member" string itself is unchanged (Coa-hosted path).
func TestMapKERIRole_Administrator(t *testing.T) {
	admin := MapKERIRole(KERIRoleAdministrator)
	operator := MapKERIRole("operator")
	founding := MapKERIRole("Founding Member")

	// Administrator grants exactly the six-role bundle the legacy strings yield.
	want := []Role{
		RoleMember, RoleContributor, RoleFoundingMember,
		RoleOperationsSteward, RoleProjectSteward, RoleProjectLead,
	}
	for _, r := range want {
		if !HasRole(admin, r) {
			t.Errorf("administrator credential must grant %s, got %v", r, admin)
		}
	}
	if len(admin) != len(operator) || len(admin) != len(founding) {
		t.Errorf("administrator bundle %v must match operator %v and Founding Member %v", admin, operator, founding)
	}

	// It is admin-scope — the tier any-sync's write rules let change a member's
	// role, exactly as an Operations Steward / Founding Member.
	if !IsAdminScope(admin) {
		t.Errorf("administrator must be admin-scope (may change member roles), got %v", admin)
	}

	// Coa-hosted communities have no Administrator credential; the "Founding
	// Member" string still resolves as before.
	if !HasRole(founding, RoleFoundingMember) {
		t.Errorf("Founding Member string must be unchanged, got %v", founding)
	}
}

// TestMapKERIRole_SlugIsTheCarrier pins the guard idss#1956 / ADR 0311 §3.4
// needs: a role resolves from the built-in credential's fixed SLUG, never from a
// display name the community renames freely and never from the `role` string
// IDSS is deleting. The slug match is exact and case-sensitive, so a community
// that renames its Administrator credential (e.g. to "Rangatira") cannot change
// the resolved role — the display name never reaches MapKERIRole; only the
// unchanging slug `administrator` does.
func TestMapKERIRole_SlugIsTheCarrier(t *testing.T) {
	// The lowercase slug is the carrier → the founding-member bundle.
	if !HasRole(MapKERIRole(KERIRoleAdministrator), RoleFoundingMember) {
		t.Errorf("the slug %q must resolve to the founding-member bundle", KERIRoleAdministrator)
	}

	// A display label — any case other than the exact slug — is NOT a carrier:
	// a renamed Administrator shown as "Administrator", "Rangatira" or anything
	// else falls through to plain member, so renaming the catalogue entry can
	// never grant or revoke a role. Only the slug decides.
	for _, displayName := range []string{"Administrator", "ADMINISTRATOR", "Rangatira", "Founding"} {
		roles := MapKERIRole(displayName)
		if HasRole(roles, RoleFoundingMember) {
			t.Errorf("display name %q must not resolve to founding member (slug is the only carrier), got %v", displayName, roles)
		}
		if len(roles) != 1 || !HasRole(roles, RoleMember) {
			t.Errorf("display name %q must fall through to plain member, got %v", displayName, roles)
		}
	}
}

func TestCanPerformAction_CreateContribution(t *testing.T) {
	// Operations stewards can create any contribution
	if !CanPerformAction([]Role{RoleOperationsSteward}, ActionCreateContribution) {
		t.Error("ops steward should create contributions")
	}
	// Founding members can create contributions
	if !CanPerformAction([]Role{RoleFoundingMember}, ActionCreateContribution) {
		t.Error("founding member should create contributions")
	}
	// Contributions are member-created and steward-confirmed: any role can create
	if !CanPerformAction([]Role{RoleContributor}, ActionCreateContribution) {
		t.Error("contributor should create contributions")
	}
}

func TestCanPerformAction_AssignContribution(t *testing.T) {
	if !CanPerformAction([]Role{RoleProjectLead}, ActionAssignContribution) {
		t.Error("project lead should assign")
	}
	if !CanPerformAction([]Role{RoleContributor}, ActionAssignContribution) {
		t.Error("contributor should assign (self-assignment flow)")
	}
}

func TestCanPerformAction_SignOff(t *testing.T) {
	if !CanPerformAction([]Role{RoleProjectSteward}, ActionSignOffContribution) {
		t.Error("project steward should sign off")
	}
	if !CanPerformAction([]Role{RoleOperationsSteward}, ActionSignOffContribution) {
		t.Error("ops steward should sign off")
	}
	if CanPerformAction([]Role{RoleProjectLead}, ActionSignOffContribution) {
		t.Error("project lead should not sign off")
	}
}

func TestCanPerformAction_SignOffProposal(t *testing.T) {
	// Admin roles (steward/founding) can sign off proposals
	adminRoles := []struct {
		name string
		role Role
	}{
		{"project_steward", RoleProjectSteward},
		{"operations_steward", RoleOperationsSteward},
		{"community_steward", RoleCommunitySteward},
		{"founding_member", RoleFoundingMember},
	}
	for _, tt := range adminRoles {
		if !CanPerformAction([]Role{tt.role}, ActionSignOffProposal) {
			t.Errorf("%s should be allowed to sign off proposals", tt.name)
		}
	}

	// Non-admin roles cannot sign off proposals
	nonAdminRoles := []struct {
		name string
		role Role
	}{
		{"member", RoleMember},
		{"contributor", RoleContributor},
		{"project_lead", RoleProjectLead},
	}
	for _, tt := range nonAdminRoles {
		if CanPerformAction([]Role{tt.role}, ActionSignOffProposal) {
			t.Errorf("%s should NOT be allowed to sign off proposals", tt.name)
		}
	}

	// No roles at all should be denied
	if CanPerformAction([]Role{}, ActionSignOffProposal) {
		t.Error("empty roles should not be allowed to sign off proposals")
	}
	if CanPerformAction(nil, ActionSignOffProposal) {
		t.Error("nil roles should not be allowed to sign off proposals")
	}
}

func TestCanPerformAction_RejectProposal(t *testing.T) {
	// Admin roles can reject proposals
	adminRoles := []struct {
		name string
		role Role
	}{
		{"project_steward", RoleProjectSteward},
		{"operations_steward", RoleOperationsSteward},
		{"community_steward", RoleCommunitySteward},
		{"founding_member", RoleFoundingMember},
	}
	for _, tt := range adminRoles {
		if !CanPerformAction([]Role{tt.role}, ActionRejectProposal) {
			t.Errorf("%s should be allowed to reject proposals", tt.name)
		}
	}

	// Non-admin roles cannot reject proposals
	nonAdminRoles := []struct {
		name string
		role Role
	}{
		{"member", RoleMember},
		{"contributor", RoleContributor},
		{"project_lead", RoleProjectLead},
	}
	for _, tt := range nonAdminRoles {
		if CanPerformAction([]Role{tt.role}, ActionRejectProposal) {
			t.Errorf("%s should NOT be allowed to reject proposals", tt.name)
		}
	}
}

func TestCanPerformAction_EditProposal(t *testing.T) {
	// Admin roles can edit in_review proposals
	adminRoles := []struct {
		name string
		role Role
	}{
		{"project_steward", RoleProjectSteward},
		{"operations_steward", RoleOperationsSteward},
		{"community_steward", RoleCommunitySteward},
		{"founding_member", RoleFoundingMember},
	}
	for _, tt := range adminRoles {
		if !CanPerformAction([]Role{tt.role}, ActionEditProposal) {
			t.Errorf("%s should be allowed to edit proposals", tt.name)
		}
	}

	// Non-admin roles cannot edit in_review proposals (proposer check is separate)
	nonAdminRoles := []struct {
		name string
		role Role
	}{
		{"member", RoleMember},
		{"contributor", RoleContributor},
		{"project_lead", RoleProjectLead},
	}
	for _, tt := range nonAdminRoles {
		if CanPerformAction([]Role{tt.role}, ActionEditProposal) {
			t.Errorf("%s should NOT be allowed to edit proposals via role alone", tt.name)
		}
	}
}

func TestCanPerformAction_RegisterInterest(t *testing.T) {
	if !CanPerformAction([]Role{RoleContributor}, ActionRegisterInterest) {
		t.Error("contributor should register interest")
	}
	if !CanPerformAction([]Role{RoleMember}, ActionRegisterInterest) {
		t.Error("member should register interest")
	}
}

func TestActionArchiveProject_AllowedRoles(t *testing.T) {
	cases := []struct {
		role    Role
		allowed bool
	}{
		{RoleProjectLead, true},
		{RoleProjectSteward, true},
		{RoleFoundingMember, true},
		{RoleOperationsSteward, true},
		{RoleMember, false},
		{RoleContributor, false},
	}
	for _, c := range cases {
		got := CanPerformAction([]Role{c.role}, ActionArchiveProject)
		if got != c.allowed {
			t.Errorf("ActionArchiveProject for %s: got %v, want %v", c.role, got, c.allowed)
		}
	}
}

func TestActionSubmitProjectCompletion_LeadOnly(t *testing.T) {
	if !CanPerformAction([]Role{RoleProjectLead}, ActionSubmitProjectCompletion) {
		t.Error("project lead should be able to submit completion")
	}
	if CanPerformAction([]Role{RoleProjectSteward}, ActionSubmitProjectCompletion) {
		t.Error("pure project steward should not be able to submit completion")
	}
	if !CanPerformAction([]Role{RoleFoundingMember}, ActionSubmitProjectCompletion) {
		t.Error("founding member should be able to submit completion")
	}
}

func TestActionApproveProjectCompletion_StewardScope(t *testing.T) {
	if !CanPerformAction([]Role{RoleProjectSteward}, ActionApproveProjectCompletion) {
		t.Error("project steward should be able to approve completion")
	}
	if CanPerformAction([]Role{RoleProjectLead}, ActionApproveProjectCompletion) {
		t.Error("project lead should NOT be able to approve completion")
	}
}
