package api

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"time"

	"github.com/anyproto/any-sync/commonspace/object/acl/list"
	"github.com/anyproto/any-sync/util/crypto"
	"github.com/matou-collective/matou-app/backend/communityspace"
	"github.com/matou-dao/backend/internal/anystore"
	"github.com/matou-dao/backend/internal/anysync"
	"github.com/matou-dao/backend/internal/contributions"
	"github.com/matou-dao/backend/internal/identity"
	"github.com/matou-dao/backend/internal/types"
)

// SpacesHandler handles space-related HTTP requests
type SpacesHandler struct {
	spaceManager *anysync.SpaceManager
	store        *anystore.LocalStore
	spaceStore   anysync.SpaceStore
	userIdentity *identity.UserIdentity
	fileManager  *anysync.FileManager
	roleLookup   RoleLookup // nil = RBAC disabled (tests only)
}

// NewSpacesHandler creates a new spaces handler
func NewSpacesHandler(spaceManager *anysync.SpaceManager, store *anystore.LocalStore, userIdentity *identity.UserIdentity, fileManager *anysync.FileManager) *SpacesHandler {
	return &SpacesHandler{
		spaceManager: spaceManager,
		store:        store,
		spaceStore:   anystore.NewSpaceStoreAdapter(store),
		userIdentity: userIdentity,
		fileManager:  fileManager,
	}
}

// CreateCommunityRequest represents a request to create a community space
type CreateCommunityRequest struct {
	OrgAID              string `json:"orgAid"`
	OrgName             string `json:"orgName"`
	AdminAID            string `json:"adminAid,omitempty"`
	AdminName           string `json:"adminName,omitempty"`
	AdminEmail          string `json:"adminEmail,omitempty"`
	AdminAvatar         string `json:"adminAvatar,omitempty"`
	AdminAvatarData     string `json:"adminAvatarData,omitempty"`     // Base64-encoded avatar fallback
	AdminAvatarMimeType string `json:"adminAvatarMimeType,omitempty"` // MIME type for base64 avatar
	CredentialSAID      string `json:"credentialSaid,omitempty"`
	// ParticipationInterests is the org's kit participation-interest vocabulary,
	// as already-slugified option values (frontend/src/kit/profile.ts
	// interestOptions). When present it is seeded onto the persisted SharedProfile
	// schema's participationInterests Validation.Enum (#301), so the schema is the
	// runtime source of truth for the offered options. Empty → the field stays
	// free-form, preserving today's behaviour.
	ParticipationInterests []string `json:"participationInterests,omitempty"`
}

// CreateCommunityResponse represents the response for community space creation
type CreateCommunityResponse struct {
	Success          bool            `json:"success"`
	CommunitySpaceID string          `json:"communitySpaceId,omitempty"`
	ReadOnlySpaceID  string          `json:"readOnlySpaceId,omitempty"`
	AdminSpaceID     string          `json:"adminSpaceId,omitempty"`
	Objects          []CreatedObject `json:"objects,omitempty"`
	Error            string          `json:"error,omitempty"`
	// Deprecated: use CommunitySpaceID instead
	SpaceID string `json:"spaceId,omitempty"`
}

// CreatedObject describes an object seeded into a space during creation.
type CreatedObject struct {
	SpaceID  string `json:"spaceId"`
	ObjectID string `json:"objectId"`
	HeadID   string `json:"headId"`
	Type     string `json:"type"` // "type_definition" or profile type name
}

// GetCommunityResponse represents the response for getting community space info
type GetCommunityResponse struct {
	SpaceID   string    `json:"spaceId,omitempty"`
	OrgAID    string    `json:"orgAid,omitempty"`
	SpaceName string    `json:"spaceName,omitempty"`
	CreatedAt time.Time `json:"createdAt,omitempty"`
	Error     string    `json:"error,omitempty"`
}

// CreatePrivateRequest represents a request to create a private space
type CreatePrivateRequest struct {
	UserAID  string `json:"userAid"`
	Mnemonic string `json:"mnemonic,omitempty"`
}

// CreatePrivateResponse represents the response for private space creation
type CreatePrivateResponse struct {
	Success bool   `json:"success"`
	SpaceID string `json:"spaceId,omitempty"`
	Created bool   `json:"created,omitempty"` // false if space already existed
	Error   string `json:"error,omitempty"`
}

// InviteRequest represents a request to invite a user to the community space
type InviteRequest struct {
	RecipientAID   string `json:"recipientAid"`
	CredentialSAID string `json:"credentialSaid"`
	Schema         string `json:"schema"`
}

// InviteResponse represents the response for space invitation
type InviteResponse struct {
	Success           bool   `json:"success"`
	CommunitySpaceID  string `json:"communitySpaceId,omitempty"`
	InviteKey         string `json:"inviteKey,omitempty"`         // base64-encoded community invite private key
	ReadOnlyInviteKey string `json:"readOnlyInviteKey,omitempty"` // base64-encoded community-readonly invite key
	ReadOnlySpaceID   string `json:"readOnlySpaceId,omitempty"`   // community-readonly space ID
	Error             string `json:"error,omitempty"`
}

// GetUserSpacesResponse represents the response for getting a user's spaces
type GetUserSpacesResponse struct {
	PrivateSpace           *SpaceInfo `json:"privateSpace,omitempty"`
	CommunitySpace         *SpaceInfo `json:"communitySpace,omitempty"`
	CommunityReadOnlySpace *SpaceInfo `json:"communityReadOnlySpace,omitempty"`
	AdminSpace             *SpaceInfo `json:"adminSpace,omitempty"`
}

// SpaceInfo represents summary info for a single space
type SpaceInfo struct {
	SpaceID       string    `json:"spaceId"`
	SpaceName     string    `json:"spaceName"`
	CreatedAt     time.Time `json:"createdAt"`
	KeysAvailable bool      `json:"keysAvailable"`
	// SpaceAccess is "ok" once the local account can read the space, or
	// "pending" while an adopted space still waits for its read key to arrive
	// via ACL state (a linked/recovered device before sync completes). Empty
	// for spaces with no local keys yet.
	SpaceAccess string `json:"spaceAccess,omitempty"`
}

// spaceAccessProbeTimeout bounds the per-space read-key probe in
// HandleGetUserSpaces so a not-yet-synced space cannot stall the response.
// Package var so tests can shrink it.
var spaceAccessProbeTimeout = 3 * time.Second

// spaceAccessState returns the read-key access state for an adopted space,
// bounded by spaceAccessProbeTimeout.
func (h *SpacesHandler) spaceAccessState(ctx context.Context, spaceID string) string {
	accCtx, cancel := context.WithTimeout(ctx, spaceAccessProbeTimeout)
	defer cancel()
	if h.spaceManager.SpaceReadKeyReady(accCtx, spaceID) {
		return anysync.SpaceAccessOK
	}
	return anysync.SpaceAccessPending
}

