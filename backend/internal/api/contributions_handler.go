package api

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/matou-dao/backend/internal/anysync"
	"github.com/matou-dao/backend/internal/contributions"
)

// ContribNotifier is a narrow interface used by ContributionsHandler to send
// in-app notifications without importing the notifications package directly
// (which would create an import cycle via notifications/adapters.go).
type ContribNotifier interface {
	Notify(n *ContribNotification) error
}

// ContribNotification is a slim notification type used within the api package
// to avoid importing the full notifications package.
type ContribNotification struct {
	Type        string
	RecipientID string
	Title       string
	Message     string
	EntityID    string
	EntityType  string
}

// ContributionsHandler handles contribution and registration HTTP requests.
type ContributionsHandler struct {
	service      *contributions.Service
	spaceManager *anysync.SpaceManager
	notifier     ContribNotifier
	roleLookup   RoleLookup
	broker       *EventBroker
}

// NewContributionsHandler creates a new contributions handler.
// notifier may be nil — notifications are skipped gracefully when not configured.
func NewContributionsHandler(service *contributions.Service, spaceManager *anysync.SpaceManager, notifier ContribNotifier) *ContributionsHandler {
	return &ContributionsHandler{
		service:      service,
		spaceManager: spaceManager,
		notifier:     notifier,
	}
}

// SetBroker sets the event broker for SSE broadcasting.
func (h *ContributionsHandler) SetBroker(broker *EventBroker) {
	h.broker = broker
}

