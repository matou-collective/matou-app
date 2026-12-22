// @vitest-environment happy-dom
/**
 * #909 — "archiving takes long": the confirm-archive dialog kept spinning long
 * after the contribution had already been archived and removed from the list.
 *
 * Root cause: doArchiveContribution bound the dialog's loading spinner to TWO
 * sequential awaits under one flag — (1) the archive request, then (2) a full
 * refetch of the implementation plan AND every project contribution. The spinner
 * only cleared when that second, redundant refetch resolved, even though the
 * archive itself (and the SSE/tree-change watcher's background refresh) had
 * already removed the card.
 *
 * Fix:
 *  - The spinner clears (and the dialog closes) as soon as the archive request
 *    succeeds; the reconciling refetch runs in the background, not under the flag.
 *  - refreshPlanAndContributions coalesces concurrent callers so one archive never
 *    fires two concurrent space-wide refetches.
 *  - On archive failure the dialog stays open, the card is not removed, and the
 *    error is surfaced.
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

const CONTRIB: Contribution = {
  id: 'c1',
  project_id: 'p1',
  title: 'Paint the wharenui',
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

describe('#909 archive spinner is decoupled from the reconciling refetch', () => {
  it('clears the dialog loading state as soon as the archive request succeeds, not after the refetch', async () => {
    const { projects, contributions } = setupStores();
    vi.spyOn(contributions, 'archive').mockResolvedValue(undefined as never);
    // The reconciling refetch never resolves within the assertion window — if the
    // spinner were still bound to it, loading would stay true forever.
    (projects.fetchProjectContributions as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise<void>(() => {}),
    );
    (projects.fetchImplementationPlan as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise<void>(() => {}),
    );

    const wrapper = await mountPage();
    wrapper.vm.archivingContribution = { ...CONTRIB };
    wrapper.vm.showArchiveContrib = true;

    void wrapper.vm.doArchiveContribution();
    await flushPromises();

    expect(contributions.archive).toHaveBeenCalledWith('c1', undefined);
    // The regression: the spinner stayed lit until the full refetch resolved.
    expect(wrapper.vm.archivingContribLoading).toBe(false);
    expect(wrapper.vm.showArchiveContrib).toBe(false);
    expect(wrapper.vm.archivingContribution).toBeNull();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'positive', message: 'Contribution archived.' }),
    );

    wrapper.unmount();
  });

  it('on archive failure keeps the dialog open and does not remove the card', async () => {
    const { contributions } = setupStores();
    vi.spyOn(contributions, 'archive').mockRejectedValue(new Error('boom'));

    const wrapper = await mountPage();
    wrapper.vm.archivingContribution = { ...CONTRIB };
    wrapper.vm.showArchiveContrib = true;

    await wrapper.vm.doArchiveContribution();
    await flushPromises();

    expect(wrapper.vm.archivingContribLoading).toBe(false);
    expect(wrapper.vm.showArchiveContrib).toBe(true);
    expect(wrapper.vm.archivingContribution).not.toBeNull();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'negative' }),
    );

    wrapper.unmount();
  });
});

describe('#909 refreshPlanAndContributions coalesces concurrent refetches', () => {
  it('two concurrent callers trigger a single space-wide refetch', async () => {
    const { projects } = setupStores();
    let resolveContribs!: () => void;
    const gate = new Promise<void>((r) => { resolveContribs = r; });
    (projects.fetchProjectContributions as ReturnType<typeof vi.fn>).mockImplementation(
      () => gate,
    );

    const wrapper = await mountPage();
    (projects.fetchImplementationPlan as ReturnType<typeof vi.fn>).mockClear();
    (projects.fetchProjectContributions as ReturnType<typeof vi.fn>).mockClear();

    // The handler's explicit refresh and the SSE watcher's refresh, both in flight.
    const a = wrapper.vm.refreshPlanAndContributions();
    const b = wrapper.vm.refreshPlanAndContributions();
    await flushPromises();

    // Only ONE concurrent space-wide refetch, not two.
    expect(projects.fetchProjectContributions).toHaveBeenCalledTimes(1);
    expect(projects.fetchImplementationPlan).toHaveBeenCalledTimes(1);

    resolveContribs();
    await Promise.all([a, b]);

    wrapper.unmount();
  });
});