// HandleGetUserSpaces handles GET /api/v1/spaces/user?aid=<prefix>
// In per-user mode, the ?aid= query param is optional; falls back to local identity.
func (h *SpacesHandler) HandleGetUserSpaces(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{
			"error": "Method not allowed",
		})
		return
	}

	aid := r.URL.Query().Get("aid")
	if aid == "" && h.userIdentity != nil {
		aid = h.userIdentity.GetAID()
	}
	if aid == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "Identity not configured",
		})
		return
	}

	ctx := r.Context()
	resp := GetUserSpacesResponse{}

	// Look up the user's private space
	if privateSpace, err := h.spaceStore.GetUserSpace(ctx, aid); err == nil && privateSpace != nil {
		info := &SpaceInfo{
			SpaceID:   privateSpace.SpaceID,
			SpaceName: privateSpace.SpaceName,
			CreatedAt: privateSpace.CreatedAt,
		}
		// Check if keys are available on disk
		client := h.spaceManager.GetClient()
		if client != nil {
			if _, keyErr := anysync.LoadSpaceKeySet(client.GetDataDir(), privateSpace.SpaceID); keyErr == nil {
				info.KeysAvailable = true
			}
		}
		if info.KeysAvailable {
			info.SpaceAccess = h.spaceAccessState(ctx, privateSpace.SpaceID)
		}
		resp.PrivateSpace = info
	}

	// Look up the community space (shared by all users)
	if communitySpace, err := h.spaceManager.GetCommunitySpace(ctx); err == nil && communitySpace != nil {
		info := &SpaceInfo{
			SpaceID:   communitySpace.SpaceID,
			SpaceName: communitySpace.SpaceName,
			CreatedAt: communitySpace.CreatedAt,
		}
		client := h.spaceManager.GetClient()
		if client != nil {
			if _, keyErr := anysync.LoadSpaceKeySet(client.GetDataDir(), communitySpace.SpaceID); keyErr == nil {
				info.KeysAvailable = true
			}
		}
		if info.KeysAvailable {
			info.SpaceAccess = h.spaceAccessState(ctx, communitySpace.SpaceID)
		}
		resp.CommunitySpace = info
	}

	// Look up community read-only space
	if roSpaceID := h.spaceManager.GetCommunityReadOnlySpaceID(); roSpaceID != "" {
		info := &SpaceInfo{
			SpaceID:   roSpaceID,
			SpaceName: "Community Read-Only",
		}
		client := h.spaceManager.GetClient()
		if client != nil {
			if _, keyErr := anysync.LoadSpaceKeySet(client.GetDataDir(), roSpaceID); keyErr == nil {
				info.KeysAvailable = true
			}
		}
		if info.KeysAvailable {
			info.SpaceAccess = h.spaceAccessState(ctx, roSpaceID)
		}
		resp.CommunityReadOnlySpace = info
	}

	// Look up admin space
	if adminSpaceID := h.spaceManager.GetAdminSpaceID(); adminSpaceID != "" {
		info := &SpaceInfo{
			SpaceID:   adminSpaceID,
			SpaceName: "Admin",
		}
		client := h.spaceManager.GetClient()
		if client != nil {
			if _, keyErr := anysync.LoadSpaceKeySet(client.GetDataDir(), adminSpaceID); keyErr == nil {
				info.KeysAvailable = true
			}
		}
		if info.KeysAvailable {
			info.SpaceAccess = h.spaceAccessState(ctx, adminSpaceID)
		}
		resp.AdminSpace = info
	}

	writeJSON(w, http.StatusOK, resp)
}

