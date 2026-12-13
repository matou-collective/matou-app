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
import { catalogueDisplayName, isBuiltinCredential } from 'src/lib/catalogueDisplay';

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
// A built-in as the live descriptor serves it pre-#889: no name, flag unset.
// Detection must still key off the reserved slug.
const builtinNoFlag: CatalogueEntry = {
  slug: 'administrator',
  displayName: '',
  description: '',
  look: {},
  builtin: false,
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

  it('a built-in with no `builtin` flag (pre-#889) still shows no danger area — slug detection', () => {
    const wrapper = mountDialog(builtinNoFlag);
    expect(wrapper.find('[data-test="danger-zone"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('the Name field is pre-filled with the edited credential name', () => {
    const wrapper = mountDialog(normal);
    const input = wrapper.get('[data-test="credential-name"]').element as HTMLInputElement;
    expect(input.value).toBe('Harvest Partner');
    wrapper.unmount();
  });

  it('the Name field falls back to a built-in name when the entry carries none', () => {
    const wrapper = mountDialog(builtinNoFlag);
    const input = wrapper.get('[data-test="credential-name"]').element as HTMLInputElement;
    expect(input.value).toBe('Administrator');
    wrapper.unmount();
  });
});

describe('#888 catalogue display helpers', () => {
  it('detects built-ins by slug even when the flag is unset', () => {
    expect(isBuiltinCredential({ slug: 'membership', builtin: false })).toBe(true);
    expect(isBuiltinCredential({ slug: 'administrator', builtin: false })).toBe(true);
    expect(isBuiltinCredential({ slug: 'harvest-partner', builtin: false })).toBe(false);
    expect(isBuiltinCredential({ slug: 'harvest-partner', builtin: true })).toBe(true);
  });

  it('resolves a name for every credential — own name, built-in default, then slug', () => {
    expect(catalogueDisplayName({ slug: 'harvest-partner', displayName: 'Harvest Partner' })).toBe('Harvest Partner');
    expect(catalogueDisplayName({ slug: 'membership', displayName: '' })).toBe('Membership');
    expect(catalogueDisplayName({ slug: 'administrator', displayName: '  ' })).toBe('Administrator');
    expect(catalogueDisplayName({ slug: 'harvest-partner', displayName: '' })).toBe('Harvest Partner');
    expect(catalogueDisplayName({ slug: 'elder_council', displayName: '' })).toBe('Elder Council');
  });
});
