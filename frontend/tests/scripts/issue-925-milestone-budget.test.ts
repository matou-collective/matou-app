// @vitest-environment happy-dom
/**
 * #925 — Milestone card: estimated vs actual budget.
 *
 * The milestone card used to render a pill labelled "Actual" whose value was a
 * client-side sum of each contribution's free-text *budget estimate*. That is a
 * projection, not recorded spend, so the label was wrong.
 *
 * The fix:
 *   - relabels the estimate-sum pill "Estimated" (it is a projection), and
 *   - adds a genuinely-actual "Actual" pill that reads `milestone.actual_cost`
 *     — the backend aggregate of the Actual Cost amounts contributors submit
 *     with their evidence (Service.recomputeMilestoneActualCost). It reads 0
 *     until evidence is submitted; it never falls back to the estimate sum.
 *
 * Amount visibility is preserved (#314): the Actual aggregate is only shown to
 * callers who may see contribution amounts (admins, the project's lead/steward),
 * mirroring the contribution-level Actual Cost card.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';

import MilestoneCard from 'src/components/projects/MilestoneCard.vue';
import { formatCurrency } from 'src/lib/milestoneBudget';
import { useIdentityStore } from 'src/stores/identity';
import type { Milestone, Contribution } from 'src/types/projects';

const PROJECT_ID = 'proj-1';

function makeContribution(id: string, budget: string): Contribution {
  return {
    id,
    contribution_id: id,
    title: `Contribution ${id}`,
    status: 'confirmed',
    budget,
  } as unknown as Contribution;
}

function makeMilestone(overrides: Partial<Milestone>): Milestone {
  return {
    milestone_id: 'ms-1',
    implementation_plan_id: 'plan-1',
    project_id: PROJECT_ID,
    title: 'Milestone One',
    duration: '2 weeks',
    budget_allocation: 1000,
    actual_cost: 0,
    contributions: [],
    ...overrides,
  } as Milestone;
}

function mountCard(milestone: Milestone) {
  return shallowMount(MilestoneCard, {
    props: { milestone, milestoneNumber: 1, projectId: PROJECT_ID },
    global: { stubs: { 'q-tooltip': true, 'q-btn': true } },
  });
}

function setAdmin(isAdmin: boolean) {
  const identity = useIdentityStore();
  (identity as unknown as { isAdmin: boolean }).isAdmin = isAdmin;
  (identity as unknown as { currentAID: unknown }).currentAID = {
    prefix: 'ESomeMemberPrefix00000000000000000000000000',
  };
}

beforeEach(() => {
  setActivePinia(createPinia());
});

describe('#925 milestone card estimated vs actual', () => {
  it('shows the estimate sum under an "Estimated" label, never "Actual"', () => {
    setAdmin(true);
    const milestone = makeMilestone({
      actual_cost: 0,
      contributions: [makeContribution('c1', '300'), makeContribution('c2', '200')],
    });
    const wrapper = mountCard(milestone);

    const estimated = wrapper.find('[data-testid="milestone-estimated"]');
    expect(estimated.exists()).toBe(true);
    // Sum of the contribution budget estimates (300 + 200).
    expect(estimated.text()).toContain('Estimated:');
    expect(estimated.text()).toContain(formatCurrency(500));
    // The estimate figure is never labelled "Actual".
    expect(estimated.text()).not.toContain('Actual');

    wrapper.unmount();
  });

  it('shows the Actual pill from milestone.actual_cost, not the estimate sum', () => {
    setAdmin(true);
    const milestone = makeMilestone({
      // Evidence-sourced real spend differs from the 500 estimate sum.
      actual_cost: 420,
      contributions: [makeContribution('c1', '300'), makeContribution('c2', '200')],
    });
    const wrapper = mountCard(milestone);

    const actual = wrapper.find('[data-testid="milestone-actual"]');
    expect(actual.exists()).toBe(true);
    expect(actual.text()).toContain('Actual:');
    expect(actual.text()).toContain(formatCurrency(420));
    // It must NOT echo the estimate sum.
    expect(actual.text()).not.toContain(formatCurrency(500));

    wrapper.unmount();
  });

  it('reads 0 for Actual when no evidence has been submitted (no estimate fallback)', () => {
    setAdmin(true);
    const milestone = makeMilestone({
      actual_cost: 0,
      contributions: [makeContribution('c1', '300'), makeContribution('c2', '200')],
    });
    const wrapper = mountCard(milestone);

    const actual = wrapper.find('[data-testid="milestone-actual"]');
    expect(actual.exists()).toBe(true);
    expect(actual.text()).toContain(formatCurrency(0));
    expect(actual.text()).not.toContain(formatCurrency(500));

    wrapper.unmount();
  });

  it('flags over budget when actual spend exceeds the allocation', () => {
    setAdmin(true);
    const milestone = makeMilestone({
      budget_allocation: 1000,
      actual_cost: 1500,
      contributions: [makeContribution('c1', '100')],
    });
    const wrapper = mountCard(milestone);

    // The over-budget banner compares actual_cost against the allocation.
    expect(wrapper.find('.over-budget-banner').exists()).toBe(true);
    const actual = wrapper.find('[data-testid="milestone-actual"]');
    expect(actual.classes()).toContain('over-budget');

    wrapper.unmount();
  });

  it('does not flag over budget when only the estimate exceeds the allocation', () => {
    setAdmin(true);
    const milestone = makeMilestone({
      budget_allocation: 1000,
      actual_cost: 0,
      // Estimate sum (5000) is well over the allocation, but no real spend yet.
      contributions: [makeContribution('c1', '5000')],
    });
    const wrapper = mountCard(milestone);

    expect(wrapper.find('.over-budget-banner').exists()).toBe(false);

    wrapper.unmount();
  });

  it('hides the Actual pill (and over-budget warning) from callers who cannot see amounts', () => {
    // Not an admin, not the project lead/steward → no amount visibility.
    setAdmin(false);
    const milestone = makeMilestone({
      budget_allocation: 1000,
      actual_cost: 1500,
      contributions: [makeContribution('c1', '300')],
    });
    const wrapper = mountCard(milestone);

    expect(wrapper.find('[data-testid="milestone-actual"]').exists()).toBe(false);
    expect(wrapper.find('.over-budget-banner').exists()).toBe(false);
    // The estimate pill keeps the card's existing (non-amount-gated) posture.
    expect(wrapper.find('[data-testid="milestone-estimated"]').exists()).toBe(true);

    wrapper.unmount();
  });
});