// HandleCreateCommunity handles POST /api/v1/spaces/community
func (h *SpacesHandler) HandleCreateCommunity(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, CreateCommunityResponse{
			Success: false,
			Error:   "Method not allowed",
		})
		return
	}

	var req CreateCommunityRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, CreateCommunityResponse{
			Success: false,
			Error:   fmt.Sprintf("invalid request: %v", err),
		})
		return
	}

	if req.OrgAID == "" {
		writeJSON(w, http.StatusBadRequest, CreateCommunityResponse{
			Success: false,
			Error:   "orgAid is required",
		})
		return
	}

	// Check if community space already exists
	existingSpace, err := h.spaceManager.GetCommunitySpace(r.Context())
	if err == nil && existingSpace != nil {
		// Verify the space still exists on the network (e.g. after any-sync restart).
		// MakeSpaceShareable talks to the coordinator — if it fails the space is gone.
		client := h.spaceManager.GetClient()
		spaceValid := false
		if client != nil {
			if verifyErr := client.MakeSpaceShareable(r.Context(), existingSpace.SpaceID); verifyErr == nil {
				spaceValid = true
			} else {
				log.Printf("[CreateCommunity] Cached space %s no longer valid: %v — will recreate\n", existingSpace.SpaceID, verifyErr)
			}
		}
		// A space that still resolves on the coordinator is only reusable if the
		// CURRENT account identity is actually in its ACL. When a fresh admin
		// identity re-adopts a previous attempt's cached community space (e.g. an
		// e2e org-setup retry where data-test/ was not wiped, issue #290), the new
		// admin is absent from that ACL and holds no read key — handing the cached
		// space back produces unreadable trees and a storm of 500s. Recreate a
		// fresh space instead. We only demote on a DEFINITIVE "not in ACL" answer:
		// a lookup error (ACL not yet synced) is left as-is so a legitimate admin
		// restart never orphans its real space behind a duplicate. The check
		// only runs when a mnemonic is configured: without one GetSigningKey is
		// the random device key (never in any ACL) and recreation below would
		// 409 anyway, so demoting would only wipe the runtime space IDs.
		if spaceValid && client != nil && h.userIdentity != nil && h.userIdentity.GetMnemonic() != "" {
			if signingKey := client.GetSigningKey(); signingKey != nil {
				if perms, permErr := h.spaceManager.ACLManager().GetPermissions(
					r.Context(), existingSpace.SpaceID, signingKey.GetPublic(),
				); permErr == nil && perms.NoPermissions() {
					log.Printf("[CreateCommunity] Cached space %s exists but current identity is not in its ACL — recreating fresh\n", existingSpace.SpaceID)
					spaceValid = false
				}
			}
		}
		if spaceValid {
			// The community space is reusable — but the read-only and admin spaces
			// must be verified independently before we hand their IDs back. Handing
			// back an unverified read-only ID is exactly the #539 defect: a phantom,
			// never-propagated read-only space strands contributions/role lookups.
			roID := h.spaceManager.GetCommunityReadOnlySpaceID()
			adminID := h.spaceManager.GetAdminSpaceID()
			roValid := roID != "" && client != nil && client.SpaceExists(r.Context(), roID)
			adminValid := adminID != "" && client != nil && client.SpaceExists(r.Context(), adminID)

			// Recreating a dead sub-space needs the mnemonic (to re-derive its keys).
			// Without one we cannot recreate, so short-circuit and hand back only the
			// IDs that verified reachable — never a phantom (criterion: no blind RO).
			canRecreate := h.userIdentity != nil && h.userIdentity.GetMnemonic() != ""

			if (roValid && adminValid) || !canRecreate {
				verifiedRO := ""
				if roValid {
					verifiedRO = roID
				}
				verifiedAdmin := ""
				if adminValid {
					verifiedAdmin = adminID
				}
				writeJSON(w, http.StatusOK, CreateCommunityResponse{
					Success:          true,
					CommunitySpaceID: existingSpace.SpaceID,
					ReadOnlySpaceID:  verifiedRO,
					AdminSpaceID:     verifiedAdmin,
					SpaceID:          existingSpace.SpaceID, // backward compat
				})
				return
			}

			// A sub-space is missing/unreachable and we can recreate it: clear only
			// the dead sub-space IDs and fall through so the convention recreates
			// them while the still-valid community space is reused untouched.
			if !roValid {
				log.Printf("[CreateCommunity] Read-only space %q missing/unreachable — will recreate while keeping community space %s\n", roID, existingSpace.SpaceID)
				h.spaceManager.SetCommunityReadOnlySpaceID("")
			}
			if !adminValid {
				h.spaceManager.SetAdminSpaceID("")
			}
			// Keep the still-valid community space ID so it is reused, not reminted.
		} else {
			// Clear stale cached IDs so we fall through to full recreation
			h.spaceManager.SetCommunitySpaceID("")
			h.spaceManager.SetCommunityReadOnlySpaceID("")
			h.spaceManager.SetAdminSpaceID("")
		}
	}

	// Create new community space via any-sync client using mnemonic-derived keys.
	// The admin's identity must be set first (POST /api/v1/identity/set) so we
	// can derive deterministic keys from the stored mnemonic. This makes the admin
	// the recoverable owner of the community space.
	ctx := r.Context()
	client := h.spaceManager.GetClient()
	if client == nil {
		writeJSON(w, http.StatusServiceUnavailable, CreateCommunityResponse{
			Success: false,
			Error:   "any-sync client not available",
		})
		return
	}

	// Derive community space keys from stored mnemonic (index 1; index 0 = private space)
	mnemonic := ""
	if h.userIdentity != nil {
		mnemonic = h.userIdentity.GetMnemonic()
	}
	if mnemonic == "" {
		writeJSON(w, http.StatusConflict, CreateCommunityResponse{
			Success: false,
			Error:   "identity must be configured before creating community space (call POST /api/v1/identity/set first)",
		})
		return
	}

	// Create the community's three any-sync spaces via the shared convention
	// package (issue #530): keys derived at indexes 1/2/3, the ACL owner pinned
	// to the client's account identity, each space made shareable. The backend's
	// SDKClient satisfies the package's SpaceCreator port, so this is the same
	// code IDSS founding runs — the convention can never drift. Store persistence
	// and profile seeding stay here (app concerns the package does not carry).
	// Thread the currently-known space IDs through so the convention reuses any
	// that still resolve on the network instead of minting fresh CIDs and
	// overwriting working IDs (issue #539). Anything cleared above (a dead
	// sub-space, or all three when the community space was re-adopted) comes
	// through empty and is recreated.
	existingSpaces := &communityspace.CommunitySpaces{
		CommunitySpaceID:         h.spaceManager.GetCommunitySpaceID(),
		CommunityReadOnlySpaceID: h.spaceManager.GetCommunityReadOnlySpaceID(),
		AdminSpaceID:             h.spaceManager.GetAdminSpaceID(),
	}
	communitySpaces, err := communityspace.CreateCommunitySpaces(ctx, client, mnemonic, req.OrgAID, existingSpaces)
	// A space is "reused" when the convention handed back the same ID we passed
	// in — meaning it still resolved and was not recreated. Reused spaces already
	// hold their seeded objects, so re-seeding them would duplicate type defs and
	// profiles; only freshly-created spaces are seeded below.
	communityReused := existingSpaces.CommunitySpaceID != "" && communitySpaces.CommunitySpaceID == existingSpaces.CommunitySpaceID
	readOnlyReused := existingSpaces.CommunityReadOnlySpaceID != "" && communitySpaces.CommunityReadOnlySpaceID == existingSpaces.CommunityReadOnlySpaceID
	if err != nil && communitySpaces.CommunitySpaceID == "" {
		// The community space itself failed — fatal, as before.
		writeJSON(w, http.StatusInternalServerError, CreateCommunityResponse{
			Success: false,
			Error:   fmt.Sprintf("failed to create community space: %v", err),
		})
		return
	}
	if err != nil {
		// The community space was created but a later space failed; the read-only
		// and admin spaces were best-effort before too, so log and continue.
		log.Printf("Warning: community sub-space creation incomplete: %v\n", err)
	}

	now := time.Now().UTC()

	// Save space record to local store
	space := &anysync.Space{
		SpaceID:   communitySpaces.CommunitySpaceID,
		OwnerAID:  req.OrgAID,
		SpaceType: anysync.SpaceTypeCommunity,
		SpaceName: req.OrgName + " Community",
		CreatedAt: now,
		LastSync:  now,
	}

	if err := h.spaceStore.SaveSpace(ctx, space); err != nil {
		// Log but don't fail - space was created in any-sync
		log.Printf("Warning: failed to save community space record: %v\n", err)
	}

	// Update space manager with the new community space ID
	h.spaceManager.SetCommunitySpaceID(communitySpaces.CommunitySpaceID)

	// If no pre-uploaded avatar fileRef but base64 data is available, upload now.
	// Use a separate context so the avatar retry loop doesn't consume the
	// request's timeout budget (the frontend has a 15s AbortSignal).
	if req.AdminAvatar == "" && req.AdminAvatarData != "" {
		avatarCtx, avatarCancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer avatarCancel()
		if fileRef, uploadErr := uploadBase64Avatar(avatarCtx, h.fileManager, communitySpaces.CommunitySpaceID, client.GetSigningKey(), req.AdminAvatarData, req.AdminAvatarMimeType); uploadErr != nil {
			log.Printf("Warning: failed to upload base64 admin avatar: %v\n", uploadErr)
		} else {
			req.AdminAvatar = fileRef
			log.Printf("[CreateCommunity] Uploaded base64 admin avatar, fileRef: %s\n", fileRef)
		}
	}

	// Collect seeded objects across all spaces
	var allObjects []CreatedObject

	// Seed community space with type definition + admin SharedProfile. Skip when
	// the community space was reused — it already carries its seeded objects, and
	// re-seeding would duplicate the type def and admin profile (issue #539).
	if req.AdminAID != "" && !communityReused {
		// Seed the community SharedProfile schema, constraining
		// participationInterests to the org's kit vocabulary when supplied (#301)
		// so writes are validated and the frontend offers exactly these options.
		sharedDef := types.SharedProfileType()
		types.SetParticipationInterestsEnum(sharedDef, req.ParticipationInterests)
		communityObjects, seedErr := h.seedSpace(ctx, communitySpaces.CommunitySpaceID, sharedDef, map[string]interface{}{
			"aid":         req.AdminAID,
			"displayName": req.AdminName,
			// The founder is an approved member — seed the SharedProfile's
			// required `status` so the profile is schema-complete and a later
			// full-replace write (e.g. the name backfill, #903) is not rejected
			// for a missing required field.
			"status":       "approved",
			"bio":          "",
			"publicEmail":  req.AdminEmail,
			"avatar":       req.AdminAvatar,
			"lastActiveAt": time.Now().UTC().Format(time.RFC3339),
			"createdAt":    time.Now().UTC().Format(time.RFC3339),
			"updatedAt":    time.Now().UTC().Format(time.RFC3339),
			// Stamp the live SharedProfile schema version (#302) rather than a
			// hardcoded 1, so the seeded admin profile is never born stale.
			"typeVersion": types.SharedProfileType().Version,
		}, fmt.Sprintf("SharedProfile-%s", req.AdminAID))
		if seedErr != nil {
			log.Printf("Warning: failed to seed community space: %v\n", seedErr)
		} else {
			allObjects = append(allObjects, communityObjects...)
		}
	}

	// Persist and seed the community read-only space (created above at index 2).
	if roSpaceID := communitySpaces.CommunityReadOnlySpaceID; roSpaceID != "" {
		roSpace := &anysync.Space{
			SpaceID:   roSpaceID,
			OwnerAID:  req.OrgAID,
			SpaceType: anysync.SpaceTypeCommunityReadOnly,
			SpaceName: req.OrgName + " Community (Read-Only)",
			CreatedAt: now,
			LastSync:  now,
		}
		if err := h.spaceStore.SaveSpace(ctx, roSpace); err != nil {
			log.Printf("Warning: failed to save community-readonly space record: %v\n", err)
		}
		h.spaceManager.SetCommunityReadOnlySpaceID(roSpaceID)
		if h.userIdentity != nil {
			if err := h.userIdentity.SetCommunityReadOnlySpaceID(roSpaceID); err != nil {
				log.Printf("Warning: failed to persist community-readonly space ID: %v\n", err)
			}
		}

		// Seed readonly space with CommunityProfile type def + admin's CommunityProfile.
		// Skip when the read-only space was reused (it already holds these objects);
		// a freshly recreated read-only space is seeded so role lookups resolve.
		if req.AdminAID != "" && !readOnlyReused {
			nowStr := now.Format(time.RFC3339)
			roObjects, seedErr := h.seedSpace(ctx, roSpaceID, types.CommunityProfileType(), map[string]interface{}{
				"userAID":      req.AdminAID,
				"credential":   req.CredentialSAID,
				"role":         "Founding Member",
				"memberSince":  nowStr,
				"lastActiveAt": nowStr,
				"credentials":  []string{req.CredentialSAID},
				"permissions":  []string{"participate", "vote", "propose"},
			}, fmt.Sprintf("CommunityProfile-%s", req.AdminAID))
			if seedErr != nil {
				log.Printf("Warning: failed to seed community-readonly space: %v\n", seedErr)
			} else {
				allObjects = append(allObjects, roObjects...)
			}

			// Seed readonly space with OrgProfile type def + Matou OrgProfile
			orgProfileObjects, orgSeedErr := h.seedSpace(ctx, roSpaceID, types.OrgProfileType(), map[string]interface{}{
				"communityName": req.OrgName,
				"contactEmail":  req.AdminEmail,
				"logo":          req.AdminAvatar,
				"createdAt":     nowStr,
			}, fmt.Sprintf("OrgProfile-%s", req.OrgAID))
			if orgSeedErr != nil {
				log.Printf("Warning: failed to seed OrgProfile: %v\n", orgSeedErr)
			} else {
				allObjects = append(allObjects, orgProfileObjects...)
			}
		}
	}

	// Persist the admin space (created above at index 3).
	if adminSpaceID := communitySpaces.AdminSpaceID; adminSpaceID != "" {
		adminSpace := &anysync.Space{
			SpaceID:   adminSpaceID,
			OwnerAID:  req.OrgAID,
			SpaceType: anysync.SpaceTypeAdmin,
			SpaceName: req.OrgName + " Admin",
			CreatedAt: now,
			LastSync:  now,
		}
		if err := h.spaceStore.SaveSpace(ctx, adminSpace); err != nil {
			log.Printf("Warning: failed to save admin space record: %v\n", err)
		}
		h.spaceManager.SetAdminSpaceID(adminSpaceID)
		if h.userIdentity != nil {
			if err := h.userIdentity.SetAdminSpaceID(adminSpaceID); err != nil {
				log.Printf("Warning: failed to persist admin space ID: %v\n", err)
			}
		}
	}

	writeJSON(w, http.StatusOK, CreateCommunityResponse{
		Success:          true,
		CommunitySpaceID: communitySpaces.CommunitySpaceID,
		ReadOnlySpaceID:  h.spaceManager.GetCommunityReadOnlySpaceID(),
		AdminSpaceID:     h.spaceManager.GetAdminSpaceID(),
		Objects:          allObjects,
		SpaceID:          communitySpaces.CommunitySpaceID, // backward compat
	})
}

