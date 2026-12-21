// @vitest-environment happy-dom
/**
 * Issue #907 — "sub contribution status".
 *
 * A sub-contribution inherits its parent's contributor into
 * `assigned_contributor_id` at creation (the sub-create picker defaults to the
 * parent's contributor). That field is populated long before anyone actually
 * takes the work, so gating the assignee profile picture purely on the field
 * showed a contributor next to a `confirmed`/`shared`/`offered` status — a
 * person who was never offered the work and never accepted it. Misleading UI.
 *
 * The fix adds a status gate (`showsAssigneeAvatar`): the avatar renders only
 * once the (sub-)contribution has reached `assigned` or a later/terminal
 * status, mirroring AssignmentCard's `assigned` + `readonly` classification.
 *
 * These tests cover the shared helper across the whole status model, and mount
 * ContributionSlimCard to prove the render gate is actually wired: an avatar is
 * absent for `confirmed` with a populated assignee, and present for `assigned`.
 */
import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { showsAssigneeAvatar } from 'src/lib/contributionStatus';

describe('showsAssigneeAvatar (#907)', () => {
  it('hides the assignee avatar for pre-assignment statuses', () => {
    for (const s of ['created', 'confirmed', 'shared', 'offered']) {
      expect(showsAssigneeAvatar(s)).toBe(false);
    }
  });

  it('shows the assignee avatar once assigned', () => {
    expect(showsAssigneeAvatar('assigned')).toBe(true);
  });

  it('shows the assignee avatar for later / terminal statuses', () => {
    for (const s of [
      'changed',
      'needs_review',
      'incomplete',
      'approved',
      'signed_off',
      'rewarded',
      'declined',
      'archived',
    ]) {
      expect(showsAssigneeAvatar(s)).toBe(true);
    }
  });
});

// Mount the slim card as a template test: stores and heavy children stubbed so
// we only assert the avatar's presence/absence under the status gate.
vi.mock('stores/profiles', () => ({
  useProfilesStore: () => ({ profilesByAid: {} }),
}));
vi.mock('stores/projects', () => ({
  useProjectsStore: () => ({ projects: [] }),
}));

import ContributionSlimCard from 'src/components/contributions/ContributionSlimCard.vue';

const stubs = {
  UserAvatar: { name: 'UserAvatar', template: '<span class="user-avatar-stub" />' },
  ContributionStatusBadge: { template: '<span />' },
};

function mountCard(status: string) {
  return mount(ContributionSlimCard, {
    props: {
      contribution: {
        id: 'ctr_1',
        title: 'Design the logo',
        status,
        // Inherited from the parent at sub-create time — populated well before
        // anyone is actually assigned.
        assigned_contributor_id: 'EParentContributorAID0000000000000000000000',
        assigned_contributor_name: 'Parent Contributor',
      } as never,
    },
    global: { stubs },
  });
}

describe('ContributionSlimCard assignee avatar gate (#907)', () => {
  it('shows no avatar for a confirmed sub with a populated assignee', () => {
    const wrapper = mountCard('confirmed');
    expect(wrapper.findComponent({ name: 'UserAvatar' }).exists()).toBe(false);
  });

  it('shows no avatar for shared / offered / created', () => {
    for (const s of ['shared', 'offered', 'created']) {
      const wrapper = mountCard(s);
      expect(wrapper.findComponent({ name: 'UserAvatar' }).exists()).toBe(false);
    }
  });

  it('shows the avatar once the contribution is assigned', () => {
    const wrapper = mountCard('assigned');
    expect(wrapper.findComponent({ name: 'UserAvatar' }).exists()).toBe(true);
  });

  it('shows the avatar for a terminal status (signed_off)', () => {
    const wrapper = mountCard('signed_off');
    expect(wrapper.findComponent({ name: 'UserAvatar' }).exists()).toBe(true);
  });
});
