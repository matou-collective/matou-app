// Package keri provides KERI configuration and credential validation
// utilities. It is config-only: the backend does not connect to KERIA
// over the network.
package keri

import (
	"encoding/json"
	"fmt"
)

// Client provides KERI configuration and credential utilities.
// Note: Credential issuance is handled by the frontend via signify-ts.
// This client provides org info, role definitions, and credential validation.
type Client struct {
	orgAID   string
	orgAlias string
	orgName  string
}

// Config holds KERI client configuration
type Config struct {
	OrgAID   string
	OrgAlias string
	OrgName  string
}

// CredentialData contains ACDC credential attributes (schema v2)
type CredentialData struct {
	CommunityName string `json:"communityName"`
	Role          string `json:"role"`
	JoinedAt      string `json:"joinedAt"`
	ExpiresAt     string `json:"expiresAt,omitempty"`
}

// Credential represents an ACDC credential
type Credential struct {
	SAID      string         `json:"said"`
	Issuer    string         `json:"issuer"`
	Recipient string         `json:"recipient"`
	Schema    string         `json:"schema"`
	Data      CredentialData `json:"data"`
	Signature string         `json:"signature,omitempty"`
	Timestamp string         `json:"timestamp,omitempty"`
}

// OrgInfo contains organization information for the frontend
type OrgInfo struct {
	AID    string   `json:"aid"`
	Alias  string   `json:"alias"`
	Name   string   `json:"name"`
	Roles  []string `json:"roles"`
	Schema string   `json:"schema"`
}

// Schema SAIDs
const (
	MembershipSchemaSAID  = "ECg6npd1vQ5mEnoLrsK7DG72gHJXklSa61Ybh559wZOI"
	EndorsementSchemaSAID = "EIefouRuIuoi9ZtnW3BOCSVeXQSt8k3uJLvmYHfvNPOE"
)

// EndorsementData contains endorsement credential attributes
type EndorsementData struct {
	EndorsementType string `json:"endorsementType"`
	Category        string `json:"category"`
	Claim           string `json:"claim"`
	Confidence      string `json:"confidence"`
	Evidence        string `json:"evidence,omitempty"`
	Relationship    string `json:"relationship,omitempty"`
}

// NewClient creates a new KERI client.
// OrgAID can be empty if org is not yet configured (will be set later via org config).
func NewClient(cfg *Config) (*Client, error) {
	if cfg == nil {
		return nil, fmt.Errorf("config is required")
	}
	// OrgAID is optional - allows server to start before org setup
	if cfg.OrgAlias == "" {
		cfg.OrgAlias = "matou-org"
	}
	if cfg.OrgName == "" {
		cfg.OrgName = "MATOU DAO"
	}

	return &Client{
		orgAID:   cfg.OrgAID,
		orgAlias: cfg.OrgAlias,
		orgName:  cfg.OrgName,
	}, nil
}

// GetOrgInfo returns organization information for the frontend
func (c *Client) GetOrgInfo() *OrgInfo {
	return &OrgInfo{
		AID:    c.orgAID,
		Alias:  c.orgAlias,
		Name:   c.orgName,
		Roles:  ValidRoles(),
		Schema: "EMatouMembershipSchemaV1",
	}
}

// GetOrgAID returns the organization AID
func (c *Client) GetOrgAID() string {
	return c.orgAID
}

// ValidateCredential performs basic validation on a credential
// Note: Cryptographic signature verification should be done by signify-ts
func (c *Client) ValidateCredential(cred *Credential) error {
	if cred == nil {
		return fmt.Errorf("credential is nil")
	}
	if cred.SAID == "" {
		return fmt.Errorf("credential SAID is required")
	}
	if cred.Issuer == "" {
		return fmt.Errorf("credential issuer is required")
	}
	if cred.Recipient == "" {
		return fmt.Errorf("credential recipient is required")
	}
	if cred.Schema == "" {
		return fmt.Errorf("credential schema is required")
	}
	if !IsValidRole(cred.Data.Role) {
		return fmt.Errorf("invalid role: %s", cred.Data.Role)
	}
	return nil
}