// seedSpace writes a type definition and an initial profile object into a space's ObjectTree.
func (h *SpacesHandler) seedSpace(ctx context.Context, spaceID string, typeDef *types.TypeDefinition, profileData map[string]interface{}, profileObjectID string) ([]CreatedObject, error) {
	client := h.spaceManager.GetClient()
	if client == nil {
		return nil, fmt.Errorf("any-sync client not available")
	}

	keys, err := anysync.LoadOrCreateSpaceKeySet(client.GetDataDir(), spaceID, client.GetSigningKey())
	if err != nil {
		return nil, fmt.Errorf("failed to load space keys for %s: %w", spaceID, err)
	}

	objMgr := h.spaceManager.ObjectTreeManager()
	var objects []CreatedObject

	// 1. Write type definition
	typeDefBytes, err := json.Marshal(typeDef)
	if err != nil {
		return nil, fmt.Errorf("failed to marshal type definition: %w", err)
	}
	typeDefID := fmt.Sprintf("typedef-%s-%d", typeDef.Name, time.Now().UnixMilli())
	typePayload := &anysync.ObjectPayload{
		ID:        typeDefID,
		Type:      "type_definition",
		Data:      typeDefBytes,
		Timestamp: time.Now().Unix(),
		Version:   1,
	}
	headID, err := objMgr.AddObject(ctx, spaceID, typePayload, keys.SigningKey)
	if err != nil {
		log.Printf("Warning: failed to write type definition %s to space %s: %v\n", typeDef.Name, spaceID, err)
	} else {
		objects = append(objects, CreatedObject{SpaceID: spaceID, ObjectID: typeDefID, HeadID: headID, Type: "type_definition"})
	}

	// 2. Write profile object
	profileBytes, err := json.Marshal(profileData)
	if err != nil {
		return objects, fmt.Errorf("failed to marshal profile data: %w", err)
	}
	profilePayload := &anysync.ObjectPayload{
		ID:        profileObjectID,
		Type:      typeDef.Name,
		Data:      profileBytes,
		Timestamp: time.Now().Unix(),
		Version:   1,
	}
	headID2, err := objMgr.AddObject(ctx, spaceID, profilePayload, keys.SigningKey)
	if err != nil {
		log.Printf("Warning: failed to write %s to space %s: %v\n", typeDef.Name, spaceID, err)
	} else {
		objects = append(objects, CreatedObject{SpaceID: spaceID, ObjectID: profileObjectID, HeadID: headID2, Type: typeDef.Name})
	}

	return objects, nil
}

// HandleGetCommunity handles GET /api/v1/spaces/community
func (h *SpacesHandler) HandleGetCommunity(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, GetCommunityResponse{
			Error: "Method not allowed",
		})
		return
	}

	space, err := h.spaceManager.GetCommunitySpace(r.Context())
	if err != nil {
		writeJSON(w, http.StatusNotFound, GetCommunityResponse{
			Error: "community space not configured",
		})
		return
	}

	writeJSON(w, http.StatusOK, GetCommunityResponse{
		SpaceID:   space.SpaceID,
		OrgAID:    space.OwnerAID,
		SpaceName: space.SpaceName,
		CreatedAt: space.CreatedAt,
	})
}

// HandleCreatePrivate handles POST /api/v1/spaces/private
func (h *SpacesHandler) HandleCreatePrivate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, CreatePrivateResponse{
			Success: false,
			Error:   "Method not allowed",
		})
		return
	}

	var req CreatePrivateRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, CreatePrivateResponse{
			Success: false,
			Error:   fmt.Sprintf("invalid request: %v", err),
		})
		return
	}

	// In per-user mode, use local identity as fallback
	if req.UserAID == "" && h.userIdentity != nil {
		req.UserAID = h.userIdentity.GetAID()
	}
	if req.UserAID == "" {
		writeJSON(w, http.StatusBadRequest, CreatePrivateResponse{
			Success: false,
			Error:   "userAid is required (or set identity first)",
		})
		return
	}

	ctx := r.Context()

	// Check if space already exists
	existingSpace, err := h.spaceStore.GetUserSpace(ctx, req.UserAID)
	if err == nil && existingSpace != nil {
		// Even if space exists, persist the sign key (ACL identity) if a mnemonic
		// is provided (handles upgrades where it wasn't stored on initial creation)
		if req.Mnemonic != "" {
			if client := h.spaceManager.GetClient(); client != nil {
				if signKey, signErr := anysync.DeriveKeyFromMnemonic(req.Mnemonic, 0); signErr == nil {
					_ = anysync.PersistUserSignKey(client.GetDataDir(), req.UserAID, signKey)
				}
			}
		}
		writeJSON(w, http.StatusOK, CreatePrivateResponse{
			Success: true,
			SpaceID: existingSpace.SpaceID,
			Created: false,
		})
		return
	}

	// Create new private space — use mnemonic-derived keys if provided
	if req.Mnemonic != "" {
		if err := anysync.ValidateMnemonic(req.Mnemonic); err != nil {
			writeJSON(w, http.StatusBadRequest, CreatePrivateResponse{
				Success: false,
				Error:   fmt.Sprintf("invalid mnemonic: %v", err),
			})
			return
		}

		keys, err := anysync.DeriveSpaceKeySet(req.Mnemonic, 0)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, CreatePrivateResponse{
				Success: false,
				Error:   fmt.Sprintf("failed to derive space keys: %v", err),
			})
			return
		}

		client := h.spaceManager.GetClient()
		if client == nil {
			writeJSON(w, http.StatusServiceUnavailable, CreatePrivateResponse{
				Success: false,
				Error:   "any-sync client not available",
			})
			return
		}

		// Bind the space signing key to the SDK client's account (peer) signing
		// key, mirroring the community / read-only / admin sites. any-sync derives
		// the owner read key for a derived ACL root only when
		// AclState.pubKey.Equals(root.Identity); the derived id must be computed
		// from the account key. Today the two are equal by index arithmetic — this
		// makes the invariant explicit so it survives a refactor.
		if sk := client.GetSigningKey(); sk != nil {
			keys.SigningKey = sk
		}

		// Derive and persist user's sign key (ACL identity) for future operations (e.g. JoinWithInvite)
		signKey, signErr := anysync.DeriveKeyFromMnemonic(req.Mnemonic, 0)
		if signErr != nil {
			log.Printf("Warning: failed to derive sign key: %v\n", signErr)
		} else {
			if persistErr := anysync.PersistUserSignKey(client.GetDataDir(), req.UserAID, signKey); persistErr != nil {
				log.Printf("Warning: failed to persist sign key: %v\n", persistErr)
			}
		}

		// Create AT the derived id so identity/set (recovery / link) on another
		// device can find this space again — a CreateSpaceWithKeys id embeds a
		// timestamp and is unrecoverable (#506 defect C, #508).
		result, err := client.DeriveSpaceWithKeys(ctx, req.UserAID, anysync.SpaceTypePrivate, keys)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, CreatePrivateResponse{
				Success: false,
				Error:   fmt.Sprintf("failed to create private space: %v", err),
			})
			return
		}

		space := &anysync.Space{
			SpaceID:   result.SpaceID,
			OwnerAID:  req.UserAID,
			SpaceType: anysync.SpaceTypePrivate,
			SpaceName: fmt.Sprintf("Private Space - %s", truncateAID(req.UserAID)),
			CreatedAt: result.CreatedAt,
			LastSync:  result.CreatedAt,
		}

		if err := h.spaceStore.SaveSpace(ctx, space); err != nil {
			log.Printf("Warning: failed to save private space record: %v\n", err)
		}

		writeJSON(w, http.StatusOK, CreatePrivateResponse{
			Success: true,
			SpaceID: space.SpaceID,
			Created: true,
		})
		return
	}

	// No mnemonic: refuse rather than mint a random-key private space. A
	// SpaceManager.CreatePrivateSpace space lands at a timestamped id with a
	// random read key, so no other device (recovery / link) can ever recompute
	// or decrypt it — it is unrecoverable by construction (#506 defect C, #508,
	// #528). The private space must be created from the mnemonic-derived keys.
	writeJSON(w, http.StatusBadRequest, CreatePrivateResponse{
		Success: false,
		Error:   "mnemonic is required to create a recoverable private space",
	})
}

