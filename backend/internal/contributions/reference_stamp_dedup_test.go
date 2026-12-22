package contributions

import (
	"context"
	"encoding/json"
	"testing"
)

// countingStore wraps an ObjectStore and counts List calls per object type, so
// a test can assert how many times StampReferences re-reads the (expensive,
// CRDT-rebuilding) plan and contribution sets.
type countingStore struct {
	inner ObjectStore
	lists map[string]int
}

func newCountingStore(inner ObjectStore) *countingStore {
	return &countingStore{inner: inner, lists: map[string]int{}}
}

func (c *countingStore) Save(spaceID, objectID, objectType string, data interface{}) error {
	return c.inner.Save(spaceID, objectID, objectType, data)
}
func (c *countingStore) Get(spaceID, objectID string, dest interface{}) error {
	return c.inner.Get(spaceID, objectID, dest)
}
func (c *countingStore) List(spaceID, objectType string) ([]json.RawMessage, error) {
	c.lists[objectType]++
	return c.inner.List(spaceID, objectType)
}
func (c *countingStore) Delete(spaceID, objectID string) error {
	return c.inner.Delete(spaceID, objectID)
}

// TestStampReferences_SinglePassAcrossProjects is the Part B measurement for
// #923: StampReferences must list implementation plans and contributions at
// most once per call, no matter how many distinct projects the passed
// contributions span. Before the fix the work was grouped by project and both
// expensive lists ran once per project (P contributions-lists + P plans-lists);
// after it they run exactly once.
func TestStampReferences_SinglePassAcrossProjects(t *testing.T) {
	ctx := context.Background()
	backing := NewMockStore()
	svc := NewService(backing)
	spaceID := "s"

	const projectCount = 4
	var all []*Contribution
	for p := 0; p < projectCount; p++ {
		projID, msID := setupReorderPlan(ctx, t, svc, spaceID)
		a := createContrib(ctx, t, svc, spaceID, &CreateContributionRequest{ProjectID: projID, MilestoneID: msID, Title: "A"})
		b := createContrib(ctx, t, svc, spaceID, &CreateContributionRequest{ProjectID: projID, MilestoneID: msID, Title: "B"})
		all = append(all, a, b)
	}

	// Count list calls only for the stamping pass itself.
	counting := newCountingStore(backing)
	svc.store = counting

	svc.StampReferences(ctx, spaceID, all)

	if got := counting.lists["contribution"]; got != 1 {
		t.Errorf("contribution List called %d times, want 1 (single pass across %d projects)", got, projectCount)
	}
	if got := counting.lists["implementation_plan"]; got != 1 {
		t.Errorf("implementation_plan List called %d times, want 1 (single pass across %d projects)", got, projectCount)
	}

	// Correctness is preserved: every project's contributions are stamped with
	// their derived references, independently of project ordering.
	for _, c := range all {
		if c.Reference != "1.1.0" && c.Reference != "1.2.0" {
			t.Errorf("contribution %s in project %s got reference %q, want 1.1.0 or 1.2.0", c.ID, c.ProjectID, c.Reference)
		}
	}
}