// ValidateCredentialJSON validates a credential from JSON
func (c *Client) ValidateCredentialJSON(credJSON string) (*Credential, error) {
	var cred Credential
	if err := json.Unmarshal([]byte(credJSON), &cred); err != nil {
		return nil, fmt.Errorf("invalid JSON: %w", err)
	}
	if err := c.ValidateCredential(&cred); err != nil {
		return nil, err
	}
	return &cred, nil
}

// IsOrgIssued checks if a credential was issued by this organization
func (c *Client) IsOrgIssued(cred *Credential) bool {
	return cred != nil && cred.Issuer == c.orgAID
}

// GetPermissionsForRole returns the permissions for a given role
func GetPermissionsForRole(role string) []string {
	permissions := map[string][]string{
		"Member":             {"read", "comment"},
		"Contributor":        {"read", "comment", "vote", "contribute"},
		"Community Steward":  {"read", "comment", "vote", "propose", "moderate", "admin", "issue_membership", "approve_registrations"},
		"Operations Steward": {"read", "comment", "vote", "propose", "moderate", "admin", "issue_membership", "revoke_membership", "approve_registrations"},
		"Founding Member":    {"read", "comment", "vote", "propose", "moderate", "admin", "issue_membership", "revoke_membership", "approve_registrations"},
		"Financial Steward":  {"read", "comment", "vote", "propose", "moderate", "admin", "manage_finances"},
		"Governance Steward": {"read", "comment", "vote", "propose", "moderate", "admin", "manage_governance"},
		"Treasury Steward":   {"read", "comment", "vote", "propose", "moderate", "admin", "manage_treasury"},
		"Technical Steward":  {"read", "comment", "vote", "propose", "moderate", "admin", "manage_technical"},
		"Cultural Steward":   {"read", "comment", "vote", "propose", "moderate", "admin", "manage_cultural"},
	}

	if perms, ok := permissions[CanonicalRole(role)]; ok {
		return perms
	}
	return []string{"read"}
}

// ValidRoles returns the list of valid membership roles
func ValidRoles() []string {
	return []string{
		"Member",
		"Contributor",
		"Community Steward",
		"Operations Steward",
		"Founding Member",
		"Financial Steward",
		"Governance Steward",
		"Treasury Steward",
		"Technical Steward",
		"Cultural Steward",
	}
}

// IDSS membership roles (idss credschema.RoleOperator / RoleMember): an IDSS
// community issues Membership with role "operator" (its steward) or "member".
// They map onto the builtin roles — the steward onto the most-privileged one,
// matching the frontend's IDSS_STEWARD_APP_ROLE (idss #1876, Ben 2026-09-25).
const (
	IDSSRoleOperator = "operator"
	IDSSRoleMember   = "member"
	// IDSSRoleAdministrator is the built-in Administrator credential's fixed slug
	// (idss#1948, ADR 0311 §3.4). It replaces the legacy operator role on an IDSS
	// backend and canonicalises to Founding Member, same as operator. Mirrors
	// contributions.KERIRoleAdministrator (kept local to avoid an import cycle).
	IDSSRoleAdministrator = "administrator"
)

// CanonicalRole maps an IDSS membership role onto its builtin role; any other
// role is returned unchanged.
func CanonicalRole(role string) string {
	switch role {
	case IDSSRoleOperator, IDSSRoleAdministrator:
		// "operator" is the IDSS steward's legacy Membership role; "administrator"
		// is the built-in Administrator credential's fixed slug that replaces it
		// (idss#1948, ADR 0311 §3.4). Holding Administrator IS being matou-app's
		// Founding Member, so the frontend syncs a held Administrator as role
		// "administrator" (walletCredential.syncRoleForCredential) and the sync
		// endpoint must accept it — otherwise ValidateCredential rejects it and
		// the credential never reaches CredentialRoleLookup. It canonicalises to
		// Founding Member exactly as the legacy operator role does, matching
		// contributions.MapKERIRole("administrator").
		return "Founding Member"
	case IDSSRoleMember:
		return "Member"
	}
	return role
}

// IsValidRole checks if a role is one of the 10 builtin membership roles, or an
// IDSS membership role that maps onto one (CanonicalRole).
// Custom roles defined in the community RolePolicy are validated separately
// (api.isAssignableRole) — this function intentionally knows nothing of them.
func IsValidRole(role string) bool {
	role = CanonicalRole(role)
	for _, r := range ValidRoles() {
		if r == role {
			return true
		}
	}
	return false
}
