import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useContributionsStore } from 'src/stores/contributions';
import { useProjectsStore } from 'src/stores/projects';
import type { Contribution } from 'src/lib/api/contributions';

function stub(id: string, extra: Partial<Contribution> = {}): Contribution {
  return {
    id,
    project_id: 'proj-1',
    title: id,
    description: '',
    contribution_type: 'technical',
    priority: 'medium',
    status: 'created',
    objectives: [],
    deliverables: [],
    acceptance_criteria: [],
    skill_requirements: [],
    created_by: 'u',
    created_at: '',
    updated_at: '',
    ...extra,
  };
}

// #910: approving a sub-contribution must flip its status badge at once. The
// badge renders from the PROJECTS store's flat project-contributions list, so
// the approveSub action's optimistic patch has to reach THAT collection, not
// only the contributions store's own list.
describe('contributions store approveSub — optimistic projects-store patch', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.restoreAllMocks();
  });

  it('patches the sub into the projects-store project-contributions list (confirmed)', async () => {
    const approved = stub('sub', { parent_contribution: 'parent', status: 'confirmed' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify(approved), { status: 200 }),
    ));

    const projects = useProjectsStore();
    // The rendered collection: a stale sub still shows 'created'.
    projects.projectContributions = {
      'proj-1': [
        stub('parent', { child_contributions: ['sub'] }),
        stub('sub', { parent_contribution: 'parent', status: 'created' }),
      ],
    };

    const store = useContributionsStore();
    const result = await store.approveSub('sub');

    expect(result.status).toBe('confirmed');
    // The collection the UI actually renders from now shows the new status.
    const rendered = projects.projectContributions['proj-1']!.find(c => c.id === 'sub');
    expect(rendered?.status).toBe('confirmed');
  });

  it('reflects the assigned status when the sub carries an assignee', async () => {
    const approved = stub('sub', {
      parent_contribution: 'parent',
      status: 'assigned',
      assigned_contributor_id: 'contributor-1',
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify(approved), { status: 200 }),
    ));

    const projects = useProjectsStore();
    projects.projectContributions = {
      'proj-1': [stub('sub', { parent_contribution: 'parent', status: 'created' })],
    };

    const store = useContributionsStore();
    await store.approveSub('sub');

    const rendered = projects.projectContributions['proj-1']!.find(c => c.id === 'sub');
    expect(rendered?.status).toBe('assigned');
  });

  it('does not advance the badge when the approve fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'insufficient permissions' }), { status: 403 }),
    ));

    const projects = useProjectsStore();
    projects.projectContributions = {
      'proj-1': [stub('sub', { parent_contribution: 'parent', status: 'created' })],
    };

    const store = useContributionsStore();
    await expect(store.approveSub('sub')).rejects.toThrow('insufficient permissions');

    const rendered = projects.projectContributions['proj-1']!.find(c => c.id === 'sub');
    expect(rendered?.status).toBe('created');
  });
});
