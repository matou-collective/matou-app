// @vitest-environment happy-dom
/**
 * #914 — Editing a contribution while a previous save is still updating in the
 * background closed the form the user had since opened.
 *
 * onContributionSave awaits several network round-trips (update, optional move,
 * a plan+contributions refresh) and only then closes the edit dialog and clears
 * `editingContribution`. If the user opens the edit dialog for a *different*
 * contribution while the first save is in flight, the resolving save used to
 * close that second form unconditionally and discard the user's unsaved edits.
 *
 * The fix captures the contribution id the save is for and only closes/resets
 * the form if it is still editing that same contribution when the save resolves.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { shallowMount, flushPromises } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';

const notify = vi.hoisted(() => vi.fn());
vi.mock('quasar', () => ({ useQuasar: () => ({ notify }) }));

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { id: 'p1' } }),
  useRouter: () => ({ push: vi.fn() }),
}));

import ProjectDetailPage from 'src/pages/Projects/ProjectDetailPage.vue';
import { useProjectsStore } from 'src/stores/projects';
import { useProposalsStore } from 'src/stores/proposals';
import { useContributionsStore } from 'src/stores/contributions';
import { useCommentCursorsStore } from 'src/stores/commentCursors';
import type { Project } from 'src/lib/api/projects';
import type { Contribution } from 'src/lib/api/contributions';

const PROJECT: Project = {
  id: 'p1',
  title: 'Marae Restoration',
  description: 'A project',
  status: 'active',
  created_by: 'someone-else',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
} as Project;

const CONTRIB_A: Contribution = {
  id: 'cA',
  project_id: 'p1',
  title: 'Contribution A',
  status: 'created',
} as unknown as Contribution;

const CONTRIB_B: Contribution = {
  id: 'cB',
  project_id: 'p1',
  title: 'Contribution B',
  status: 'created',
} as unknown as Contribution;

function setupStores() {
  const projects = useProjectsStore();
  const proposals = useProposalsStore();
  const contributions = useContributionsStore();
  const cursors = useCommentCursorsStore();
  vi.spyOn(projects, 'fetchProject').mockResolvedValue(undefined as never);
  vi.spyOn(projects, 'fetchImplementationPlan').mockResolvedValue(undefined as never);
  vi.spyOn(projects, 'fetchProjectContributions').mockResolvedValue(undefined as never);
  vi.spyOn(projects, 'fetchComments').mockResolvedValue(undefined as never);
  vi.spyOn(proposals, 'fetchProposals').mockResolvedValue(undefined as never);
  vi.spyOn(cursors, 'markRead').mockResolvedValue(undefined as never);
  projects.currentProject = { ...PROJECT };
  return { projects, contributions };
}

async function mountPage() {
  const wrapper = shallowMount(ProjectDetailPage, {
    global: { directives: { 'close-popup': {} } },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  setActivePinia(createPinia());
  notify.mockClear();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('#914 concurrent contribution edit', () => {
  it('does not close a second edit form when the first save resolves', async () => {
    const { contributions } = setupStores();
    // Hold the first save open until we release it.
    let resolveUpdate!: (v: unknown) => void;
    vi.spyOn(contributions, 'update').mockImplementation(
      () => new Promise((r) => { resolveUpdate = r; }),
    );

    const wrapper = await mountPage();

    // The user edits contribution A and submits. Its save is now in flight.
    wrapper.vm.editingContribution = { ...CONTRIB_A };
    wrapper.vm.showContribForm = true;
    const savePromise = wrapper.vm.onContributionSave({ title: 'Contribution A v2' });
    await flushPromises();

    // While A's save is still updating, the user opens the edit dialog for B.
    wrapper.vm.editingContribution = { ...CONTRIB_B };
    wrapper.vm.showContribForm = true;

    // A's save resolves in the background.
    resolveUpdate(CONTRIB_A);
    await savePromise;
    await flushPromises();

    // B's form must stay open with B still under edit — the resolving save for A
    // must not close it or wipe the user's unsaved edits.
    expect(wrapper.vm.showContribForm).toBe(true);
    expect(wrapper.vm.editingContribution?.id).toBe('cB');
    // The completed save still reports success.
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'positive', message: 'Contribution updated!' }),
    );

    wrapper.unmount();
  });

  it('still closes the form when the save completes for the contribution on screen', async () => {
    const { contributions } = setupStores();
    vi.spyOn(contributions, 'update').mockResolvedValue(CONTRIB_A as never);

    const wrapper = await mountPage();
    wrapper.vm.editingContribution = { ...CONTRIB_A };
    wrapper.vm.showContribForm = true;

    await wrapper.vm.onContributionSave({ title: 'Contribution A v2' });
    await flushPromises();

    expect(wrapper.vm.showContribForm).toBe(false);
    expect(wrapper.vm.editingContribution).toBeNull();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'positive', message: 'Contribution updated!' }),
    );

    wrapper.unmount();
  });
});
