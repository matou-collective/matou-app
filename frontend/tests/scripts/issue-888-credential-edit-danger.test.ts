// @vitest-environment happy-dom
/**
 * #888 — the Edit credential dialog.
 *
 * Retire / Delete moved off the catalogue card and into the Edit dialog's
 * danger area (ADR 0311 d.6 choice unchanged — only the trigger relocated):
 *   - editing a normal credential shows a danger area with a "Retire or
 *     delete…" button that emits `delete`;
 *   - a built-in (Edit-only) shows no danger area;
 *   - creating (no entry) shows no danger area.
 * The Name field is pre-filled with the edited entry's current name.
 */
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import CreateCredentialDialog from 'src/components/dashboard/CreateCredentialDialog.vue';
import type { CatalogueEntry } from 'src/lib/descriptor';

// Passthrough Quasar wrappers so the dialog's slot content renders under
// happy-dom without the Quasar plugin (same approach as issue-669).
const slotStub = { template: '<div><slot /></div>' };
const btnStub = {
  props: ['label'],
  template: '<button :data-test="$attrs[\'data-test\']" @click="$emit(\'click\')">{{ label }}<slot /></button>',
};
const stubs = {
  QDialog: slotStub,
  QCard: slotStub,
  QCardSection: slotStub,
  QSeparator: { template: '<hr />' },
  QCardActions: slotStub,
  QBtn: btnStub,
  // The appearance picker is exercised by its own test; stub it out here.
  CredentialAppearancePicker: { template: '<div data-test="appearance-stub" />' },
};

const normal: CatalogueEntry = {
  slug: 'harvest-partner',
  displayName: 'Harvest Partner',
  description: 'A partner in the harvest.',
  look: {},
  builtin: false,
  retired: false,
};
const builtin: CatalogueEntry = {
  slug: 'membership',
  displayName: 'Membership',
  description: '',
  look: {},
  builtin: true,
  retired: false,
};

function mountDialog(entry: CatalogueEntry | null) {
  return mount(CreateCredentialDialog, {
    props: { show: true, entry },
    global: { stubs },
  });
}

describe('#888 Edit credential dialog — danger area', () => {
  it('editing a normal credential shows the danger area and emits delete', async () => {
    const wrapper = mountDialog(normal);
    const area = wrapper.find('[data-test="danger-zone"]');
    expect(area.exists()).toBe(true);

    await wrapper.get('[data-test="open-retire-delete"]').trigger('click');
    expect(wrapper.emitted('delete')).toBeTruthy();
    wrapper.unmount();
  });

  it('a built-in shows Edit only — no danger area, no delete trigger', () => {
    const wrapper = mountDialog(builtin);
    expect(wrapper.find('[data-test="danger-zone"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="open-retire-delete"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('creating (no entry) shows no danger area', () => {
    const wrapper = mountDialog(null);
    expect(wrapper.find('[data-test="danger-zone"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('the Name field is pre-filled with the edited credential name', () => {
    const wrapper = mountDialog(normal);
    const input = wrapper.get('[data-test="credential-name"]').element as HTMLInputElement;
    expect(input.value).toBe('Harvest Partner');
    wrapper.unmount();
  });
});