// HandleInvite handles POST /api/v1/spaces/community/invite
func (h *SpacesHandler) HandleInvite(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, InviteResponse{
			Success: false,
			Error:   "Method not allowed",
		})
		return
	}

	var req InviteRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, InviteResponse{
			Success: false,
			Error:   fmt.Sprintf("invalid request: %v", err),
		})
		return
	}

	if req.RecipientAID == "" {
		writeJSON(w, http.StatusBadRequest, InviteResponse{
			Success: false,
			Error:   "recipientAid is required",
		})
		return
	}

	if req.CredentialSAID == "" {
		writeJSON(w, http.StatusBadRequest, InviteResponse{
			Success: false,
			Error:   "credentialSaid is required",
		})
		return
	}

	// Validate that it's a membership credential
	if req.Schema != "" && req.Schema != "EMatouMembershipSchemaV1" {
		writeJSON(w, http.StatusBadRequest, InviteResponse{
			Success: false,
			Error:   "only membership credentials can grant community access",
		})
		return
	}

	ctx := r.Context()

	// Get community space
	communitySpace, err := h.spaceManager.GetCommunitySpace(ctx)
	if err != nil {
		writeJSON(w, http.StatusConflict, InviteResponse{
			Success: false,
			Error:   "community space not configured",
		})
		return
	}

	// Ensure the space is shareable on the coordinator (idempotent; needed
	// after SDK reinit because the new client connection doesn't carry the
	// previous registration).
	client := h.spaceManager.GetClient()
	if client != nil {
		if err := client.MakeSpaceShareable(ctx, communitySpace.SpaceID); err != nil {
			log.Printf("[Invite] Warning: MakeSpaceShareable: %v\n", err)
		}
	}

	// Generate a fresh invite key via the ACL manager
	aclMgr := h.spaceManager.ACLManager()
	inviteKey, err := aclMgr.CreateOpenInvite(ctx, communitySpace.SpaceID, list.AclPermissionsWriter)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, InviteResponse{
			Success: false,
			Error:   fmt.Sprintf("failed to create invite: %v", err),
		})
		return
	}

	// Marshal invite private key to bytes and base64-encode
	inviteKeyBytes, err := inviteKey.Marshall()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, InviteResponse{
			Success: false,
			Error:   fmt.Sprintf("failed to marshal invite key: %v", err),
		})
		return
	}

	resp := InviteResponse{
		Success:          true,
		CommunitySpaceID: communitySpace.SpaceID,
		InviteKey:        base64.StdEncoding.EncodeToString(inviteKeyBytes),
	}

	// Also generate a community-readonly invite key (Reader permissions)
	roSpaceID := h.spaceManager.GetCommunityReadOnlySpaceID()
	if roSpaceID != "" {
		// Ensure readonly space is also shareable (same SDK reinit issue as community space)
		if client != nil {
			if err := client.MakeSpaceShareable(ctx, roSpaceID); err != nil {
				log.Printf("[Invite] Warning: MakeSpaceShareable (readonly): %v\n", err)
			}
		}
		roInviteKey, roErr := aclMgr.CreateOpenInvite(ctx, roSpaceID, list.AclPermissionsReader)
		if roErr != nil {
			log.Printf("Warning: failed to create community-readonly invite: %v\n", roErr)
		} else {
			roKeyBytes, roMarshalErr := roInviteKey.Marshall()
			if roMarshalErr == nil {
				resp.ReadOnlyInviteKey = base64.StdEncoding.EncodeToString(roKeyBytes)
				resp.ReadOnlySpaceID = roSpaceID
			}
		}
	}

	writeJSON(w, http.StatusOK, resp)
}

// JoinCommunityRequest represents a request to join the community space
type JoinCommunityRequest struct {
	UserAID           string `json:"userAid"`
	InviteKey         string `json:"inviteKey"`                   // base64-encoded invite private key
	SpaceID           string `json:"spaceId,omitempty"`           // community space ID (fallback if not configured locally)
	ReadOnlyInviteKey string `json:"readOnlyInviteKey,omitempty"` // base64-encoded community-readonly invite key
	ReadOnlySpaceID   string `json:"readOnlySpaceId,omitempty"`   // community-readonly space ID
}

// JoinCommunityResponse represents the response for community join
type JoinCommunityResponse struct {
	Success bool   `json:"success"`
	SpaceID string `json:"spaceId,omitempty"`
	Error   string `json:"error,omitempty"`
}

