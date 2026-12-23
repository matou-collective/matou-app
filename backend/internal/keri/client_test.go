package keri

import (
	"testing"
)

func TestGetPermissionsForRole(t *testing.T) {
	tests := []struct {
		role            string
		expectedMinPerm int
		hasPermission   string
	}{
		{"Member", 2, "read"},
		{"Contributor", 4, "contribute"},
		{"Community Steward", 8, "issue_membership"},
		{"Operations Steward", 9, "revoke_membership"},
		{"Founding Member", 9, "approve_registrations"},
		{"Financial Steward", 7, "manage_finances"},
		{"Cultural Steward", 7, "manage_cultural"},
		{"Unknown", 1, "read"},
	}

	for _, tt := range tests {
		t.Run(tt.role, func(t *testing.T) {
			perms := GetPermissionsForRole(tt.role)
			if len(perms) < tt.expectedMinPerm {
				t.Errorf("expected at least %d permissions, got %d", tt.expectedMinPerm, len(perms))
			}

			found := false
			for _, p := range perms {
				if p == tt.hasPermission {
					found = true
					break
				}
			}
			if !found {
				t.Errorf("expected permission %s not found in %v", tt.hasPermission, perms)
			}
		})
	}
}

func TestValidRoles(t *testing.T) {
	roles := ValidRoles()
	if len(roles) != 10 {
		t.Errorf("expected 10 roles, got %d", len(roles))
	}

	expected := []string{
		"Member",
		"Contributor",
		"Operations Steward",
		"Founding Member",
		"Cultural Steward",
	}

	for _, e := range expected {
		found := false
		for _, r := range roles {
			if r == e {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("expected role %s not found", e)
		}
	}
}

func TestIsValidRole(t *testing.T) {
	tests := []struct {
		role  string
		valid bool
	}{
		{"Member", true},
		{"Founding Member", true},
		{"Operations Steward", true},
		{"Cultural Steward", true},
		{"Admin", false},
		{"Verified Member", false},
		{"SuperAdmin", false},
		{"", false},
		{"member", true},   // the IDSS member role (IDSSRoleMember) maps onto Member
		{"operator", true}, // the IDSS steward role maps onto Founding Member
		{"MEMBER", false},  // only the exact IDSS strings map — no case folding
	}

	for _, tt := range tests {
		t.Run(tt.role, func(t *testing.T) {
			if got := IsValidRole(tt.role); got != tt.valid {
				t.Errorf("IsValidRole(%q) = %v, want %v", tt.role, got, tt.valid)
			}
		})
	}
}

func TestNewClient(t *testing.T) {
	tests := []struct {
		name    string
		cfg     *Config
		wantErr bool
	}{
		{
			name:    "nil config",
			cfg:     nil,
			wantErr: true,
		},
		{
			name: "missing org AID",
			cfg: &Config{
				OrgAlias: "test-alias",
			},
			wantErr: false,
		},
		{
			name: "valid config with AID only",
			cfg: &Config{
				OrgAID: "EAID123456789",
			},
			wantErr: false,
		},
		{
			name: "valid config with all fields",
			cfg: &Config{
				OrgAID:   "EAID123456789",
				OrgAlias: "custom-alias",
				OrgName:  "Custom Org",
			},
			wantErr: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			client, err := NewClient(tt.cfg)
			if (err != nil) != tt.wantErr {
				t.Errorf("NewClient() error = %v, wantErr %v", err, tt.wantErr)
				return
			}
			if !tt.wantErr && client == nil {
				t.Error("NewClient() returned nil client without error")
			}
		})
	}
}

func TestGetOrgInfo(t *testing.T) {
	client, err := NewClient(&Config{
		OrgAID:   "EAID123456789",
		OrgAlias: "test-org",
		OrgName:  "Test Organization",
	})
	if err != nil {
		t.Fatalf("NewClient() error = %v", err)
	}

	info := client.GetOrgInfo()
	if info.AID != "EAID123456789" {
		t.Errorf("expected AID EAID123456789, got %s", info.AID)
	}
	if info.Alias != "test-org" {
		t.Errorf("expected alias test-org, got %s", info.Alias)
	}
	if info.Name != "Test Organization" {
		t.Errorf("expected name Test Organization, got %s", info.Name)
	}
	if len(info.Roles) != 10 {
		t.Errorf("expected 10 roles, got %d", len(info.Roles))
	}
}

func TestValidateCredential(t *testing.T) {
	client, _ := NewClient(&Config{OrgAID: "EAID123456789"})

	tests := []struct {
		name    string
		cred    *Credential
		wantErr bool
	}{
		{
			name:    "nil credential",
			cred:    nil,
			wantErr: true,
		},
		{
			name:    "empty credential",
			cred:    &Credential{},
			wantErr: true,
		},
		{
			name: "missing SAID",
			cred: &Credential{
				Issuer:    "issuer",
				Recipient: "recipient",
				Schema:    "schema",
				Data:      CredentialData{Role: "Member"},
			},
			wantErr: true,
		},
		{
			name: "invalid role",
			cred: &Credential{
				SAID:      "said",
				Issuer:    "issuer",
				Recipient: "recipient",
				Schema:    "schema",
				Data:      CredentialData{Role: "InvalidRole"},
			},
			wantErr: true,
		},
		{
			name: "valid credential",
			cred: &Credential{
				SAID:      "ESAID123",
				Issuer:    "EAID123456789",
				Recipient: "ERECIPIENT123",
				Schema:    "EMatouMembershipSchemaV1",
				Data: CredentialData{
					CommunityName: "MATOU",
					Role:          "Member",
					JoinedAt:      "2026-01-18T00:00:00Z",
				},
			},
			wantErr: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := client.ValidateCredential(tt.cred)
			if (err != nil) != tt.wantErr {
				t.Errorf("ValidateCredential() error = %v, wantErr %v", err, tt.wantErr)
			}
		})
	}
}

