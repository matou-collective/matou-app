package api

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/matou-dao/backend/internal/contributions"
)

func TestContributionsHandler_Create(t *testing.T) {
	handler := setupTestContributionsHandler()

	body, _ := json.Marshal(map[string]interface{}{
		"project_id":          "proj-1",
		"title":               "Test Task",
		"description":         "Do the thing",
		"contribution_type":   "technical",
		"priority":            "medium",
		"created_by":          "lead-1",
		"objectives":          []string{"obj-1"},
		"deliverables":        []string{"del-1"},
		"acceptance_criteria": []string{"ac-1"},
		"skill_requirements":  []string{"Go"},
	})

	req := httptest.NewRequest(http.MethodPost, "/api/v1/contributions", bytes.NewReader(body))
	w := httptest.NewRecorder()
	handler.HandleCreate(w, req)

	if w.Code != http.StatusCreated {
		t.Errorf("expected 201, got %d: %s", w.Code, w.Body.String())
	}

	var resp map[string]interface{}
	_ = json.Unmarshal(w.Body.Bytes(), &resp)
	if resp["id"] == nil || resp["id"] == "" {
		t.Error("expected non-empty id in response")
	}
}

func TestContributionsHandler_List(t *testing.T) {
	handler := setupTestContributionsHandler()

	body, _ := json.Marshal(map[string]interface{}{
		"project_id": "proj-1", "title": "Task", "description": "Do it",
		"contribution_type": "technical", "priority": "low", "created_by": "lead-1",
		"objectives": []string{"o"}, "deliverables": []string{"d"},
		"acceptance_criteria": []string{"a"}, "skill_requirements": []string{"s"},
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/contributions", bytes.NewReader(body))
	w := httptest.NewRecorder()
	handler.HandleCreate(w, req)

	req = httptest.NewRequest(http.MethodGet, "/api/v1/contributions", nil)
	w = httptest.NewRecorder()
	handler.HandleList(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("expected 200, got %d", w.Code)
	}
}

func TestContributionsHandler_Get(t *testing.T) {
	handler := setupTestContributionsHandler()

	body, _ := json.Marshal(map[string]interface{}{
		"project_id": "proj-1", "title": "Task", "description": "Do it",
		"contribution_type": "technical", "priority": "low", "created_by": "lead-1",
		"objectives": []string{"o"}, "deliverables": []string{"d"},
		"acceptance_criteria": []string{"a"}, "skill_requirements": []string{"s"},
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/contributions", bytes.NewReader(body))
	w := httptest.NewRecorder()
	handler.HandleCreate(w, req)

	var created map[string]interface{}
	_ = json.Unmarshal(w.Body.Bytes(), &created)
	id := created["id"].(string)

	req = httptest.NewRequest(http.MethodGet, "/api/v1/contributions/"+id, nil)
	w = httptest.NewRecorder()
	handler.HandleGet(w, req, id)

	if w.Code != http.StatusOK {
		t.Errorf("expected 200, got %d: %s", w.Code, w.Body.String())
	}
}

func TestContributionsHandler_Transition(t *testing.T) {
	handler := setupTestContributionsHandler()

	body, _ := json.Marshal(map[string]interface{}{
		"project_id": "proj-1", "title": "Task", "description": "Do it",
		"contribution_type": "technical", "priority": "low", "created_by": "lead-1",
		"objectives": []string{"o"}, "deliverables": []string{"d"},
		"acceptance_criteria": []string{"a"}, "skill_requirements": []string{"s"},
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/contributions", bytes.NewReader(body))
	w := httptest.NewRecorder()
	handler.HandleCreate(w, req)

	var created map[string]interface{}
	_ = json.Unmarshal(w.Body.Bytes(), &created)
	id := created["id"].(string)

	transBody, _ := json.Marshal(map[string]string{"status": "confirmed"})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/contributions/"+id+"/transition", bytes.NewReader(transBody))
	w = httptest.NewRecorder()
	handler.HandleTransition(w, req, id)

	if w.Code != http.StatusOK {
		t.Errorf("expected 200, got %d: %s", w.Code, w.Body.String())
	}
}

// TestContributionsHandler_SignOff_PersistsProof verifies that a KERI proof
// envelope (issue #20) sent in the sign-off request body is persisted onto
// the saved Contribution. No verification is performed by the backend.
func TestContributionsHandler_SignOff_PersistsProof(t *testing.T) {
	handler := setupTestContributionsHandler()
	ctx := context.Background()
	spaceID := "community"

	proj, err := handler.service.CreateProject(ctx, spaceID, &contributions.CreateProjectRequest{
		Title: "P", Description: "d", CreatedBy: "u",
	})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}

	plan, err := handler.service.CreateImplementationPlan(ctx, spaceID, &contributions.CreateImplementationPlanRequest{
		ProjectID: proj.ID, ProjectLeadID: "u",
	})
	if err != nil {
		t.Fatalf("CreateImplementationPlan: %v", err)
	}
	plan.SignedOff = true
	now := time.Now()
	plan.SignedOffAt = &now
	if err := handler.service.SaveImplementationPlan(ctx, spaceID, plan); err != nil {
		t.Fatalf("SaveImplementationPlan: %v", err)
	}

	contrib, err := handler.service.CreateContribution(ctx, spaceID, &contributions.CreateContributionRequest{
		ProjectID: proj.ID, Title: "C", Description: "d", ContributionType: "development", CreatedBy: "u",
		Objectives: []string{"o"}, Deliverables: []string{"d"}, AcceptanceCriteria: []string{"a"},
	})
	if err != nil {
		t.Fatalf("CreateContribution: %v", err)
	}
	contrib.Status = contributions.ContribApproved
	if err := handler.service.SaveContribution(ctx, spaceID, contrib); err != nil {
		t.Fatalf("SaveContribution: %v", err)
	}

	proof := &contributions.Proof{
		V:       "matou-proof/v1",
		Action:  "contribution_signoff",
		Subject: contrib.ID,
		Space:   "community",
		Value:   "signed_off",
		Dt:      now.Format(time.RFC3339),
		AID:     "steward-1", // must match X-User-AID: ValidateConsistency requires signer == actor
		Sig:     "0Bsig123",
	}
	body, _ := json.Marshal(map[string]interface{}{"proof": proof})

	req := httptest.NewRequest(http.MethodPost, "/api/v1/contributions/"+contrib.ID+"/sign-off", bytes.NewReader(body))
	req.Header.Set("X-User-AID", "steward-1")
	req = req.WithContext(context.WithValue(req.Context(), ctxUserAID, "steward-1"))
	w := httptest.NewRecorder()
	handler.HandleSignOff(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	saved, err := handler.service.GetContribution(ctx, spaceID, contrib.ID)
	if err != nil {
		t.Fatalf("GetContribution: %v", err)
	}
	if saved.SignOffProof == nil {
		t.Fatal("expected proof to be persisted on the contribution")
	}
	if saved.SignOffProof.Sig != proof.Sig || saved.SignOffProof.AID != proof.AID || saved.SignOffProof.Action != proof.Action {
		t.Errorf("persisted proof mismatch: got %+v, want %+v", saved.SignOffProof, proof)
	}
}

// TestContributionsHandler_SignOff_NoBody verifies that HandleSignOff tolerates
// an absent request body (proof is optional) without erroring on decode.
func TestContributionsHandler_SignOff_NoBody(t *testing.T) {
	handler := setupTestContributionsHandler()
	ctx := context.Background()
	spaceID := "community"

	proj, _ := handler.service.CreateProject(ctx, spaceID, &contributions.CreateProjectRequest{
		Title: "P", Description: "d", CreatedBy: "u",
	})
	plan, _ := handler.service.CreateImplementationPlan(ctx, spaceID, &contributions.CreateImplementationPlanRequest{
		ProjectID: proj.ID, ProjectLeadID: "u",
	})
	plan.SignedOff = true
	now := time.Now()
	plan.SignedOffAt = &now
	_ = handler.service.SaveImplementationPlan(ctx, spaceID, plan)

	contrib, _ := handler.service.CreateContribution(ctx, spaceID, &contributions.CreateContributionRequest{
		ProjectID: proj.ID, Title: "C", Description: "d", ContributionType: "development", CreatedBy: "u",
		Objectives: []string{"o"}, Deliverables: []string{"d"}, AcceptanceCriteria: []string{"a"},
	})
	contrib.Status = contributions.ContribApproved
	_ = handler.service.SaveContribution(ctx, spaceID, contrib)

	req := httptest.NewRequest(http.MethodPost, "/api/v1/contributions/"+contrib.ID+"/sign-off", nil)
	req.Header.Set("X-User-AID", "steward-1")
	req = req.WithContext(context.WithValue(req.Context(), ctxUserAID, "steward-1"))
	w := httptest.NewRecorder()
	handler.HandleSignOff(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	saved, err := handler.service.GetContribution(ctx, spaceID, contrib.ID)
	if err != nil {
		t.Fatalf("GetContribution: %v", err)
	}
	if saved.SignOffProof != nil {
		t.Errorf("expected no proof when none was sent, got %+v", saved.SignOffProof)
	}
}

func TestContributionsHandler_UpdateAssignedContributorID(t *testing.T) {
	handler := setupTestContributionsHandler()

	// Create a contribution to update
	createBody, _ := json.Marshal(map[string]interface{}{
		"project_id": "proj-1", "title": "Sub Task", "description": "Sub task desc",
		"contribution_type": "technical", "priority": "medium", "created_by": "lead-1",
		"objectives": []string{"o"}, "deliverables": []string{"d"},
		"acceptance_criteria": []string{"a"}, "skill_requirements": []string{"s"},
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/contributions", bytes.NewReader(createBody))
	w := httptest.NewRecorder()
	handler.HandleCreate(w, req)
	if w.Code != http.StatusCreated {
		t.Fatalf("create failed: %d %s", w.Code, w.Body.String())
	}

	var created map[string]interface{}
	_ = json.Unmarshal(w.Body.Bytes(), &created)
	id := created["id"].(string)

	// Update with a new assigned_contributor_id
	updateBody, _ := json.Marshal(map[string]interface{}{
		"assigned_contributor_id": "new-assignee-aid",
		"change_reason":           "Reassigning to new contributor",
	})
	req = httptest.NewRequest(http.MethodPut, "/api/v1/contributions/"+id, bytes.NewReader(updateBody))
	w = httptest.NewRecorder()
	handler.HandleUpdate(w, req, id)

	if w.Code != http.StatusOK {
		t.Fatalf("update failed: %d %s", w.Code, w.Body.String())
	}

	var updated map[string]interface{}
	_ = json.Unmarshal(w.Body.Bytes(), &updated)
	// The model serialises AssignedContributorID as "assigned_contributor"
	if updated["assigned_contributor"] != "new-assignee-aid" {
		t.Errorf("expected assigned_contributor = new-assignee-aid, got %v", updated["assigned_contributor"])
	}
}

// createContribForUpdate creates a contribution with a budget and estimated
// duration set, returning the handler and the new contribution's id.
func createContribForUpdate(t *testing.T, budget string, estimate int) (*ContributionsHandler, string) {
	t.Helper()
	handler := setupTestContributionsHandler()
	createBody, _ := json.Marshal(map[string]interface{}{
		"project_id": "proj-1", "title": "Planned Task", "description": "Has a budget",
		"contribution_type": "technical", "priority": "medium", "created_by": "lead-1",
		"objectives": []string{"o"}, "deliverables": []string{"d"},
		"acceptance_criteria": []string{"a"}, "skill_requirements": []string{"s"},
		"budget": budget, "estimated_duration": estimate,
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/contributions", bytes.NewReader(createBody))
	w := httptest.NewRecorder()
	handler.HandleCreate(w, req)
	if w.Code != http.StatusCreated {
		t.Fatalf("create failed: %d %s", w.Code, w.Body.String())
	}
	var created map[string]interface{}
	_ = json.Unmarshal(w.Body.Bytes(), &created)
	return handler, created["id"].(string)
}

func getContrib(t *testing.T, handler *ContributionsHandler, id string) map[string]interface{} {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/contributions/"+id, nil)
	w := httptest.NewRecorder()
	handler.HandleGet(w, req, id)
	if w.Code != http.StatusOK {
		t.Fatalf("get failed: %d %s", w.Code, w.Body.String())
	}
	var got map[string]interface{}
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	return got
}

// #747 — clearing Budget (to "") and Estimated Hours (to 0) must persist the
// cleared value, not silently revert to the old one.
func TestContributionsHandler_UpdateClearsBudgetAndEstimate(t *testing.T) {
	handler, id := createContribForUpdate(t, "500", 10)

	// Sanity: the contribution starts with the set values.
	before := getContrib(t, handler, id)
	if before["budget"] != "500" {
		t.Fatalf("setup: expected budget 500, got %v", before["budget"])
	}
	if before["estimated_duration"] != float64(10) {
		t.Fatalf("setup: expected estimated_duration 10, got %v", before["estimated_duration"])
	}

	// Clear both fields: budget -> "" (present, empty), estimated_duration -> 0.
	updateBody, _ := json.Marshal(map[string]interface{}{
		"budget": "", "estimated_duration": 0,
	})
	req := httptest.NewRequest(http.MethodPut, "/api/v1/contributions/"+id, bytes.NewReader(updateBody))
	w := httptest.NewRecorder()
	handler.HandleUpdate(w, req, id)
	if w.Code != http.StatusOK {
		t.Fatalf("update failed: %d %s", w.Code, w.Body.String())
	}

	after := getContrib(t, handler, id)
	// budget is `omitempty`, so a cleared "" is absent from the response.
	if b, ok := after["budget"]; ok && b != "" {
		t.Errorf("expected cleared budget, got %v", b)
	}
	if after["estimated_duration"] != float64(0) {
		t.Errorf("expected cleared estimated_duration 0, got %v", after["estimated_duration"])
	}
}

// #747 — a non-empty budget / non-zero estimate must still save.
func TestContributionsHandler_UpdateSetsBudgetAndEstimate(t *testing.T) {
	handler, id := createContribForUpdate(t, "", 0)

	updateBody, _ := json.Marshal(map[string]interface{}{
		"budget": "1200", "estimated_duration": 40,
	})
	req := httptest.NewRequest(http.MethodPut, "/api/v1/contributions/"+id, bytes.NewReader(updateBody))
	w := httptest.NewRecorder()
	handler.HandleUpdate(w, req, id)
	if w.Code != http.StatusOK {
		t.Fatalf("update failed: %d %s", w.Code, w.Body.String())
	}

	after := getContrib(t, handler, id)
	if after["budget"] != "1200" {
		t.Errorf("expected budget 1200, got %v", after["budget"])
	}
	if after["estimated_duration"] != float64(40) {
		t.Errorf("expected estimated_duration 40, got %v", after["estimated_duration"])
	}
}

// #747 — partial-update semantics: a key the form does not send must leave that
// field unchanged (so an edit that touches only the title doesn't wipe budget).
func TestContributionsHandler_UpdateOmittedFieldsUnchanged(t *testing.T) {
	handler, id := createContribForUpdate(t, "750", 20)

	updateBody, _ := json.Marshal(map[string]interface{}{
		"title": "Renamed Task",
	})
	req := httptest.NewRequest(http.MethodPut, "/api/v1/contributions/"+id, bytes.NewReader(updateBody))
	w := httptest.NewRecorder()
	handler.HandleUpdate(w, req, id)
	if w.Code != http.StatusOK {
		t.Fatalf("update failed: %d %s", w.Code, w.Body.String())
	}

	after := getContrib(t, handler, id)
	if after["title"] != "Renamed Task" {
		t.Errorf("expected title updated, got %v", after["title"])
	}
	if after["budget"] != "750" {
		t.Errorf("expected budget unchanged at 750, got %v", after["budget"])
	}
	if after["estimated_duration"] != float64(20) {
		t.Errorf("expected estimated_duration unchanged at 20, got %v", after["estimated_duration"])
	}
}

// recordingNotifier captures ContribNotifications for assertions.
type recordingNotifier struct {
	sent []*ContribNotification
}

func (n *recordingNotifier) Notify(c *ContribNotification) error {
	n.sent = append(n.sent, c)
	return nil
}

// setupSubmittedForEdit creates a contribution assigned to contributor-1 that
// has been submitted (needs_review), approved by reviewer-1, and returns the
// handler plus its id.
func setupSubmittedForEdit(t *testing.T) (*ContributionsHandler, *recordingNotifier, chan SSEEvent, string) {
	t.Helper()
	store := contributions.NewMockStore()
	svc := contributions.NewService(store)
	notifier := &recordingNotifier{}
	handler := NewContributionsHandler(svc, nil, notifier)
	broker := NewEventBroker()
	handler.SetBroker(broker)
	events := broker.Subscribe()

	ctx := context.Background()
	c, err := svc.CreateContribution(ctx, "community", &contributions.CreateContributionRequest{
		ProjectID: "proj-1", Title: "Task", Description: "Do it",
		ContributionType: "technical", Priority: "low", CreatedBy: "lead-1",
		Objectives: []string{"o"}, Deliverables: []string{"d"},
		AcceptanceCriteria: []string{"a"}, SkillRequirements: []string{"s"},
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	_, _ = svc.TransitionContribution(ctx, "community", c.ID, contributions.ContribConfirmed)
	_, _ = svc.AssignContributor(ctx, "community", c.ID, "contributor-1")
	if _, err := svc.SubmitEvidence(ctx, "community", c.ID, "contributor-1", contributions.SubmitEvidenceRequest{CompletionNotes: "done"}); err != nil {
		t.Fatalf("submit: %v", err)
	}
	approved, err := svc.ReviewContribution(ctx, "community", c.ID, contributions.ReviewRequest{Decision: "approved"})
	if err != nil {
		t.Fatalf("approve: %v", err)
	}
	approved.ReviewedBy = "reviewer-1"
	if err := svc.SaveContribution(ctx, "community", approved); err != nil {
		t.Fatalf("save: %v", err)
	}
	return handler, notifier, events, c.ID
}

func editEvidenceRequest(id, actor string) *http.Request {
	body, _ := json.Marshal(map[string]interface{}{"completion_notes": "revised"})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/contributions/"+id+"/edit-evidence", bytes.NewReader(body))
	req.Header.Set("X-User-AID", actor)
	return req.WithContext(context.WithValue(req.Context(), ctxUserAID, actor))
}

// setupForComment creates a shared contribution and returns the handler, its
// notifier, the SSE channel, and the contribution id.
func setupForComment(t *testing.T) (*ContributionsHandler, *recordingNotifier, chan SSEEvent, string) {
	t.Helper()
	store := contributions.NewMockStore()
	svc := contributions.NewService(store)
	notifier := &recordingNotifier{}
	handler := NewContributionsHandler(svc, nil, notifier)
	broker := NewEventBroker()
	handler.SetBroker(broker)
	events := broker.Subscribe()

	c, err := svc.CreateContribution(context.Background(), "community", &contributions.CreateContributionRequest{
		ProjectID: "proj-1", Title: "Weave the net", Description: "Do it",
		ContributionType: "technical", Priority: "low", CreatedBy: "lead-1",
		Objectives: []string{"o"}, Deliverables: []string{"d"},
		AcceptanceCriteria: []string{"a"}, SkillRequirements: []string{"s"},
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	return handler, notifier, events, c.ID
}

func addCommentRequest(id string, body map[string]interface{}) *http.Request {
	b, _ := json.Marshal(body)
	return httptest.NewRequest(http.MethodPost, "/api/v1/contributions/"+id+"/comments", bytes.NewReader(b))
}

func TestContributionsHandler_AddComment_NotifiesMentionedPeople(t *testing.T) {
	handler, notifier, events, id := setupForComment(t)

	w := httptest.NewRecorder()
	handler.HandleAddComment(w, addCommentRequest(id, map[string]interface{}{
		"user_id":   "author-1",
		"user_name": "Author",
		"text":      "hey @[person:EAlice|Alice] and @[person:EBob|Bob]",
		// Alice and Bob are mentioned; the author mentions themself and repeats
		// Alice — neither should produce a (duplicate/self) notification.
		"mentioned_aids": []string{"EAlice", "EBob", "EAlice", "author-1"},
	}), id)
	if w.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %s", w.Code, w.Body.String())
	}

	// The comment persisted its resolved AIDs.
	var created contributions.ContributionComment
	_ = json.Unmarshal(w.Body.Bytes(), &created)
	if len(created.MentionedAIDs) != 4 {
		t.Errorf("mentioned_aids not round-tripped: %v", created.MentionedAIDs)
	}

	// Exactly Alice and Bob are notified, once each, with the mention type and
	// the contribution title in the message.
	recipients := map[string]int{}
	for _, n := range notifier.sent {
		if n.Type != "contribution:mentioned" {
			t.Errorf("notification type = %s, want contribution:mentioned", n.Type)
		}
		if n.EntityID != id || n.EntityType != "contribution" {
			t.Errorf("unexpected entity: %s/%s", n.EntityType, n.EntityID)
		}
		if !bytes.Contains([]byte(n.Message), []byte("Weave the net")) {
			t.Errorf("message missing contribution title: %q", n.Message)
		}
		recipients[n.RecipientID]++
	}
	if recipients["EAlice"] != 1 || recipients["EBob"] != 1 || recipients["author-1"] != 0 || len(recipients) != 2 {
		t.Errorf("recipients = %v, want {EAlice:1, EBob:1}", recipients)
	}

	// The generic comment_added SSE still fires.
	select {
	case ev := <-events:
		if ev.Type != "contribution:comment_added" {
			t.Errorf("event type = %s, want contribution:comment_added", ev.Type)
		}
	default:
		t.Error("expected a comment_added SSE broadcast")
	}
}

func TestContributionsHandler_AddComment_NoMentionsNoNotifications(t *testing.T) {
	handler, notifier, _, id := setupForComment(t)

	w := httptest.NewRecorder()
	handler.HandleAddComment(w, addCommentRequest(id, map[string]interface{}{
		"user_id":   "author-1",
		"user_name": "Author",
		"text":      "just a plain comment",
	}), id)
	if w.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %s", w.Code, w.Body.String())
	}
	if len(notifier.sent) != 0 {
		t.Errorf("no notifications expected without mentions, got %d", len(notifier.sent))
	}
}

func TestContributionsHandler_EditEvidence_NonOwnerForbidden(t *testing.T) {
	handler, notifier, events, id := setupSubmittedForEdit(t)

	for _, actor := range []string{"lead-1", "reviewer-1", "", "stranger"} {
		w := httptest.NewRecorder()
		handler.HandleEditEvidence(w, editEvidenceRequest(id, actor))
		if w.Code != http.StatusForbidden {
			t.Errorf("actor %q: expected 403, got %d: %s", actor, w.Code, w.Body.String())
		}
	}
	if len(notifier.sent) != 0 {
		t.Errorf("no notifications expected on rejected edit, got %d", len(notifier.sent))
	}
	select {
	case ev := <-events:
		t.Errorf("no SSE event expected on rejected edit, got %s", ev.Type)
	default:
	}
}

func TestContributionsHandler_EditEvidence_OwnerNotifiesAndBroadcasts(t *testing.T) {
	handler, notifier, events, id := setupSubmittedForEdit(t)

	w := httptest.NewRecorder()
	handler.HandleEditEvidence(w, editEvidenceRequest(id, "contributor-1"))
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var resp contributions.Contribution
	_ = json.Unmarshal(w.Body.Bytes(), &resp)
	if resp.Status != contributions.ContribNeedsReview {
		t.Errorf("status = %s, want needs_review", resp.Status)
	}
	if resp.EvidenceEditedAt == nil {
		t.Error("evidence_edited_at should be set")
	}

	// SSE broadcast so open views refresh.
	select {
	case ev := <-events:
		if ev.Type != "contribution:evidence_edited" {
			t.Errorf("event type = %s, want contribution:evidence_edited", ev.Type)
		}
		data := ev.Data.(map[string]string)
		if data["contribution_id"] != id || data["previous_status"] != "approved" || data["status"] != "needs_review" {
			t.Errorf("unexpected event data: %v", data)
		}
	default:
		t.Error("expected an SSE broadcast on edit")
	}

	// Lead AND the reviewer whose approval was voided are notified; the
	// editor is not.
	recipients := map[string]bool{}
	for _, n := range notifier.sent {
		if n.Type != "contribution:evidence_edited" {
			t.Errorf("notification type = %s", n.Type)
		}
		recipients[n.RecipientID] = true
	}
	if !recipients["lead-1"] || !recipients["reviewer-1"] || recipients["contributor-1"] || len(recipients) != 2 {
		t.Errorf("recipients = %v, want {lead-1, reviewer-1}", recipients)
	}
}

func TestContributionsHandler_Reorder(t *testing.T) {
	handler := setupTestContributionsHandler()
	ctx := context.Background()
	spaceID := resolveCommunitySpaceID(httptest.NewRequest(http.MethodGet, "/", nil), handler.spaceManager)

	proj, err := handler.service.CreateProject(ctx, spaceID, &contributions.CreateProjectRequest{Title: "P", Description: "d", CreatedBy: "u"})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	plan, err := handler.service.CreateImplementationPlan(ctx, spaceID, &contributions.CreateImplementationPlanRequest{ProjectID: proj.ID, ProjectLeadID: "u"})
	if err != nil {
		t.Fatalf("CreateImplementationPlan: %v", err)
	}
	ms, err := handler.service.AddMilestone(ctx, spaceID, "u", &contributions.CreateMilestoneRequest{ImplementationPlanID: plan.ID, Title: "M", Duration: "1w"})
	if err != nil {
		t.Fatalf("AddMilestone: %v", err)
	}
	mk := func(title string) *contributions.Contribution {
		c, err := handler.service.CreateContribution(ctx, spaceID, &contributions.CreateContributionRequest{
			ProjectID: proj.ID, MilestoneID: ms.MilestoneID, Title: title, Description: "d",
			ContributionType: contributions.ProposalTypeTechnical, Priority: contributions.PriorityMedium,
			CreatedBy: "u", Objectives: []string{"o"}, Deliverables: []string{"d"},
			AcceptanceCriteria: []string{"a"}, SkillRequirements: []string{"s"},
		})
		if err != nil {
			t.Fatalf("CreateContribution: %v", err)
		}
		return c
	}
	a, b, c := mk("A"), mk("B"), mk("C")

	body, _ := json.Marshal(map[string]interface{}{"ordered_ids": []string{c.ID, a.ID, b.ID}})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/contributions/"+b.ID+"/reorder", bytes.NewReader(body))
	w := httptest.NewRecorder()
	handler.HandleReorder(w, req, b.ID)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	gotA, _ := handler.service.GetContribution(ctx, spaceID, a.ID)
	gotB, _ := handler.service.GetContribution(ctx, spaceID, b.ID)
	gotC, _ := handler.service.GetContribution(ctx, spaceID, c.ID)
	if gotC.SortOrder == nil || *gotC.SortOrder != 0 || gotA.SortOrder == nil || *gotA.SortOrder != 1 || gotB.SortOrder == nil || *gotB.SortOrder != 2 {
		t.Fatalf("reorder not persisted: C=%v A=%v B=%v", gotC.SortOrder, gotA.SortOrder, gotB.SortOrder)
	}

	// A bad reorder list (missing a sibling) is a 400.
	body, _ = json.Marshal(map[string]interface{}{"ordered_ids": []string{c.ID}})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/contributions/"+b.ID+"/reorder", bytes.NewReader(body))
	w = httptest.NewRecorder()
	handler.HandleReorder(w, req, b.ID)
	if w.Code != http.StatusBadRequest {
		t.Errorf("expected 400 for bad reorder list, got %d", w.Code)
	}
}

func TestContributionsHandler_Move(t *testing.T) {
	handler := setupTestContributionsHandler()
	ctx := context.Background()
	spaceID := resolveCommunitySpaceID(httptest.NewRequest(http.MethodGet, "/", nil), handler.spaceManager)

	proj, err := handler.service.CreateProject(ctx, spaceID, &contributions.CreateProjectRequest{Title: "P", Description: "d", CreatedBy: "u"})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	plan, err := handler.service.CreateImplementationPlan(ctx, spaceID, &contributions.CreateImplementationPlanRequest{ProjectID: proj.ID, ProjectLeadID: "u"})
	if err != nil {
		t.Fatalf("CreateImplementationPlan: %v", err)
	}
	ms1, err := handler.service.AddMilestone(ctx, spaceID, "u", &contributions.CreateMilestoneRequest{ImplementationPlanID: plan.ID, Title: "M1", Duration: "1w"})
	if err != nil {
		t.Fatalf("AddMilestone M1: %v", err)
	}
	ms2, err := handler.service.AddMilestone(ctx, spaceID, "u", &contributions.CreateMilestoneRequest{ImplementationPlanID: plan.ID, Title: "M2", Duration: "1w"})
	if err != nil {
		t.Fatalf("AddMilestone M2: %v", err)
	}
	mk := func(title, milestoneID, parentID string) *contributions.Contribution {
		c, err := handler.service.CreateContribution(ctx, spaceID, &contributions.CreateContributionRequest{
			ProjectID: proj.ID, MilestoneID: milestoneID, ParentContributionID: parentID, Title: title, Description: "d",
			ContributionType: contributions.ProposalTypeTechnical, Priority: contributions.PriorityMedium,
			CreatedBy: "u", Objectives: []string{"o"}, Deliverables: []string{"d"},
			AcceptanceCriteria: []string{"a"}, SkillRequirements: []string{"s"},
		})
		if err != nil {
			t.Fatalf("CreateContribution: %v", err)
		}
		return c
	}
	top := mk("Top", ms1.MilestoneID, "")
	sub := mk("Sub", "", top.ID)

	// A top-level contribution moves to the target milestone (200).
	body, _ := json.Marshal(map[string]interface{}{"milestone_id": ms2.MilestoneID})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/contributions/"+top.ID+"/move", bytes.NewReader(body))
	w := httptest.NewRecorder()
	handler.HandleMove(w, req, top.ID)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}
	got, _ := handler.service.GetContribution(ctx, spaceID, top.ID)
	if got.MilestoneID != ms2.MilestoneID {
		t.Errorf("contribution milestone = %q, want %q", got.MilestoneID, ms2.MilestoneID)
	}

	// Moving a sub-contribution is rejected at the API (400).
	body, _ = json.Marshal(map[string]interface{}{"milestone_id": ms2.MilestoneID})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/contributions/"+sub.ID+"/move", bytes.NewReader(body))
	w = httptest.NewRecorder()
	handler.HandleMove(w, req, sub.ID)
	if w.Code != http.StatusBadRequest {
		t.Errorf("expected 400 moving a sub-contribution, got %d", w.Code)
	}

	// A missing milestone_id is a 400.
	req = httptest.NewRequest(http.MethodPost, "/api/v1/contributions/"+top.ID+"/move", bytes.NewReader([]byte(`{}`)))
	w = httptest.NewRecorder()
	handler.HandleMove(w, req, top.ID)
	if w.Code != http.StatusBadRequest {
		t.Errorf("expected 400 for missing milestone_id, got %d", w.Code)
	}
}

// HandleClose (#844): 409 while a sub-contribution is not rewarded, 200 and a
// $0 rewarded parent once every sub-contribution is rewarded.
func TestContributionsHandler_Close_ParentAtZero(t *testing.T) {
	handler := setupTestContributionsHandler()
	ctx := context.Background()
	spaceID := "community"
	mk := func(parent string) *contributions.Contribution {
		c, err := handler.service.CreateContribution(ctx, spaceID, &contributions.CreateContributionRequest{
			ProjectID: "p", Title: "C", Description: "d", ContributionType: "development", CreatedBy: "u",
			Objectives: []string{"o"}, Deliverables: []string{"d"}, AcceptanceCriteria: []string{"a"},
			ParentContributionID: parent,
		})
		if err != nil {
			t.Fatalf("CreateContribution: %v", err)
		}
		return c
	}
	parent := mk("")
	child := mk(parent.ID)

	post := func() *httptest.ResponseRecorder {
		proof := &contributions.Proof{V: "matou-proof/v1", Action: "contribution_close", Subject: parent.ID,
			Space: spaceID, Value: "rewarded", Dt: time.Now().Format(time.RFC3339), AID: "lead-1", Sig: "0Bsig"}
		body, _ := json.Marshal(map[string]interface{}{"reason": "all sub-contributions paid", "proof": proof})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/contributions/"+parent.ID+"/close", bytes.NewReader(body))
		req = req.WithContext(context.WithValue(req.Context(), ctxUserAID, "lead-1"))
		w := httptest.NewRecorder()
		handler.HandleClose(w, req)
		return w
	}

	if w := post(); w.Code != http.StatusConflict {
		t.Fatalf("open child: want 409, got %d: %s", w.Code, w.Body.String())
	}
	child.Status = contributions.ContribRewarded
	if err := handler.service.SaveContribution(ctx, spaceID, child); err != nil {
		t.Fatal(err)
	}
	if w := post(); w.Code != http.StatusOK {
		t.Fatalf("want 200, got %d: %s", w.Code, w.Body.String())
	}
	got, _ := handler.service.GetContribution(ctx, spaceID, parent.ID)
	if got.Status != contributions.ContribRewarded || got.ActualCost != 0 || got.CloseReason == "" {
		t.Errorf("parent not closed without a budget: %+v", got)
	}
}

// TestContributionsHandler_ApproveSub_Broadcasts asserts the approve-sub handler
// broadcasts a status-tracking SSE event (mirroring confirm/offer) so the UI
// refreshes promptly instead of waiting on the slow any-sync event. See #910.
func TestContributionsHandler_ApproveSub_Broadcasts(t *testing.T) {
	newSub := func(t *testing.T, assignee string) (*ContributionsHandler, chan SSEEvent, *contributions.Contribution) {
		t.Helper()
		handler := setupTestContributionsHandler()
		broker := NewEventBroker()
		handler.SetBroker(broker)
		events := broker.Subscribe()
		ctx := context.Background()
		spaceID := resolveCommunitySpaceID(httptest.NewRequest(http.MethodGet, "/", nil), handler.spaceManager)
		parent, err := handler.service.CreateContribution(ctx, spaceID, &contributions.CreateContributionRequest{
			ProjectID: "proj-1", Title: "parent", Description: "p",
			ContributionType: contributions.ProposalTypeTechnical, Priority: contributions.PriorityMedium,
			CreatedBy: "lead-1", Objectives: []string{"o"}, Deliverables: []string{"d"},
			AcceptanceCriteria: []string{"a"},
		})
		if err != nil {
			t.Fatalf("create parent: %v", err)
		}
		child, err := handler.service.CreateContribution(ctx, spaceID, &contributions.CreateContributionRequest{
			ProjectID: "proj-1", Title: "child", Description: "c",
			ContributionType: contributions.ProposalTypeTechnical, Priority: contributions.PriorityMedium,
			CreatedBy: "lead-1", Objectives: []string{"o"}, Deliverables: []string{"d"},
			AcceptanceCriteria: []string{"a"}, ParentContributionID: parent.ID,
			AssignedContributorID: assignee,
		})
		if err != nil {
			t.Fatalf("create child: %v", err)
		}
		return handler, events, child
	}

	approve := func(h *ContributionsHandler, id string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/contributions/"+id+"/approve-sub", nil)
		w := httptest.NewRecorder()
		h.HandleApproveSub(w, req)
		return w
	}

	t.Run("unassigned sub broadcasts contribution:confirmed", func(t *testing.T) {
		handler, events, child := newSub(t, "")
		if w := approve(handler, child.ID); w.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
		}
		select {
		case ev := <-events:
			if ev.Type != "contribution:confirmed" {
				t.Errorf("event type = %s, want contribution:confirmed", ev.Type)
			}
			data, _ := ev.Data.(map[string]string)
			if data["contribution_id"] != child.ID || data["parent_id"] != child.ParentContributionID || data["project_id"] != "proj-1" {
				t.Errorf("event data missing identifiers: %+v", ev.Data)
			}
		default:
			t.Error("expected an SSE broadcast on approve-sub")
		}
	})

	t.Run("assigned sub broadcasts contribution:assigned", func(t *testing.T) {
		handler, events, child := newSub(t, "contributor-1")
		if w := approve(handler, child.ID); w.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
		}
		select {
		case ev := <-events:
			if ev.Type != "contribution:assigned" {
				t.Errorf("event type = %s, want contribution:assigned", ev.Type)
			}
		default:
			t.Error("expected an SSE broadcast on approve-sub")
		}
	})

	t.Run("failed approve broadcasts nothing", func(t *testing.T) {
		handler, events, _ := newSub(t, "")
		// A non-existent id fails; no event should fire.
		if w := approve(handler, "does-not-exist"); w.Code == http.StatusOK {
			t.Fatalf("expected failure for unknown id, got 200")
		}
		select {
		case ev := <-events:
			t.Errorf("no SSE event expected on failed approve, got %s", ev.Type)
		default:
		}
	})
}