// HandleJoinCommunity handles POST /api/v1/spaces/community/join
func (h *SpacesHandler) HandleJoinCommunity(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, JoinCommunityResponse{
			Success: false,
			Error:   "Method not allowed",
		})
		return
	}

	var req JoinCommunityRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, JoinCommunityResponse{
			Success: false,
			Error:   fmt.Sprintf("invalid request: %v", err),
		})
		return
	}

	if req.UserAID == "" || req.InviteKey == "" {
		writeJSON(w, http.StatusBadRequest, JoinCommunityResponse{
			Success: false,
			Error:   "userAid and inviteKey are required",
		})
		return
	}

	ctx := r.Context()

	// Get community space ID
	communitySpace, err := h.spaceManager.GetCommunitySpace(ctx)
	if err != nil && req.SpaceID != "" {
		// Space not configured locally — use the provided ID from the invite
		h.spaceManager.SetCommunitySpaceID(req.SpaceID)
		communitySpace, err = h.spaceManager.GetCommunitySpace(ctx)
	}
	if err != nil {
		writeJSON(w, http.StatusConflict, JoinCommunityResponse{
			Success: false,
			Error:   "community space not configured",
		})
		return
	}

	// Decode invite key from base64
	inviteKeyBytes, err := base64.StdEncoding.DecodeString(req.InviteKey)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, JoinCommunityResponse{
			Success: false,
			Error:   "invalid invite key encoding",
		})
		return
	}

	invitePrivKey, err := crypto.UnmarshalEd25519PrivateKeyProto(inviteKeyBytes)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, JoinCommunityResponse{
			Success: false,
			Error:   fmt.Sprintf("invalid invite key: %v", err),
		})
		return
	}

	// In per-user mode the SDK client already has the user's sign key
	// (set via HandleSetIdentity → Reinitialize), so we use it directly.
	client := h.spaceManager.GetClient()
	if client == nil {
		writeJSON(w, http.StatusServiceUnavailable, JoinCommunityResponse{
			Success: false,
			Error:   "any-sync client not available",
		})
		return
	}

	// Ensure the space is shareable on the coordinator (required before join)
	if err := client.MakeSpaceShareable(ctx, communitySpace.SpaceID); err != nil {
		log.Printf("[JoinCommunity] Warning: MakeSpaceShareable: %v\n", err)
	}

	aclMgr := h.spaceManager.ACLManager()
	metadata := []byte(fmt.Sprintf(`{"aid":"%s","joinedAt":"%s"}`, req.UserAID, time.Now().UTC().Format(time.RFC3339)))

	if err := aclMgr.JoinWithInvite(ctx, communitySpace.SpaceID, invitePrivKey, metadata); err != nil {
		writeJSON(w, http.StatusInternalServerError, JoinCommunityResponse{
			Success: false,
			Error:   fmt.Sprintf("failed to join community: %v", err),
		})
		return
	}

	// Persist space keys IMMEDIATELY after JoinWithInvite succeeds, before
	// WaitForSync. If WaitForSync stalls or the request is cancelled, the
	// joiner is still authorized in the ACL but without the key file every
	// subsequent write returns 500. Writing keys first guarantees the
	// user can write the moment they're recognized.
	dataDir := client.GetDataDir()
	communityKeys, err := anysync.GenerateSpaceKeySet()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, JoinCommunityResponse{
			Success: false,
			Error:   fmt.Sprintf("failed to generate community space keys: %v", err),
		})
		return
	}
	// Use the sign key (ACL identity) as the signing key so ObjectTree writes are
	// authorized by the ACL (which registered this identity during JoinWithInvite).
	communityKeys.SigningKey = client.GetSigningKey()
	if err := anysync.PersistSpaceKeySet(dataDir, communitySpace.SpaceID, communityKeys); err != nil {
		writeJSON(w, http.StatusInternalServerError, JoinCommunityResponse{
			Success: false,
			Error:   fmt.Sprintf("failed to persist community space keys: %v", err),
		})
		return
	}
	log.Printf("[JoinCommunity] Generated and persisted space keys for community space %s\n", communitySpace.SpaceID)

	// Wait for initial sync to complete so member sees existing data
	if treeMgr := h.spaceManager.TreeManager(); treeMgr != nil {
		if err := treeMgr.WaitForSync(ctx, communitySpace.SpaceID, 1, 30*time.Second); err != nil {
			log.Printf("[JoinCommunity] WaitForSync warning for space %s: %v\n", communitySpace.SpaceID, err)
			// Don't fail — data will arrive via next HeadSync cycle
		}
	}

	// Also join community-readonly space if invite key is provided
	log.Printf("[JoinCommunity] readOnly check: key=%v spaceID=%q", req.ReadOnlyInviteKey != "", req.ReadOnlySpaceID)
	if req.ReadOnlyInviteKey != "" && req.ReadOnlySpaceID != "" {
		roKeyBytes, roErr := base64.StdEncoding.DecodeString(req.ReadOnlyInviteKey)
		if roErr != nil {
			log.Printf("[JoinCommunity] readOnly base64 decode error: %v", roErr)
		} else {
			roPrivKey, roUnmarshalErr := crypto.UnmarshalEd25519PrivateKeyProto(roKeyBytes)
			if roUnmarshalErr != nil {
				log.Printf("[JoinCommunity] readOnly key unmarshal error: %v", roUnmarshalErr)
			} else {
				if joinErr := aclMgr.JoinWithInvite(ctx, req.ReadOnlySpaceID, roPrivKey, metadata); joinErr != nil {
					log.Printf("[JoinCommunity] WARNING: failed to join community-readonly space: %v", joinErr)
				} else {
					h.spaceManager.SetCommunityReadOnlySpaceID(req.ReadOnlySpaceID)
					log.Printf("[JoinCommunity] User %s joined community-readonly space %s", req.UserAID, req.ReadOnlySpaceID)

					// Persist keys for the readonly space FIRST (before WaitForSync).
					// Same reasoning as the community space above.
					roKeys, roKeyGenErr := anysync.GenerateSpaceKeySet()
					if roKeyGenErr == nil {
						roKeys.SigningKey = client.GetSigningKey()
						if roPersistErr := anysync.PersistSpaceKeySet(dataDir, req.ReadOnlySpaceID, roKeys); roPersistErr != nil {
							log.Printf("[JoinCommunity] Warning: failed to persist readonly space keys: %v", roPersistErr)
						} else {
							log.Printf("[JoinCommunity] Generated and persisted space keys for readonly space %s", req.ReadOnlySpaceID)
						}
					}

					// Wait for initial sync of readonly space (same as community space above)
					if treeMgr := h.spaceManager.TreeManager(); treeMgr != nil {
						log.Printf("[JoinCommunity] calling WaitForSync for readonly space %s", req.ReadOnlySpaceID)
						if waitErr := treeMgr.WaitForSync(ctx, req.ReadOnlySpaceID, 1, 30*time.Second); waitErr != nil {
							log.Printf("[JoinCommunity] WaitForSync warning for readonly space %s: %v", req.ReadOnlySpaceID, waitErr)
						} else {
							log.Printf("[JoinCommunity] WaitForSync OK for readonly space %s", req.ReadOnlySpaceID)
						}
					} else {
						log.Printf("[JoinCommunity] TreeManager is nil — skipping WaitForSync for readonly space")
					}
				}
			}
		}
	}

	writeJSON(w, http.StatusOK, JoinCommunityResponse{
		Success: true,
		SpaceID: communitySpace.SpaceID,
	})
}

// VerifyAccessResponse represents the response for access verification
type VerifyAccessResponse struct {
	HasAccess bool   `json:"hasAccess"`
	SpaceID   string `json:"spaceId,omitempty"`
	CanRead   bool   `json:"canRead"`
	CanWrite  bool   `json:"canWrite"`
}

// HandleVerifyAccess handles GET /api/v1/spaces/community/verify-access?aid=<prefix>
func (h *SpacesHandler) HandleVerifyAccess(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "Method not allowed"})
		return
	}

	aid := r.URL.Query().Get("aid")
	if aid == "" {
		writeJSON(w, http.StatusBadRequest, VerifyAccessResponse{HasAccess: false})
		return
	}

	ctx := r.Context()

	// Get community space
	communitySpace, err := h.spaceManager.GetCommunitySpace(ctx)
	if err != nil {
		writeJSON(w, http.StatusOK, VerifyAccessResponse{HasAccess: false})
		return
	}

	client := h.spaceManager.GetClient()
	if client == nil {
		writeJSON(w, http.StatusOK, VerifyAccessResponse{HasAccess: false})
		return
	}
	dataDir := client.GetDataDir()
	aclMgr := h.spaceManager.ACLManager()

	// Step 1: Check via space signing key (space creator/owner).
	// The signing key is the identity recorded in the ACL root when the space
	// was created, so a non-zero permission proves ownership.
	if spaceKeys, loadErr := anysync.LoadSpaceKeySet(dataDir, communitySpace.SpaceID); loadErr == nil {
		perms, permErr := aclMgr.GetPermissions(ctx, communitySpace.SpaceID, spaceKeys.SigningKey.GetPublic())
		if permErr == nil && !perms.NoPermissions() {
			writeJSON(w, http.StatusOK, VerifyAccessResponse{
				HasAccess: true,
				SpaceID:   communitySpace.SpaceID,
				CanRead:   true,
				CanWrite:  perms.CanWrite(),
			})
			return
		}
	}

	// Step 2: Check via user sign key (ACL identity) against ACL (joined member).
	userSignKey, err := anysync.LoadUserSignKey(dataDir, aid)
	if err != nil {
		writeJSON(w, http.StatusOK, VerifyAccessResponse{HasAccess: false})
		return
	}

	perms, err := aclMgr.GetPermissions(ctx, communitySpace.SpaceID, userSignKey.GetPublic())
	if err != nil {
		writeJSON(w, http.StatusOK, VerifyAccessResponse{HasAccess: false})
		return
	}

	hasAccess := !perms.NoPermissions()
	writeJSON(w, http.StatusOK, VerifyAccessResponse{
		HasAccess: hasAccess,
		SpaceID:   communitySpace.SpaceID,
		CanRead:   hasAccess,
		CanWrite:  perms.CanWrite(),
	})
}

