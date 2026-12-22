// @vitest-environment happy-dom
/**
 * #913 — the Edit Contribution dialog loaded a previously-edited
 * contribution's data instead of the one just opened.
 *
 * The create/edit contribution dialog is a single, persistently-mounted
 * instance reused for top-level contributions and sub-contributions. Its form
 * was only re-seeded when the dialog's open/closed (`modelValue`) prop
 * transitioned. The sub-contribution "edit" path assigns the new contribution
 * and sets the open flag true WITHOUT first cycling it false, so when the
 * bound contribution changed from A to B while the dialog stayed open, the
 * form kept A's values.
 *
 * This mounts the dialog in edit mode with contribution A (open), rebinds it
 * to contribution B while still open, and asserts the form reflects B's
 * fields. It fails on the pre-fix code and passes after.
 */
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import CreateContributionDialog from 'src/components/projects/CreateContributionDialog.vue';
import type { Contribution } from 'src/types/projects';

// Passthrough / simple stubs so the dialog renders under happy-dom without the
// Quasar plugin. QInput exposes its label + value so the form state is
// readable from the DOM.
const slotStub = { template: '<div><slot /></div>' };
const inputStub = {
  props: ['modelValue', 'label'],
  template:
    '<input :data-label="label" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
};
const stubs = {
  QDialog: slotStub,
  QCard: slotStub,
  QCardSection: slotStub,
  QBanner: slotStub,
  QSelect: { template: '<div />' },
  QInput: inputStub,
  QBtn: { template: '<button><slot /></button>' },
  QIcon: { template: '<i />' },
  QDate: { template: '<div />' },
  QPopupProxy: slotStub,
  QBadge: slotStub,
  AssignmentCard: { template: '<div />' },
  MemberPicker: { template: '<div />' },
};

function contrib(over: Partial<Contribution>): Contribution {
  return {
    id: over.id ?? 'c-unset',
    title: '',
    description: '',
    contribution_type: 'coding_technical_dev',
    objectives: [],
    deliverables: [],
    acceptance_criteria: [],
    skill_requirements: [],
    ...over,
  } as Contribution;
}

const A = contrib({
  id: 'contrib-A',
  title: 'Alpha contribution',
  description: 'Alpha description',
  objectives: ['Alpha objective one'],
  deliverables: ['Alpha deliverable'],
});
const B = contrib({
  id: 'contrib-B',
  title: 'Bravo contribution',
  description: 'Bravo description',
  objectives: ['Bravo objective one'],
  deliverables: ['Bravo deliverable'],
});

function valueOf(wrapper: ReturnType<typeof mount>, label: string): string {
  const el = wrapper.find(`[data-label="${label}"]`);
  expect(el.exists()).toBe(true);
  return (el.element as HTMLInputElement).value;
}

function mountEditing(contribution: Contribution) {
  setActivePinia(createPinia());
  return mount(CreateContributionDialog, {
    props: {
      modelValue: true,
      editing: true,
      contribution,
      projectId: 'proj-1',
    },
    global: { stubs, directives: { 'close-popup': {} } },
  });
}

describe('#913 Edit Contribution dialog re-seeds on contribution change', () => {
  it('seeds the form with the contribution it is opened for', () => {
    const wrapper = mountEditing(A);
    expect(valueOf(wrapper, 'Title *')).toBe('Alpha contribution');
    expect(valueOf(wrapper, 'Objective 1')).toBe('Alpha objective one');
    wrapper.unmount();
  });

  it('re-seeds when the bound contribution changes while the dialog stays open', async () => {
    const wrapper = mountEditing(A);
    expect(valueOf(wrapper, 'Title *')).toBe('Alpha contribution');

    // Rebind to B WITHOUT cycling the open state — the stale-form path.
    await wrapper.setProps({ contribution: B });

    expect(valueOf(wrapper, 'Title *')).toBe('Bravo contribution');
    expect(valueOf(wrapper, 'Description *')).toBe('Bravo description');
    expect(valueOf(wrapper, 'Objective 1')).toBe('Bravo objective one');
    wrapper.unmount();
  });

  it('does NOT re-seed (discarding in-progress edits) on a same-id refresh', async () => {
    const wrapper = mountEditing(A);

    // The user types a new title into the open form.
    const titleEl = wrapper.find('[data-label="Title *"]');
    await titleEl.setValue('Alpha contribution (my unsaved edit)');
    expect(valueOf(wrapper, 'Title *')).toBe('Alpha contribution (my unsaved edit)');

    // An SSE-driven refresh re-points `contribution` to a FRESH object with the
    // SAME id (and the original, server-side title). The watcher must not fire
    // the re-seed, or the user's typed edit is silently discarded.
    const refreshed = contrib({
      id: 'contrib-A',
      title: 'Alpha contribution',
      description: 'Alpha description',
      objectives: ['Alpha objective one'],
      deliverables: ['Alpha deliverable'],
    });
    expect(refreshed).not.toBe(A); // genuinely a new object reference
    await wrapper.setProps({ contribution: refreshed });

    expect(valueOf(wrapper, 'Title *')).toBe('Alpha contribution (my unsaved edit)');
    wrapper.unmount();
  });
});