func TestIsOrgIssued(t *testing.T) {
	client, _ := NewClient(&Config{OrgAID: "EAID123456789"})

	tests := []struct {
		name     string
		cred     *Credential
		expected bool
	}{
		{
			name:     "nil credential",
			cred:     nil,
			expected: false,
		},
		{
			name: "different issuer",
			cred: &Credential{
				Issuer: "OTHER_AID",
			},
			expected: false,
		},
		{
			name: "matching issuer",
			cred: &Credential{
				Issuer: "EAID123456789",
			},
			expected: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := client.IsOrgIssued(tt.cred); got != tt.expected {
				t.Errorf("IsOrgIssued() = %v, want %v", got, tt.expected)
			}
		})
	}
}

func TestValidateCredentialJSON(t *testing.T) {
	client, _ := NewClient(&Config{OrgAID: "EAID123456789"})

	validJSON := `{
		"said": "ESAID123",
		"issuer": "EAID123456789",
		"recipient": "ERECIPIENT123",
		"schema": "EMatouMembershipSchemaV1",
		"data": {
			"communityName": "MATOU",
			"role": "Member",
			"verificationStatus": "unverified",
			"permissions": ["read", "comment"],
			"joinedAt": "2026-01-18T00:00:00Z"
		}
	}`

	cred, err := client.ValidateCredentialJSON(validJSON)
	if err != nil {
		t.Fatalf("ValidateCredentialJSON() error = %v", err)
	}
	if cred.SAID != "ESAID123" {
		t.Errorf("expected SAID ESAID123, got %s", cred.SAID)
	}

	// Test invalid JSON
	_, err = client.ValidateCredentialJSON("{invalid}")
	if err == nil {
		t.Error("expected error for invalid JSON")
	}
}

// IDSS issues Membership with role "operator" (steward) or "member" (idss
// credschema). Both must validate and carry the permissions of the builtin role
// they map onto; before this every IDSS credential failed to sync with
// "invalid role: operator" and the founder never reached the dashboard.
func TestIDSSRolesMapOntoBuiltins(t *testing.T) {
	if !IsValidRole("operator") || !IsValidRole("member") {
		t.Fatalf("IDSS roles must validate: operator=%v member=%v", IsValidRole("operator"), IsValidRole("member"))
	}
	if got, want := GetPermissionsForRole("operator"), GetPermissionsForRole("Founding Member"); len(got) != len(want) {
		t.Errorf("operator permissions = %v, want Founding Member's %v", got, want)
	}
	if got := GetPermissionsForRole("member"); len(got) != 2 {
		t.Errorf("member permissions = %v, want Member's", got)
	}
	if IsValidRole("Operator") || IsValidRole("admin") {
		t.Error("only the exact IDSS role strings map; anything else stays invalid")
	}
}

// TestAdministratorSlugValidatesAsFoundingMember guards the end-to-end credential
// sync path for ADR 0311 §3.4: the wallet syncs a held Administrator credential
// with role "administrator" (the built-in's fixed slug). The sync endpoint runs
// ValidateCredential → IsValidRole, so if "administrator" did not canonicalise to
// a builtin the credential would be rejected and never reach
// CredentialRoleLookup — a held Administrator would NOT yield the founding-member
// bundle end to end. It must validate and carry the Founding Member permissions,
// exactly as the legacy operator role does.
func TestAdministratorSlugValidatesAsFoundingMember(t *testing.T) {
	if !IsValidRole(IDSSRoleAdministrator) {
		t.Fatalf("the administrator slug must validate so the synced credential is cached, not rejected")
	}
	if got := CanonicalRole(IDSSRoleAdministrator); got != "Founding Member" {
		t.Errorf("CanonicalRole(%q) = %q, want Founding Member", IDSSRoleAdministrator, got)
	}
	if got, want := GetPermissionsForRole(IDSSRoleAdministrator), GetPermissionsForRole("Founding Member"); len(got) != len(want) {
		t.Errorf("administrator permissions = %v, want Founding Member's %v", got, want)
	}
	// A credential carrying the slug passes ValidateCredential (the gate the sync
	// endpoint applies before caching).
	client, _ := NewClient(&Config{OrgAID: "EorgAID"})
	cred := &Credential{
		SAID:      "ECredSAID",
		Issuer:    "EorgAID",
		Recipient: "EmemberAID",
		Schema:    "ESchemaSAID",
		Data:      CredentialData{Role: IDSSRoleAdministrator},
	}
	if err := client.ValidateCredential(cred); err != nil {
		t.Errorf("ValidateCredential with role administrator must pass, got %v", err)
	}
}