// handleVerifyAccessOrJoin routes /api/v1/spaces/community/verify-access
func (h *SpacesHandler) handleVerifyAccess(w http.ResponseWriter, r *http.Request) {
	h.HandleVerifyAccess(w, r)
}

// handleCommunitySpace routes community space requests
func (h *SpacesHandler) handleCommunitySpace(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodPost:
		h.HandleCreateCommunity(w, r)
	case http.MethodGet:
		h.HandleGetCommunity(w, r)
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{
			"error": "Method not allowed",
		})
	}
}

// HandleCommunityReadOnlyInvite handles POST /api/v1/spaces/community-readonly/invite
// Generates a Reader invite key for the community-readonly space.
func (h *SpacesHandler) HandleCommunityReadOnlyInvite(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, InviteResponse{
			Success: false,
			Error:   "Method not allowed",
		})
		return
	}

	ctx := r.Context()
	roSpaceID := h.spaceManager.GetCommunityReadOnlySpaceID()
	if roSpaceID == "" {
		writeJSON(w, http.StatusConflict, InviteResponse{
			Success: false,
			Error:   "community-readonly space not configured",
		})
		return
	}

	aclMgr := h.spaceManager.ACLManager()
	inviteKey, err := aclMgr.CreateOpenInvite(ctx, roSpaceID, list.AclPermissionsReader)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, InviteResponse{
			Success: false,
			Error:   fmt.Sprintf("failed to create readonly invite: %v", err),
		})
		return
	}

	inviteKeyBytes, err := inviteKey.Marshall()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, InviteResponse{
			Success: false,
			Error:   fmt.Sprintf("failed to marshal invite key: %v", err),
		})
		return
	}

	writeJSON(w, http.StatusOK, InviteResponse{
		Success:           true,
		ReadOnlySpaceID:   roSpaceID,
		ReadOnlyInviteKey: base64.StdEncoding.EncodeToString(inviteKeyBytes),
	})
}

// GrantStewardAdminRequest is the body of POST /api/v1/spaces/grant-steward-admin.
type GrantStewardAdminRequest struct {
	StewardAID string `json:"stewardAid"`
}

// GrantStewardAdminResponse is the response envelope.
type GrantStewardAdminResponse struct {
	Success bool   `json:"success"`
	Error   string `json:"error,omitempty"`
}

// HandleGrantStewardAdmin handles POST /api/v1/spaces/grant-steward-admin.
// Elevates the target steward's account permission to Admin on BOTH the community
// space and the community-readonly space. Admin level is required because the
// steward will:
//   - Write CommunityProfile records into the readonly space (needs Writer)
//   - Create new invites for incoming members on both spaces (needs Admin to
//     build invite records — the SDK requires CanManageAccounts permission)
//
// Only the space owner can call this successfully — the SDK enforces it at the
// consensus layer when building the PermissionChange record.
func (h *SpacesHandler) HandleGrantStewardAdmin(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, GrantStewardAdminResponse{
			Success: false,
			Error:   "Method not allowed",
		})
		return
	}

	var req GrantStewardAdminRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, GrantStewardAdminResponse{
			Success: false,
			Error:   fmt.Sprintf("invalid request: %v", err),
		})
		return
	}
	if req.StewardAID == "" {
		writeJSON(w, http.StatusBadRequest, GrantStewardAdminResponse{
			Success: false,
			Error:   "stewardAid is required",
		})
		return
	}

	ctx := r.Context()
	aclMgr := h.spaceManager.ACLManager()

	communitySpaceID := h.spaceManager.GetCommunitySpaceID()
	roSpaceID := h.spaceManager.GetCommunityReadOnlySpaceID()
	if communitySpaceID == "" || roSpaceID == "" {
		writeJSON(w, http.StatusConflict, GrantStewardAdminResponse{
			Success: false,
			Error:   "community or community-readonly space not configured",
		})
		return
	}

	// Elevate the steward on each space independently. Each space tracks the
	// joining account by its own pubkey, so we look up the matching account in
	// each space's ACL via the AID stored in the join-request metadata.
	for _, spaceID := range []string{communitySpaceID, roSpaceID} {
		pubKey, err := aclMgr.FindAccountPubKeyByAID(ctx, spaceID, req.StewardAID)
		if err != nil {
			// Self-heal the readonly space: the readonly join inside
			// community/join is best-effort, so a member whose original invite
			// carried no readOnlyInviteKey never joined the readonly space and
			// misses here. If the same AID resolves on the community space, add
			// it to the readonly ACL as Admin (the AccountsAdd record carries the
			// grant) instead of 404ing, mirroring the acl-repair tool. A miss on
			// both spaces, or any non-miss error, is surfaced unchanged.
			if spaceID == roSpaceID && errors.Is(err, anysync.ErrAccountNotFoundForAID) {
				if healErr := h.addStewardToReadOnlySpace(ctx, aclMgr, communitySpaceID, roSpaceID, req.StewardAID); healErr != nil {
					status := http.StatusInternalServerError
					if errors.Is(healErr, anysync.ErrAccountNotFoundForAID) {
						status = http.StatusNotFound
					}
					writeJSON(w, status, GrantStewardAdminResponse{
						Success: false,
						Error:   fmt.Sprintf("steward not in community-readonly space and could not be added: %v", healErr),
					})
					return
				}
				// AccountsAdd already granted Admin on the readonly space.
				continue
			}
			// Distinguish a genuine "unknown AID" miss (404) from a
			// state/transport fault (500): only a wrapped
			// ErrAccountNotFoundForAID means the steward is absent from the ACL.
			status := http.StatusNotFound
			if !errors.Is(err, anysync.ErrAccountNotFoundForAID) {
				status = http.StatusInternalServerError
			}
			writeJSON(w, status, GrantStewardAdminResponse{
				Success: false,
				Error:   fmt.Sprintf("steward not found in space %s ACL: %v", spaceID, err),
			})
			return
		}
		if err := aclMgr.ChangePermissions(ctx, spaceID, pubKey, list.AclPermissionsAdmin); err != nil {
			writeJSON(w, http.StatusInternalServerError, GrantStewardAdminResponse{
				Success: false,
				Error:   fmt.Sprintf("failed to grant admin permission on %s: %v", spaceID, err),
			})
			return
		}
		log.Printf("[GrantStewardAdmin] granted Admin permission to %s on space %s",
			req.StewardAID, spaceID)
	}

	writeJSON(w, http.StatusOK, GrantStewardAdminResponse{Success: true})
}

// addStewardToReadOnlySpace copies a steward that is present in the community
// ACL but absent from the community-readonly ACL into the readonly ACL as Admin.
// The identity and join metadata are read from the community ACL by AID and the
// same `{aid, joinedAt}` metadata is reused so FindAccountByAID resolves the
// account in the readonly space afterwards. If the AID is absent from the
// community ACL too, the wrapped ErrAccountNotFoundForAID is returned so the
// caller can 404 (genuinely unknown steward). This is the acl-repair tool's
// AccountsAdd step, moved into the request path.
func (h *SpacesHandler) addStewardToReadOnlySpace(ctx context.Context, aclMgr *anysync.MatouACLManager, communitySpaceID, roSpaceID, stewardAID string) error {
	identity, metadata, err := aclMgr.FindAccountByAID(ctx, communitySpaceID, stewardAID)
	if err != nil {
		return err
	}
	// Reuse the community metadata verbatim when it still carries the AID; fall
	// back to a fresh {aid, joinedAt} record otherwise so the AID always resolves.
	if !bytes.Contains(metadata, []byte(`"aid":"`+stewardAID+`"`)) {
		metadata, _ = json.Marshal(map[string]string{
			"aid":      stewardAID,
			"joinedAt": time.Now().UTC().Format(time.RFC3339),
		})
	}
	if err := aclMgr.AddAccount(ctx, roSpaceID, identity, list.AclPermissionsAdmin, metadata); err != nil {
		return err
	}
	log.Printf("[GrantStewardAdmin] added %s to community-readonly space %s as Admin (self-heal)",
		stewardAID, roSpaceID)
	return nil
}

