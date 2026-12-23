// @vitest-environment happy-dom
/**
 * #924 — Move a contribution (and its sub-contributions) to another milestone
 * from the contribution's own detail page.
 *
 * The backend move engine, the sub-contribution cascade/rejection and the store
 * `move` action already exist and are tested (backend move_test.go,
 * issue-776-move-store.test.ts). The gap this fixes is purely UI wiring: the
 * standalone contribution-detail edit flow opened the shared edit dialog
 * (CreateContributionDialog) WITHOUT the milestone picker props, so the move
 * offered on the project-detail page could not be performed from a
 * contribution's own detail page.
 *
 * These seam tests assert:
 *  - ContributionDetailPage passes `milestones` + `canMoveMilestone` into the
 *    edit dialog (so the picker can appear), mirroring ProjectDetailPage.
 *  - CreateContributionDialog shows the picker for that contribution-detail
 *    edit flow (top-level, ≥2 milestones, move rights) and hides it for a
 *    sub-contribution.
 *  - A changed milestone routes through the dedicated `move` endpoint (store
 *    `move` action), NOT a plain update carrying milestone_id; an unchanged
 *    milestone does not call `move`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { shallowMount, flushPromises } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';

const notify = vi.hoisted(() => vi.fn());
vi.mock('quasar', () => ({ useQuasar: () => ({ notify }) }));

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { id: 'c1' } }),
  useRouter: () => ({ push: vi.fn() }),
}));

import ContributionDetailPage from 'src/pages/Contributions/ContributionDetailPage.vue';
import CreateContributionDialog from 'src/components/projects/CreateContributionDialog.vue';
import { useProjectsStore } from 'src/stores/projects';
import { useContributionsStore } from 'src/stores/contributions';
import { useIdentityStore } from 'src/stores/identity';
import type { Contribution } from 'src/lib/api/contributions';

const TOP_LEVEL: Contribution = {
  id: 'c1',
  project_id: 'p1',
  milestone_id: 'ms1',
  title: 'Carve the pou',
  status: 'created',
} as unknown as Contribution;

const PLAN = {
  id: 'plan1',
  project_id: 'p1',
  signed_off: false,
  milestones: [
    { milestone_id: 'ms1', title: 'Phase 1', status: 'active' },
    { milestone_id: 'ms2', title: 'Phase 2', status: 'active' },
    { milestone_id: 'ms3', title: 'Old phase', status: 'archived' },
  ],
};

function setupStores() {
  const projects = useProjectsStore();
  const contributions = useContributionsStore();
  const identity = useIdentityStore();

  vi.spyOn(projects, 'fetchProjects').mockResolvedValue(undefined as never);
  vi.spyOn(projects, 'fetchImplementationPlan').mockResolvedValue(undefined as never);
  vi.spyOn(contributions, 'fetchContribution').mockResolvedValue(undefined as never);

  // A community admin may move between milestones on an active project.
  identity.isAdmin = true;
  projects.projects = [{ id: 'p1', title: 'Marae', status: 'active' } as never];
  projects.implementationPlans = { p1: PLAN as never };
  contributions.currentContribution = { ...TOP_LEVEL } as never;

  return { projects, contributions };
}

async function mountPage() {
  const wrapper = shallowMount(ContributionDetailPage, {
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

describe('#924 contribution-detail edit flow surfaces the move picker', () => {
  it('passes the plan milestones (archived excluded) and move rights to the edit dialog', async () => {
    setupStores();
    const wrapper = await mountPage();

    // Derived values the page feeds the dialog.
    expect(wrapper.vm.canMoveMilestone).toBe(true);
    expect(wrapper.vm.milestones.map((m: { milestone_id: string }) => m.milestone_id)).toEqual([
      'ms1',
      'ms2',
    ]);

    // The edit dialog (the first CreateContributionDialog) now receives both
    // props — previously it got neither, so the picker never showed here.
    const editDialog = wrapper.findAllComponents(CreateContributionDialog)[0]!;
    expect(editDialog.props('editing')).toBe(true);
    expect(editDialog.props('canMoveMilestone')).toBe(true);
    expect((editDialog.props('milestones') as unknown[]).length).toBe(2);

    wrapper.unmount();
  });

  it('a changed milestone routes through the move endpoint, not a plain update', async () => {
    const { contributions } = setupStores();
    const update = vi.spyOn(contributions, 'update').mockResolvedValue(TOP_LEVEL as never);
    const move = vi.spyOn(contributions, 'move').mockResolvedValue(TOP_LEVEL as never);

    const wrapper = await mountPage();
    await wrapper.vm.handleEditSubmit({ title: 'Carve the pou', milestone_id: 'ms2' });
    await flushPromises();

    // update must NOT carry milestone_id — that is not a plain-update field.
    expect(update).toHaveBeenCalledWith('c1', expect.not.objectContaining({ milestone_id: expect.anything() }));
    // the move goes through the dedicated endpoint
    expect(move).toHaveBeenCalledWith('c1', 'ms2');

    wrapper.unmount();
  });

  it('an unchanged milestone does not trigger a move', async () => {
    const { contributions } = setupStores();
    vi.spyOn(contributions, 'update').mockResolvedValue(TOP_LEVEL as never);
    const move = vi.spyOn(contributions, 'move').mockResolvedValue(TOP_LEVEL as never);

    const wrapper = await mountPage();
    await wrapper.vm.handleEditSubmit({ title: 'Carve the pou', milestone_id: 'ms1' });
    await flushPromises();

    expect(move).not.toHaveBeenCalled();

    wrapper.unmount();
  });
});

describe('#924 CreateContributionDialog milestone picker gating', () => {
  function mountDialog(contribution: Contribution, canMoveMilestone: boolean) {
    return shallowMount(CreateContributionDialog, {
      props: {
        modelValue: true,
        projectId: 'p1',
        milestoneId: contribution.milestone_id,
        milestones: [
          { milestone_id: 'ms1', title: 'Phase 1' },
          { milestone_id: 'ms2', title: 'Phase 2' },
        ],
        canMoveMilestone,
        editing: true,
        contribution,
      },
      global: { directives: { 'close-popup': {} } },
    });
  }

  it('shows the picker for a top-level contribution with move rights and ≥2 milestones', () => {
    const wrapper = mountDialog(TOP_LEVEL, true);
    expect(wrapper.vm.showMilestonePicker).toBe(true);
    wrapper.unmount();
  });

  it('hides the picker for a sub-contribution (its milestone follows its parent)', () => {
    const sub = { ...TOP_LEVEL, id: 'sub1', parent_contribution: 'c1' } as unknown as Contribution;
    const wrapper = mountDialog(sub, true);
    expect(wrapper.vm.showMilestonePicker).toBe(false);
    wrapper.unmount();
  });

  it('hides the picker without move rights', () => {
    const wrapper = mountDialog(TOP_LEVEL, false);
    expect(wrapper.vm.showMilestonePicker).toBe(false);
    wrapper.unmount();
  });
});