// RegisterRoutes registers contribution routes on the mux.
// roleLookup is required for RBAC on mutating endpoints; pass nil to skip auth (tests only).
func (h *ContributionsHandler) RegisterRoutes(mux *http.ServeMux, roleLookup RoleLookup) {
	requireRoleLookup("ContributionsHandler", roleLookup)
	h.roleLookup = roleLookup

	mux.HandleFunc("/api/v1/contributions", CORSHandler(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			h.withOptionalRBAC(h.HandleList)(w, r)
		case http.MethodPost:
			h.withRBAC(contributions.ActionCreateContribution, h.HandleCreate)(w, r)
		default:
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		}
	}))

	mux.HandleFunc("/api/v1/contributions/", CORSHandler(func(w http.ResponseWriter, r *http.Request) {
		path := strings.TrimPrefix(r.URL.Path, "/api/v1/contributions/")
		parts := strings.SplitN(path, "/", 2)
		id := parts[0]
		if id == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
			return
		}

		if len(parts) == 2 {
			switch parts[1] {
			case "transition":
				if r.Method == http.MethodPost {
					h.withRBAC(contributions.ActionTransitionContribution, func(w http.ResponseWriter, r *http.Request) {
						h.HandleTransition(w, r, id)
					})(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "register":
				if r.Method == http.MethodPost {
					h.withRBAC(contributions.ActionRegisterInterest, func(w http.ResponseWriter, r *http.Request) {
						h.HandleRegister(w, r, id)
					})(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "registrations":
				if r.Method == http.MethodGet {
					h.HandleListRegistrations(w, r, id)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "assign":
				if r.Method == http.MethodPost {
					h.withRBAC(contributions.ActionAssignContribution, func(w http.ResponseWriter, r *http.Request) {
						h.HandleAssign(w, r, id)
					})(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "confirm":
				if r.Method == http.MethodPost {
					h.withRBAC(contributions.ActionConfirmContribution, h.HandleConfirm)(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "share":
				if r.Method == http.MethodPost {
					h.withRBAC(contributions.ActionShareContribution, h.HandleShare)(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "offer":
				if r.Method == http.MethodPost {
					h.withRBAC(contributions.ActionOfferContribution, h.HandleOffer)(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "accept-offer":
				if r.Method == http.MethodPost {
					h.withRBAC(contributions.ActionAcceptOffer, h.HandleAcceptOffer)(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "submit-evidence":
				if r.Method == http.MethodPost {
					h.withRBAC(contributions.ActionSubmitEvidence, h.HandleSubmitEvidence)(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "save-evidence-draft":
				if r.Method == http.MethodPost {
					h.withRBAC(contributions.ActionSaveEvidenceDraft, h.HandleSaveEvidenceDraft)(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "edit-evidence":
				if r.Method == http.MethodPost {
					h.withRBAC(contributions.ActionEditEvidence, h.HandleEditEvidence)(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "review":
				if r.Method == http.MethodPost {
					h.withRBAC(contributions.ActionReviewContribution, h.HandleReview)(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "sign-off":
				if r.Method == http.MethodPost {
					h.withProjectRBAC(contributions.ActionSignOffContribution, id, h.HandleSignOff)(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "reward":
				if r.Method == http.MethodPost {
					h.withRBAC(contributions.ActionRewardContribution, h.HandleReward)(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "close":
				if r.Method == http.MethodPost {
					h.withProjectRBAC(contributions.ActionCloseParentContribution, id, h.HandleClose)(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "approve-sub":
				if r.Method == http.MethodPost {
					h.withRBAC(contributions.ActionApproveSubContrib, h.HandleApproveSub)(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "archive":
				if r.Method == http.MethodPost {
					h.withProjectRBAC(contributions.ActionArchiveContribution, id, h.HandleArchive)(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "restore":
				// Same capability as archive: whoever may archive may undo it.
				if r.Method == http.MethodPost {
					h.withProjectRBAC(contributions.ActionArchiveContribution, id, h.HandleRestore)(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "unassign":
				if r.Method == http.MethodPost {
					h.withProjectRBAC(contributions.ActionUnassignContribution, id, h.HandleUnassign)(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "reorder":
				if r.Method == http.MethodPost {
					h.withProjectRBAC(contributions.ActionReorderContribution, id, func(w http.ResponseWriter, r *http.Request) {
						h.HandleReorder(w, r, id)
					})(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "move":
				if r.Method == http.MethodPost {
					h.withProjectRBAC(contributions.ActionReorderContribution, id, func(w http.ResponseWriter, r *http.Request) {
						h.HandleMove(w, r, id)
					})(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "promote":
				if r.Method == http.MethodPost {
					h.withProjectRBAC(contributions.ActionPromoteSubContribution, id, func(w http.ResponseWriter, r *http.Request) {
						h.HandlePromoteSub(w, r, id)
					})(w, r)
					return
				}
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			case "comments":
				switch r.Method {
				case http.MethodGet:
					h.HandleListComments(w, r, id)
				case http.MethodPost:
					h.HandleAddComment(w, r, id)
				default:
					writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				}
				return
			}
		}

		switch r.Method {
		case http.MethodGet:
			h.withOptionalRBAC(func(w http.ResponseWriter, r *http.Request) {
				h.HandleGet(w, r, id)
			})(w, r)
		case http.MethodPut:
			h.withRBAC(contributions.ActionUpdateContribution, func(w http.ResponseWriter, r *http.Request) {
				h.HandleUpdate(w, r, id)
			})(w, r)
		default:
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		}
	}))
}

// withRBAC applies RBAC middleware when a roleLookup is configured.
// When roleLookup is nil (tests), the handler is invoked directly.
func (h *ContributionsHandler) withRBAC(action contributions.Action, handler http.HandlerFunc) http.HandlerFunc {
	if h.roleLookup == nil {
		return handler
	}
	return RBACMiddleware(h.roleLookup, RequireAction(action, handler))
}

// withOptionalRBAC resolves the caller's AID and roles into the request context
// when an X-User-AID header is present, without rejecting anonymous reads. Read
// handlers use it so contribution-amount visibility (#314) can be enforced per
// caller. A nil roleLookup (tests) passes through untouched — no stripping.
func (h *ContributionsHandler) withOptionalRBAC(handler http.HandlerFunc) http.HandlerFunc {
	return optionalRBAC(h.roleLookup, handler)
}

// visibleAmounts / visibleAmountsList strip a contribution's budget/actuals from
// callers who may not see them (see contribution_amounts.go).
func (h *ContributionsHandler) visibleAmounts(r *http.Request, c *contributions.Contribution) *contributions.Contribution {
	return visibleContributionAmounts(h.roleLookup, h.service, h.spaceManager, r, c)
}

func (h *ContributionsHandler) visibleAmountsList(r *http.Request, cs []*contributions.Contribution) []*contributions.Contribution {
	return visibleContributionAmountsList(h.roleLookup, h.service, h.spaceManager, r, cs)
}

// withProjectRBAC applies project-scoped RBAC for actions whose authorisation
// depends on the caller's role on the contribution's OWNING project (sign-off,
// archive, unassign). The target project is resolved by loading the contribution
// → its project_id. When roleLookup is nil (tests), the handler runs directly.
func (h *ContributionsHandler) withProjectRBAC(action contributions.Action, contribID string, handler http.HandlerFunc) http.HandlerFunc {
	if h.roleLookup == nil {
		return handler
	}
	resolve := func(r *http.Request, spaceID string) (string, error) {
		c, err := h.service.GetContribution(r.Context(), spaceID, contribID)
		if err != nil {
			return "", err
		}
		return c.ProjectID, nil
	}
	return RBACMiddleware(h.roleLookup, RequireProjectAction(action, h.service, h.spaceManager, resolve, handler))
}

// HandleCreate handles POST /api/v1/contributions
func (h *ContributionsHandler) HandleCreate(w http.ResponseWriter, r *http.Request) {
	var req contributions.CreateContributionRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.CreateContribution(r.Context(), spaceID, &req)
	if err != nil {
		log.Printf("[Contributions] failed to create contribution: %v", err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] contribution created: %s in project %s", contrib.ID, contrib.ProjectID)
	h.service.StampReferences(r.Context(), spaceID, []*contributions.Contribution{contrib})
	writeJSON(w, http.StatusCreated, contrib)
}

// HandleList handles GET /api/v1/contributions
func (h *ContributionsHandler) HandleList(w http.ResponseWriter, r *http.Request) {
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contribs, err := h.service.ListContributions(r.Context(), spaceID)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	contribs = h.visibleAmountsList(r, contribs)
	h.service.StampReferences(r.Context(), spaceID, contribs)
	writeJSON(w, http.StatusOK, map[string]interface{}{"contributions": contribs, "total": len(contribs)})
}

// HandleGet handles GET /api/v1/contributions/{id}
func (h *ContributionsHandler) HandleGet(w http.ResponseWriter, r *http.Request, id string) {
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.GetContribution(r.Context(), spaceID, id)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "contribution not found"})
		return
	}
	visible := h.visibleAmounts(r, contrib)
	h.service.StampReferences(r.Context(), spaceID, []*contributions.Contribution{visible})
	writeJSON(w, http.StatusOK, visible)
}

// HandleTransition handles POST /api/v1/contributions/{id}/transition
func (h *ContributionsHandler) HandleTransition(w http.ResponseWriter, r *http.Request, id string) {
	var req struct {
		Status string `json:"status"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}
	// Guard: the generic transition endpoint must not reach states whose
	// dedicated endpoints require stricter roles (sign-off, reward, archive).
	// Only enforced when RBAC is active (roleLookup configured).
	if h.roleLookup != nil {
		if action, restricted := transitionGuardAction(contributions.ContributionStatus(req.Status)); restricted {
			if !contributions.CanPerformAction(GetUserRoles(r), action) {
				log.Printf("[Contributions] transition to %s denied for %s: requires %s", req.Status, GetUserAID(r), action)
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "insufficient permissions for this status transition"})
				return
			}
		}
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)

	// Archiving through the generic endpoint must behave exactly like the
	// dedicated /archive route (child cascade + contribution:archived SSE),
	// not as a bare status write.
	if contributions.ContributionStatus(req.Status) == contributions.ContribArchived {
		actorID := GetUserAID(r)
		if actorID == "" {
			actorID = r.Header.Get("X-User-AID")
		}
		if err := h.service.ArchiveContribution(r.Context(), spaceID, id, actorID); err != nil {
			log.Printf("[Contributions] archive (via transition) failed for %s: %v", id, err)
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		log.Printf("[Contributions] contribution %s archived (via transition)", id)
		if h.broker != nil {
			h.broker.Broadcast(SSEEvent{
				Type: "contribution:archived",
				Data: map[string]string{"contribution_id": id},
			})
		}
		writeJSON(w, http.StatusOK, map[string]string{"success": "true"})
		return
	}

	contrib, err := h.service.TransitionContribution(r.Context(), spaceID, id, contributions.ContributionStatus(req.Status))
	if err != nil {
		log.Printf("[Contributions] transition failed for %s: %v", id, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] contribution %s transitioned to %s", id, req.Status)

	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:updated",
			Data: map[string]string{
				"contribution_id": id,
				"status":          req.Status,
			},
		})
	}

	// Notify relevant parties based on the new status
	if h.notifier != nil {
		var notifType, recipientID, title, message string
		switch contributions.ContributionStatus(req.Status) {
		case contributions.ContribNeedsReview:
			// Notify the project lead (creator) that work is ready for review
			if contrib.CreatedBy != "" {
				notifType = "contribution:needs_review"
				recipientID = contrib.CreatedBy
				title = "Contribution Ready for Review"
				message = contrib.Title + " is ready for review"
			}
		case contributions.ContribApproved:
			// Notify the assigned contributor that their work was approved
			if contrib.AssignedContributorID != "" {
				notifType = "contribution:approved"
				recipientID = contrib.AssignedContributorID
				title = "Contribution Approved"
				message = "Your contribution has been approved: " + contrib.Title
			}
		case contributions.ContribDeclined:
			// Notify the assigned contributor that their work was declined
			if contrib.AssignedContributorID != "" {
				notifType = "contribution:declined"
				recipientID = contrib.AssignedContributorID
				title = "Contribution Declined"
				message = "Your contribution was declined: " + contrib.Title
			}
		}
		if notifType != "" && recipientID != "" {
			_ = h.notifier.Notify(&ContribNotification{
				Type:        notifType,
				RecipientID: recipientID,
				Title:       title,
				Message:     message,
				EntityID:    id,
				EntityType:  "contribution",
			})
		}
	}

	writeJSON(w, http.StatusOK, contrib)
}

// HandleUpdate handles PUT /api/v1/contributions/{id}
func (h *ContributionsHandler) HandleUpdate(w http.ResponseWriter, r *http.Request, id string) {
	var req map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.GetContribution(r.Context(), spaceID, id)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "contribution not found"})
		return
	}
	before := *contrib

	// Apply core field updates
	if v, ok := req["title"].(string); ok {
		contrib.Title = v
	}
	if v, ok := req["description"].(string); ok {
		contrib.Description = v
	}
	if v, ok := req["objectives"]; ok {
		contrib.Objectives = toStringSlice(v)
	}
	if v, ok := req["deliverables"]; ok {
		contrib.Deliverables = toStringSlice(v)
	}
	if v, ok := req["acceptance_criteria"]; ok {
		contrib.AcceptanceCriteria = toStringSlice(v)
	}
	if v, ok := req["skill_requirements"]; ok {
		contrib.SkillRequirements = toStringSlice(v)
	}
	if v, ok := req["estimated_duration"].(float64); ok {
		contrib.EstimatedDuration = int(v)
	}
	if v, ok := req["deadline"].(string); ok {
		contrib.Deadline = contributions.ParseDeadline(v)
	}
	if v, ok := req["budget"].(string); ok {
		contrib.Budget = v
	}

	// Evidence/review fields
	if v, ok := req["evidence_submitted"]; ok {
		contrib.EvidenceSubmitted = toStringSlice(v)
	}
	if v, ok := req["completion_notes"].(string); ok {
		contrib.CompletionNotes = v
	}
	if v, ok := req["review_feedback"].(string); ok {
		contrib.ReviewFeedback = v
	}
	if v, ok := req["quality_rating"].(float64); ok {
		contrib.QualityRating = int(v)
	}

	// Assignee update (sub-contribution reassignment)
	if v, ok := req["assigned_contributor_id"].(string); ok {
		contrib.AssignedContributorID = v
	}

	// Change tracking fields
	if v, ok := req["change_reason"].(string); ok {
		contrib.ChangeReason = v
	}
	if v, ok := req["changed_by"].(string); ok {
		contrib.ChangedBy = v
	}
	if v, ok := req["changed_at"].(string); ok {
		if t, err := time.Parse(time.RFC3339, v); err == nil {
			contrib.ChangedAt = &t
		}
	}
	if v, ok := req["changes_diff"]; ok {
		if diffRaw, err := json.Marshal(v); err == nil {
			var diffs []contributions.ContributionDiff
			if json.Unmarshal(diffRaw, &diffs) == nil {
				contrib.ChangesDiff = diffs
			}
		}
	}

	if err := h.service.SaveContribution(r.Context(), spaceID, contrib); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	// Editing a contribution invalidates plan signoff — re-signoff is required
	// before contributions can be signed off again. Record a server-side diff
	// of the fields that actually changed on the plan's change log.
	actorID := r.Header.Get("X-User-AID")
	if actorID == "" {
		actorID = contrib.ChangedBy
	}
	msID, msTitle, parentID, parentTitle := h.service.ResolvePlanChangeRefs(r.Context(), spaceID, contrib)
	entry := &contributions.PlanChangeEntry{
		Kind:                    "contribution_edited",
		MilestoneID:             msID,
		MilestoneTitle:          msTitle,
		ContributionID:          contrib.ID,
		ContributionTitle:       contrib.Title,
		ParentContributionID:    parentID,
		ParentContributionTitle: parentTitle,
		Changes:                 contributions.DiffContributionFields(&before, contrib),
		ChangedBy:               actorID,
	}
	if err := h.service.UnsignPlanForProject(r.Context(), spaceID, contrib.ProjectID, entry); err != nil {
		log.Printf("[Contributions] failed to unsign plan after contribution update: %v", err)
	}
	log.Printf("[Contributions] contribution updated: %s", id)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:updated",
			Data: map[string]string{
				"contribution_id": id,
			},
		})
	}
	writeJSON(w, http.StatusOK, contrib)
}

// HandleRegister handles POST /api/v1/contributions/{id}/register
// Registers a contributor's interest in a contribution and notifies relevant parties.
func (h *ContributionsHandler) HandleRegister(w http.ResponseWriter, r *http.Request, contribID string) {
	var req struct {
		UserID       string `json:"user_id"`
		UserName     string `json:"user_name"`
		Statement    string `json:"statement"`
		InterestNote string `json:"interest_note"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}
	// Resolve user ID: body field → X-User-AID header
	if req.UserID == "" {
		req.UserID = r.Header.Get("X-User-AID")
	}
	if req.UserID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "user_id is required"})
		return
	}
	// Accept interest_note as alias for statement
	if req.Statement == "" && req.InterestNote != "" {
		req.Statement = req.InterestNote
	}

	spaceID := resolveCommunitySpaceID(r, h.spaceManager)

	// Get the contribution to find project lead for notification
	contrib, err := h.service.GetContribution(r.Context(), spaceID, contribID)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "contribution not found"})
		return
	}

	reg, err := h.service.RegisterInterest(r.Context(), spaceID, contribID, req.UserID, req.Statement)
	if err != nil {
		log.Printf("[Contributions] RegisterInterest failed for %s by %s: %v", contribID, req.UserID, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	log.Printf("[Contributions] %s registered interest in contribution %s", req.UserID, contribID)

	// Also append to the contribution's interested_contributors for inline display
	contrib.InterestedContributors = append(contrib.InterestedContributors, contributions.InterestedContributor{
		UserID:       req.UserID,
		UserName:     req.UserName,
		InterestNote: req.Statement,
		RegisteredAt: reg.RegisteredAt.Format(time.RFC3339),
	})
	contrib.UpdatedAt = reg.RegisteredAt
	_ = h.service.SaveContribution(r.Context(), spaceID, contrib)

	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:registered",
			Data: map[string]string{
				"contribution_id": contribID,
				"user_id":         req.UserID,
			},
		})
	}

	// Notify project lead if a notifier is configured
	if h.notifier != nil && contrib.CreatedBy != "" {
		_ = h.notifier.Notify(&ContribNotification{
			Type:        "contribution:registered",
			RecipientID: contrib.CreatedBy,
			Title:       "New Registration",
			Message:     req.UserID + " registered interest in " + contrib.Title,
			EntityID:    contribID,
			EntityType:  "contribution",
		})
	}

	writeJSON(w, http.StatusCreated, contrib)
}

// HandleListRegistrations handles GET /api/v1/contributions/{id}/registrations
func (h *ContributionsHandler) HandleListRegistrations(w http.ResponseWriter, r *http.Request, contribID string) {
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	regs, err := h.service.ListRegistrations(r.Context(), spaceID, contribID)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{"registrations": regs, "total": len(regs)})
}

// HandleAssign handles POST /api/v1/contributions/{id}/assign
func (h *ContributionsHandler) HandleAssign(w http.ResponseWriter, r *http.Request, contribID string) {
	var req struct {
		UserID string `json:"user_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}
	if req.UserID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "user_id is required"})
		return
	}

	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.AssignContributor(r.Context(), spaceID, contribID, req.UserID)
	if err != nil {
		log.Printf("[Contributions] AssignContributor failed for %s: %v", contribID, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	log.Printf("[Contributions] contribution %s assigned to %s", contribID, req.UserID)

	// Notify the assigned contributor
	if h.notifier != nil {
		_ = h.notifier.Notify(&ContribNotification{
			Type:        "contribution:assigned",
			RecipientID: req.UserID,
			Title:       "Contribution Assigned",
			Message:     "You have been assigned to: " + contrib.Title,
			EntityID:    contribID,
			EntityType:  "contribution",
		})
	}

	writeJSON(w, http.StatusOK, contrib)
}

// HandleConfirm handles POST /api/v1/contributions/{id}/confirm
// RBAC: ActionConfirmContribution (steward/admin).
func (h *ContributionsHandler) HandleConfirm(w http.ResponseWriter, r *http.Request) {
	id := extractContribID(r, "/api/v1/contributions/", "/confirm")
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.ConfirmContribution(r.Context(), spaceID, id)
	if err != nil {
		log.Printf("[Contributions] ConfirmContribution failed for %s: %v", id, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] contribution %s confirmed", id)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:confirmed",
			Data: map[string]string{"contribution_id": id},
		})
	}
	writeJSON(w, http.StatusOK, contrib)
}

// HandleShare handles POST /api/v1/contributions/{id}/share
// Body: {"shared_with_roles": [...]}.
// RBAC: ActionShareContribution (lead/steward/admin).
func (h *ContributionsHandler) HandleShare(w http.ResponseWriter, r *http.Request) {
	id := extractContribID(r, "/api/v1/contributions/", "/share")
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	var req struct {
		SharedWithRoles []string `json:"shared_with_roles"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.ShareContribution(r.Context(), spaceID, id, req.SharedWithRoles)
	if err != nil {
		log.Printf("[Contributions] ShareContribution failed for %s: %v", id, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] contribution %s shared with roles %v", id, req.SharedWithRoles)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:shared",
			Data: map[string]interface{}{
				"contribution_id":   id,
				"shared_with_roles": req.SharedWithRoles,
			},
		})
	}
	writeJSON(w, http.StatusOK, contrib)
}

// HandleOffer handles POST /api/v1/contributions/{id}/offer
// Body: {"offered_to": "...", "offered_to_name": "..."}.
// RBAC: ActionOfferContribution (lead/steward/admin).
func (h *ContributionsHandler) HandleOffer(w http.ResponseWriter, r *http.Request) {
	id := extractContribID(r, "/api/v1/contributions/", "/offer")
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	var req struct {
		OfferedTo     string `json:"offered_to"`
		OfferedToName string `json:"offered_to_name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}
	if req.OfferedTo == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "offered_to is required"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.OfferContribution(r.Context(), spaceID, id, req.OfferedTo, req.OfferedToName)
	if err != nil {
		log.Printf("[Contributions] OfferContribution failed for %s: %v", id, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] contribution %s offered to %s", id, req.OfferedTo)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:assigned",
			Data: map[string]string{
				"contribution_id": id,
				"offered_to":      req.OfferedTo,
			},
		})
	}
	if h.notifier != nil {
		_ = h.notifier.Notify(&ContribNotification{
			Type:        "contribution:offered",
			RecipientID: req.OfferedTo,
			Title:       "Contribution Offered",
			Message:     "You have been offered: " + contrib.Title,
			EntityID:    id,
			EntityType:  "contribution",
		})
	}
	writeJSON(w, http.StatusOK, contrib)
}

// HandleAcceptOffer handles POST /api/v1/contributions/{id}/accept-offer
// RBAC: ActionAcceptOffer (contributor/member).
func (h *ContributionsHandler) HandleAcceptOffer(w http.ResponseWriter, r *http.Request) {
	id := extractContribID(r, "/api/v1/contributions/", "/accept-offer")
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	userID := GetUserAID(r)
	if userID == "" {
		// Fallback: read from body for backward compatibility
		var req struct {
			UserID string `json:"user_id"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err == nil && req.UserID != "" {
			userID = req.UserID
		}
	}
	if userID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "user identity required (X-User-AID header or user_id body field)"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.AcceptOffer(r.Context(), spaceID, id, userID)
	if err != nil {
		log.Printf("[Contributions] AcceptOffer failed for %s by %s: %v", id, userID, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] contribution %s accepted by %s", id, userID)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:accepted",
			Data: map[string]string{
				"contribution_id": id,
				"user_id":         userID,
			},
		})
	}
	writeJSON(w, http.StatusOK, contrib)
}

// HandleSubmitEvidence handles POST /api/v1/contributions/{id}/submit-evidence
// RBAC: ActionSubmitEvidence (contributor).
func (h *ContributionsHandler) HandleSubmitEvidence(w http.ResponseWriter, r *http.Request) {
	id := extractContribID(r, "/api/v1/contributions/", "/submit-evidence")
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	var req contributions.SubmitEvidenceRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.SubmitEvidence(r.Context(), spaceID, id, GetUserAID(r), req)
	if err != nil {
		log.Printf("[Contributions] SubmitEvidence failed for %s: %v", id, err)
		var blockingErr *contributions.BlockingChildrenError
		if errors.As(err, &blockingErr) {
			writeJSON(w, http.StatusConflict, map[string]interface{}{
				"error":             "blocking child contributions",
				"blocking_children": blockingErr.IDs,
			})
			return
		}
		status := http.StatusBadRequest
		if errors.Is(err, contributions.ErrNotEvidenceOwner) {
			status = http.StatusForbidden
		}
		writeJSON(w, status, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] evidence submitted for %s", id)
	if h.notifier != nil && contrib.CreatedBy != "" {
		_ = h.notifier.Notify(&ContribNotification{
			Type:        "contribution:needs_review",
			RecipientID: contrib.CreatedBy,
			Title:       "Contribution Ready for Review",
			Message:     contrib.Title + " is ready for review",
			EntityID:    id,
			EntityType:  "contribution",
		})
	}
	writeJSON(w, http.StatusOK, contrib)
}

// HandleSaveEvidenceDraft handles POST /api/v1/contributions/{id}/save-evidence-draft
// Body: SubmitEvidenceRequest (the complete draft; fields may be partial).
// RBAC: ActionSaveEvidenceDraft, plus a service-side ownership check — only the
// assigned contributor (X-User-AID) may save a draft. Saving a draft persists
// the evidence on the contribution WITHOUT transitioning it to needs_review,
// so the contribution stays owner-private and non-reviewable until the
// contributor explicitly submits it for review (issue #722). No reviewer
// notification is sent — a draft is not a submission.
func (h *ContributionsHandler) HandleSaveEvidenceDraft(w http.ResponseWriter, r *http.Request) {
	id := extractContribID(r, "/api/v1/contributions/", "/save-evidence-draft")
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	var req contributions.SubmitEvidenceRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.SaveEvidenceDraft(r.Context(), spaceID, id, GetUserAID(r), req)
	if err != nil {
		log.Printf("[Contributions] SaveEvidenceDraft failed for %s: %v", id, err)
		status := http.StatusBadRequest
		if errors.Is(err, contributions.ErrNotEvidenceOwner) {
			status = http.StatusForbidden
		}
		writeJSON(w, status, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] evidence draft saved for %s", id)
	writeJSON(w, http.StatusOK, contrib)
}

// HandleEditEvidence handles POST /api/v1/contributions/{id}/edit-evidence
// Body: SubmitEvidenceRequest (the complete new submission).
// RBAC: ActionEditEvidence, plus a service-side ownership check — only the
// assigned contributor (X-User-AID) may edit; anyone else gets 403. An
// approved contribution drops back to needs_review; the lead and the
// reviewer whose approval was voided are notified, and an SSE event is
// broadcast so open views refresh.
func (h *ContributionsHandler) HandleEditEvidence(w http.ResponseWriter, r *http.Request) {
	id := extractContribID(r, "/api/v1/contributions/", "/edit-evidence")
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	var req contributions.SubmitEvidenceRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}
	editor := GetUserAID(r)
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	res, err := h.service.EditEvidence(r.Context(), spaceID, id, editor, req)
	if err != nil {
		log.Printf("[Contributions] EditEvidence failed for %s by %q: %v", id, editor, err)
		status := http.StatusBadRequest
		if errors.Is(err, contributions.ErrNotEvidenceOwner) {
			status = http.StatusForbidden
		}
		writeJSON(w, status, map[string]string{"error": err.Error()})
		return
	}
	contrib := res.Contribution
	log.Printf("[Contributions] evidence edited for %s (was %s)", id, res.PriorStatus)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:evidence_edited",
			Data: map[string]string{
				"contribution_id": id,
				"previous_status": string(res.PriorStatus),
				"status":          string(contrib.Status),
				"edited_by":       editor,
			},
		})
	}
	// Notify the lead and, when an approval was voided, the reviewer who gave
	// it (captured by the service before the edit cleared ReviewedBy).
	if h.notifier != nil {
		message := contrib.Title + " was edited and needs another look"
		if res.PriorStatus == contributions.ContribApproved {
			message = contrib.Title + " was edited after approval — the approval has been voided and it needs re-review"
		}
		seen := map[string]bool{editor: true, "": true}
		for _, recipient := range []string{contrib.CreatedBy, res.PriorReviewedBy} {
			if seen[recipient] {
				continue
			}
			seen[recipient] = true
			_ = h.notifier.Notify(&ContribNotification{
				Type:        "contribution:evidence_edited",
				RecipientID: recipient,
				Title:       "Submission Edited",
				Message:     message,
				EntityID:    id,
				EntityType:  "contribution",
			})
		}
	}
	writeJSON(w, http.StatusOK, contrib)
}

// HandleReview handles POST /api/v1/contributions/{id}/review
// Body: ReviewRequest.
// RBAC: ActionReviewContribution (lead/admin).
func (h *ContributionsHandler) HandleReview(w http.ResponseWriter, r *http.Request) {
	id := extractContribID(r, "/api/v1/contributions/", "/review")
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	var req contributions.ReviewRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}
	if req.Decision == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "decision is required"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.ReviewContribution(r.Context(), spaceID, id, req)
	if err != nil {
		log.Printf("[Contributions] ReviewContribution failed for %s: %v", id, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] contribution %s reviewed: %s", id, req.Decision)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:reviewed",
			Data: map[string]string{
				"contribution_id": id,
				"decision":        req.Decision,
			},
		})
	}
	// Notify contributor of review outcome
	if h.notifier != nil && contrib.AssignedContributorID != "" {
		var notifType, title, message string
		switch req.Decision {
		case "approved":
			notifType = "contribution:approved"
			title = "Contribution Approved"
			message = "Your contribution has been approved: " + contrib.Title
		case "declined":
			notifType = "contribution:declined"
			title = "Contribution Declined"
			message = "Your contribution was declined: " + contrib.Title
		case "incomplete":
			notifType = "contribution:incomplete"
			title = "Contribution Incomplete"
			message = "Your contribution needs more work: " + contrib.Title
		}
		if notifType != "" {
			_ = h.notifier.Notify(&ContribNotification{
				Type:        notifType,
				RecipientID: contrib.AssignedContributorID,
				Title:       title,
				Message:     message,
				EntityID:    id,
				EntityType:  "contribution",
			})
		}
	}
	writeJSON(w, http.StatusOK, contrib)
}

// HandleSignOff handles POST /api/v1/contributions/{id}/sign-off
// RBAC: ActionSignOffContribution (steward/admin).
func (h *ContributionsHandler) HandleSignOff(w http.ResponseWriter, r *http.Request) {
	id := extractContribID(r, "/api/v1/contributions/", "/sign-off")
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	userID := GetUserAID(r)
	if userID == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "X-User-AID header required"})
		return
	}
	// Body is optional and may carry a KERI proof envelope for the sign-off
	// action (issue #20). Absent/empty bodies are tolerated.
	var body struct {
		Proof *contributions.Proof `json:"proof"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.SignOffContribution(r.Context(), spaceID, id, userID, body.Proof)
	if err != nil {
		log.Printf("[Contributions] SignOffContribution failed for %s: %v", id, err)
		status := http.StatusBadRequest
		if strings.Contains(err.Error(), "plan must be signed off") {
			status = http.StatusConflict
		}
		writeJSON(w, status, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] contribution %s signed off by %s", id, userID)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:signed_off",
			Data: map[string]string{
				"contribution_id": id,
				"signed_off_by":   userID,
			},
		})
	}
	writeJSON(w, http.StatusOK, contrib)
}

// HandleReward handles POST /api/v1/contributions/{id}/reward
// RBAC: ActionRewardContribution (community admin only).
func (h *ContributionsHandler) HandleReward(w http.ResponseWriter, r *http.Request) {
	id := extractContribID(r, "/api/v1/contributions/", "/reward")
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	userID := GetUserAID(r)
	if userID == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "X-User-AID header required"})
		return
	}
	// Body is optional and may carry a KERI proof envelope for the reward
	// action (issue #20). Absent/empty bodies are tolerated.
	var body struct {
		Proof *contributions.Proof `json:"proof"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.RewardContribution(r.Context(), spaceID, id, userID, body.Proof)
	if err != nil {
		log.Printf("[Contributions] RewardContribution failed for %s: %v", id, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] contribution %s rewarded by %s", id, userID)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:rewarded",
			Data: map[string]string{
				"contribution_id": id,
				"rewarded_by":     userID,
			},
		})
	}
	writeJSON(w, http.StatusOK, contrib)
}

// HandleClose handles POST /api/v1/contributions/{id}/close
// RBAC: ActionCloseParentContribution (project lead, project-scoped).
func (h *ContributionsHandler) HandleClose(w http.ResponseWriter, r *http.Request) {
	id := extractContribID(r, "/api/v1/contributions/", "/close")
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	userID := GetUserAID(r)
	if userID == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "X-User-AID header required"})
		return
	}
	var body struct {
		Reason string               `json:"reason"`
		Proof  *contributions.Proof `json:"proof"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.CloseParentContribution(r.Context(), spaceID, id, userID, body.Reason, body.Proof)
	if err != nil {
		log.Printf("[Contributions] CloseParentContribution failed for %s: %v", id, err)
		status := http.StatusBadRequest
		var open *contributions.OpenChildrenError
		if errors.As(err, &open) {
			status = http.StatusConflict
		}
		writeJSON(w, status, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] contribution %s closed without a budget by %s", id, userID)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:closed",
			Data: map[string]string{
				"contribution_id": id,
				"closed_by":       userID,
			},
		})
	}
	writeJSON(w, http.StatusOK, contrib)
}

// HandleApproveSub handles POST /api/v1/contributions/{id}/approve-sub
// RBAC: ActionApproveSubContrib (lead/admin).
func (h *ContributionsHandler) HandleApproveSub(w http.ResponseWriter, r *http.Request) {
	id := extractContribID(r, "/api/v1/contributions/", "/approve-sub")
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.ApproveSubContribution(r.Context(), spaceID, id)
	if err != nil {
		log.Printf("[Contributions] ApproveSubContribution failed for %s: %v", id, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] sub-contribution %s approved", id)
	if h.broker != nil {
		// Mirror the sibling status handlers (confirm/offer): broadcast an SSE
		// event so the project-detail page refetches immediately instead of
		// waiting on the slow any-sync contribution_updated tree event. The
		// event type tracks the resulting status (confirmed, or assigned when
		// the sub carries an assignee) so it joins the project-detail page's
		// refreshEvents set. Carry the sub, its parent, and the project so the
		// client can refresh the right place. See #910.
		eventType := "contribution:confirmed"
		if contrib.Status == contributions.ContribAssigned {
			eventType = "contribution:assigned"
		}
		h.broker.Broadcast(SSEEvent{
			Type: eventType,
			Data: map[string]string{
				"contribution_id": contrib.ID,
				"parent_id":       contrib.ParentContributionID,
				"project_id":      contrib.ProjectID,
			},
		})
	}
	writeJSON(w, http.StatusOK, contrib)
}

// HandleArchive handles POST /api/v1/contributions/{id}/archive
// RBAC: ActionArchiveContribution (lead/steward/admin).
func (h *ContributionsHandler) HandleArchive(w http.ResponseWriter, r *http.Request) {
	id := extractContribID(r, "/api/v1/contributions/", "/archive")
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	actorID := GetUserAID(r)
	if actorID == "" {
		actorID = r.Header.Get("X-User-AID")
	}
	// Optional body {"sub_contributions": "archive"|"promote"}; required (400
	// otherwise) when the contribution has non-archived sub-contributions.
	var archiveReq struct {
		SubContributions string `json:"sub_contributions"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&archiveReq)
	}
	if err := h.service.ArchiveContributionWithSubs(r.Context(), spaceID, id, actorID, contributions.SubContributionChoice(archiveReq.SubContributions)); err != nil {
		log.Printf("[Contributions] archive failed for %s: %v", id, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] contribution %s archived", id)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:archived",
			Data: map[string]string{"contribution_id": id},
		})
	}
	writeJSON(w, http.StatusOK, map[string]string{"success": "true"})
}

// HandleRestore handles POST /api/v1/contributions/{id}/restore
// RBAC: ActionArchiveContribution (lead/steward/admin), same as archive.
func (h *ContributionsHandler) HandleRestore(w http.ResponseWriter, r *http.Request) {
	id := extractContribID(r, "/api/v1/contributions/", "/restore")
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	actorID := GetUserAID(r)
	if actorID == "" {
		actorID = r.Header.Get("X-User-AID")
	}
	if err := h.service.RestoreContribution(r.Context(), spaceID, id, actorID); err != nil {
		log.Printf("[Contributions] restore failed for %s: %v", id, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] contribution %s restored", id)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:restored",
			Data: map[string]string{"contribution_id": id},
		})
	}
	writeJSON(w, http.StatusOK, map[string]string{"success": "true"})
}

// HandleUnassign handles POST /api/v1/contributions/{id}/unassign
// RBAC: ActionUnassignContribution (lead/steward/admin).
func (h *ContributionsHandler) HandleUnassign(w http.ResponseWriter, r *http.Request) {
	id := extractContribID(r, "/api/v1/contributions/", "/unassign")
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	contrib, err := h.service.UnassignContribution(r.Context(), spaceID, id)
	if err != nil {
		log.Printf("[Contributions] unassign failed for %s: %v", id, err)
		writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] contribution %s unassigned", id)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:unassigned",
			Data: map[string]string{"contribution_id": id},
		})
	}
	writeJSON(w, http.StatusOK, contrib)
}

// HandlePromoteSub handles POST /api/v1/contributions/{id}/promote.
// Promotes a sub-contribution to a top-level contribution in its parent chain's
// milestone. RBAC: ActionPromoteSubContribution (lead/steward, project-scoped).
func (h *ContributionsHandler) HandlePromoteSub(w http.ResponseWriter, r *http.Request, id string) {
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contribution id required"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	actorID := GetUserAID(r)
	if actorID == "" {
		actorID = r.Header.Get("X-User-AID")
	}
	contrib, err := h.service.PromoteSubContribution(r.Context(), spaceID, id, actorID)
	if err != nil {
		log.Printf("[Contributions] promote failed for %s: %v", id, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] sub-contribution %s promoted to top-level", id)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:promoted",
			Data: map[string]string{"contribution_id": id},
		})
	}
	writeJSON(w, http.StatusOK, contrib)
}

// HandleReorder handles POST /api/v1/contributions/{id}/reorder.
// {id} is any contribution in the target sibling group; the request body
// supplies the full new order of that group's non-archived contributions.
// RBAC: ActionReorderContribution (lead/steward, project-scoped).
func (h *ContributionsHandler) HandleReorder(w http.ResponseWriter, r *http.Request, id string) {
	var body struct {
		OrderedIDs []string `json:"ordered_ids"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	actorID := GetUserAID(r)
	if actorID == "" {
		actorID = r.Header.Get("X-User-AID")
	}
	reordered, err := h.service.ReorderContributions(r.Context(), spaceID, id, body.OrderedIDs, actorID)
	if err != nil {
		log.Printf("[Contributions] reorder failed for %s: %v", id, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] reordered %d siblings of %s", len(reordered), id)
	h.service.StampReferences(r.Context(), spaceID, reordered)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:reordered",
			Data: map[string]string{"contribution_id": id},
		})
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{"contributions": reordered, "total": len(reordered)})
}

// HandleMove handles POST /api/v1/contributions/{id}/move.
// It relocates a top-level contribution to a different milestone within the
// same implementation plan. The request body carries the target milestone id.
// RBAC: ActionReorderContribution (lead/steward, project-scoped) — the same
// scope as reorder, since a move is a structural plan edit.
func (h *ContributionsHandler) HandleMove(w http.ResponseWriter, r *http.Request, id string) {
	var body struct {
		MilestoneID string `json:"milestone_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}
	if body.MilestoneID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "milestone_id is required"})
		return
	}
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	actorID := GetUserAID(r)
	if actorID == "" {
		actorID = r.Header.Get("X-User-AID")
	}
	moved, err := h.service.MoveContributionToMilestone(r.Context(), spaceID, id, body.MilestoneID, actorID)
	if err != nil {
		log.Printf("[Contributions] move failed for %s: %v", id, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[Contributions] moved %s to milestone %s", id, body.MilestoneID)
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:moved",
			Data: map[string]string{"contribution_id": id, "milestone_id": body.MilestoneID},
		})
	}
	writeJSON(w, http.StatusOK, moved)
}

// transitionGuardAction returns the stricter Action required to move a
// contribution into the given status via the generic /transition endpoint,
// mirroring the dedicated endpoints (sign-off, reward). The bool is false for
// statuses that carry no extra restriction beyond ActionTransitionContribution.
func transitionGuardAction(status contributions.ContributionStatus) (contributions.Action, bool) {
	switch status {
	case contributions.ContribSignedOff:
		return contributions.ActionSignOffContribution, true
	case contributions.ContribRewarded:
		return contributions.ActionRewardContribution, true
	case contributions.ContribArchived:
		return contributions.ActionArchiveContribution, true
	default:
		return "", false
	}
}

// toStringSlice converts an interface{} (typically []interface{} from JSON) to []string.
func toStringSlice(v interface{}) []string {
	arr, ok := v.([]interface{})
	if !ok {
		return nil
	}
	result := make([]string, 0, len(arr))
	for _, item := range arr {
		if s, ok := item.(string); ok {
			result = append(result, s)
		}
	}
	return result
}

// extractContribID parses the contribution ID from the URL path.
// prefix is the path prefix (e.g. "/api/v1/contributions/") and
// suffix is the sub-resource suffix (e.g. "/confirm").
func extractContribID(r *http.Request, prefix, suffix string) string {
	path := strings.TrimPrefix(r.URL.Path, prefix)
	path = strings.TrimSuffix(path, suffix)
	return path
}

// setupTestContributionsHandler creates a handler with mock store for testing.
func setupTestContributionsHandler() *ContributionsHandler {
	store := contributions.NewMockStore()
	svc := contributions.NewService(store)
	return NewContributionsHandler(svc, nil, nil)
}

// HandleAddComment handles POST /api/v1/contributions/{id}/comments
func (h *ContributionsHandler) HandleAddComment(w http.ResponseWriter, r *http.Request, id string) {
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	var req struct {
		UserID        string   `json:"user_id"`
		UserName      string   `json:"user_name"`
		Text          string   `json:"text"`
		MentionedAIDs []string `json:"mentioned_aids"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if req.Text == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "text is required"})
		return
	}
	comment := &contributions.ContributionComment{
		ContributionID: id,
		UserID:         req.UserID,
		UserName:       req.UserName,
		Text:           req.Text,
		MentionedAIDs:  req.MentionedAIDs,
	}
	created, err := h.service.AddContributionComment(r.Context(), spaceID, comment)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	if h.broker != nil {
		h.broker.Broadcast(SSEEvent{
			Type: "contribution:comment_added",
			Data: map[string]string{"contribution_id": id, "comment_id": created.ID},
		})
	}
	// Notify each @-mentioned person through the existing per-recipient rail, so
	// a mention reaches them even when they are outside the normal comment scope
	// (not lead / steward / assignee). The author is never notified of their own
	// mention; duplicate AIDs collapse to one notification.
	if h.notifier != nil && len(req.MentionedAIDs) > 0 {
		who := req.UserName
		if who == "" {
			who = "Someone"
		}
		message := who + " mentioned you in a comment"
		if contrib, err := h.service.GetContribution(r.Context(), spaceID, id); err == nil && contrib != nil && contrib.Title != "" {
			message = who + " mentioned you in a comment on " + contrib.Title
		}
		seen := map[string]bool{req.UserID: true, "": true}
		for _, aid := range req.MentionedAIDs {
			if seen[aid] {
				continue
			}
			seen[aid] = true
			_ = h.notifier.Notify(&ContribNotification{
				Type:        "contribution:mentioned",
				RecipientID: aid,
				Title:       "You were mentioned",
				Message:     message,
				EntityID:    id,
				EntityType:  "contribution",
			})
		}
	}
	writeJSON(w, http.StatusCreated, created)
}

// HandleListComments handles GET /api/v1/contributions/{id}/comments
func (h *ContributionsHandler) HandleListComments(w http.ResponseWriter, r *http.Request, id string) {
	spaceID := resolveCommunitySpaceID(r, h.spaceManager)
	comments, err := h.service.ListContributionComments(r.Context(), spaceID, id)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"comments": comments,
		"total":    len(comments),
	})
}