// SyncStatusResponse reports sync readiness for the user's spaces.
type SyncStatusResponse struct {
	Community SpaceSyncStatus `json:"community"`
	ReadOnly  SpaceSyncStatus `json:"readOnly"`
	Ready     bool            `json:"ready"`
}

// SyncMetrics reports P2P sync activity for a space.
type SyncMetrics struct {
	TreesChanged  int `json:"treesChanged"`  // number of locally changed trees
	HeadsReceived int `json:"headsReceived"` // total head receive events from peers
	HeadsApplied  int `json:"headsApplied"`  // total head apply events (successful merges)
}

// SpaceSyncStatus describes the sync state of a single space.
type SpaceSyncStatus struct {
	SpaceID       string       `json:"spaceId,omitempty"`
	HasObjectTree bool         `json:"hasObjectTree"`
	ObjectCount   int          `json:"objectCount"`
	ProfileCount  int          `json:"profileCount"`
	Sync          *SyncMetrics `json:"sync,omitempty"`
}

// HandleSyncStatus handles GET /api/v1/spaces/sync-status.
// Returns sync readiness for community and readonly spaces by checking
// whether ObjectTrees have been synced and how many objects exist.
func (h *SpacesHandler) HandleSyncStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "Method not allowed"})
		return
	}

	ctx := r.Context()
	objMgr := h.spaceManager.ObjectTreeManager()
	treeMgr := h.spaceManager.TreeManager()
	resp := SyncStatusResponse{}

	// Re-scan space indexes to pick up trees that arrived via sync since last poll.
	// BuildSpaceIndex is idempotent — it skips already-indexed trees.
	if treeMgr != nil {
		ctx := r.Context()
		if cid := h.spaceManager.GetCommunitySpaceID(); cid != "" {
			_ = treeMgr.BuildSpaceIndex(ctx, cid)
		}
		if rid := h.spaceManager.GetCommunityReadOnlySpaceID(); rid != "" {
			_ = treeMgr.BuildSpaceIndex(ctx, rid)
		}
	}

	// Check community (writable) space
	communitySpaceID := h.spaceManager.GetCommunitySpaceID()
	if communitySpaceID != "" {
		resp.Community.SpaceID = communitySpaceID
		if treeMgr != nil {
			// Re-scan storage for newly arrived trees (from sync workers)
			_ = treeMgr.BuildSpaceIndex(ctx, communitySpaceID)
			entries := treeMgr.GetTreesForSpace(communitySpaceID)
			resp.Community.HasObjectTree = len(entries) > 0
			resp.Community.ObjectCount = len(entries)
			for _, entry := range entries {
				if entry.ObjectType == "SharedProfile" || entry.ObjectType == "CommunityProfile" {
					resp.Community.ProfileCount++
				}
			}
			if ss := treeMgr.GetSyncStatus(communitySpaceID); ss != nil {
				changed, received, applied := ss.GetStatus()
				resp.Community.Sync = &SyncMetrics{
					TreesChanged:  changed,
					HeadsReceived: received,
					HeadsApplied:  applied,
				}
			}
		} else {
			resp.Community.HasObjectTree = objMgr.HasObjectTree(ctx, communitySpaceID)
			if resp.Community.HasObjectTree {
				if objects, err := objMgr.ReadObjects(ctx, communitySpaceID); err == nil {
					resp.Community.ObjectCount = len(objects)
					for _, obj := range objects {
						if obj.Type == "SharedProfile" || obj.Type == "CommunityProfile" {
							resp.Community.ProfileCount++
						}
					}
				}
			}
		}
	}

	// Check community read-only space
	roSpaceID := h.spaceManager.GetCommunityReadOnlySpaceID()
	if roSpaceID != "" {
		resp.ReadOnly.SpaceID = roSpaceID
		if treeMgr != nil {
			// Re-scan storage for newly arrived trees (from sync workers)
			_ = treeMgr.BuildSpaceIndex(ctx, roSpaceID)
			entries := treeMgr.GetTreesForSpace(roSpaceID)
			resp.ReadOnly.HasObjectTree = len(entries) > 0
			resp.ReadOnly.ObjectCount = len(entries)
			for _, entry := range entries {
				if entry.ObjectType == "CommunityProfile" || entry.ObjectType == "OrgProfile" {
					resp.ReadOnly.ProfileCount++
				}
			}
			if ss := treeMgr.GetSyncStatus(roSpaceID); ss != nil {
				changed, received, applied := ss.GetStatus()
				resp.ReadOnly.Sync = &SyncMetrics{
					TreesChanged:  changed,
					HeadsReceived: received,
					HeadsApplied:  applied,
				}
			}
		} else {
			resp.ReadOnly.HasObjectTree = objMgr.HasObjectTree(ctx, roSpaceID)
			if resp.ReadOnly.HasObjectTree {
				if objects, err := objMgr.ReadObjects(ctx, roSpaceID); err == nil {
					resp.ReadOnly.ObjectCount = len(objects)
					for _, obj := range objects {
						if obj.Type == "CommunityProfile" || obj.Type == "OrgProfile" {
							resp.ReadOnly.ProfileCount++
						}
					}
				}
			}
		}
	}

	resp.Ready = resp.Community.HasObjectTree && resp.ReadOnly.HasObjectTree

	log.Printf("[SyncStatus] community={has=%v obj=%d prof=%d} readOnly={has=%v obj=%d prof=%d} ready=%v",
		resp.Community.HasObjectTree, resp.Community.ObjectCount, resp.Community.ProfileCount,
		resp.ReadOnly.HasObjectTree, resp.ReadOnly.ObjectCount, resp.ReadOnly.ProfileCount,
		resp.Ready)

	writeJSON(w, http.StatusOK, resp)
}

// withRBAC applies RBAC middleware when a roleLookup is configured.
// When roleLookup is nil (tests), the handler is invoked directly.
func (h *SpacesHandler) withRBAC(action contributions.Action, handler http.HandlerFunc) http.HandlerFunc {
	if h.roleLookup == nil {
		return handler
	}
	return RBACMiddleware(h.roleLookup, RequireAction(action, handler))
}

// RegisterRoutes registers space routes on the mux.
// roleLookup gates POST /api/v1/spaces/grant-steward-admin (ActionGrantStewardAdmin);
// pass nil to skip auth (tests only).
func (h *SpacesHandler) RegisterRoutes(mux *http.ServeMux, roleLookup RoleLookup) {
	requireRoleLookup("SpacesHandler", roleLookup)
	h.roleLookup = roleLookup
	mux.HandleFunc("/api/v1/spaces/community", h.handleCommunitySpace)
	mux.HandleFunc("/api/v1/spaces/community/invite", h.HandleInvite)
	mux.HandleFunc("/api/v1/spaces/community/join", h.HandleJoinCommunity)
	mux.HandleFunc("/api/v1/spaces/community/verify-access", h.handleVerifyAccess)
	mux.HandleFunc("/api/v1/spaces/community-readonly/invite", h.HandleCommunityReadOnlyInvite)
	mux.HandleFunc("/api/v1/spaces/grant-steward-admin", h.withRBAC(contributions.ActionGrantStewardAdmin, h.HandleGrantStewardAdmin))
	mux.HandleFunc("/api/v1/spaces/private", h.HandleCreatePrivate)
	mux.HandleFunc("/api/v1/spaces/user", h.HandleGetUserSpaces)
	mux.HandleFunc("/api/v1/spaces/sync-status", h.HandleSyncStatus)
}

// truncateAID returns the first 12 characters of an AID for display purposes
func truncateAID(aid string) string {
	if len(aid) > 12 {
		return aid[:12]
	}
	return aid
}
