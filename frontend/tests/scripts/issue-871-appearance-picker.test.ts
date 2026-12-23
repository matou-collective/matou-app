// @vitest-environment happy-dom
/**
 * The create-a-credential dialog's appearance picker (spec §8, DDR 0312 d.3).
 *
 * Regression guard for the mode-switch bug: the mark mode is LOCAL UI state the
 * steward drives, not something re-derived from the look on every v-model
 * write. Before the fix, switching to Icon or Image (whose mark is empty until
 * a choice is made) emitted a look with no mark; the parent wrote it back and
 * the watch recomputed mode → 'logo', snapping the picker shut so an icon or
 * image could never be chosen. These tests round-trip the emitted model back
 * through `setProps` (what a v-model parent does) and assert the panel STAYS
 * open and the choice lands.
 */
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import CredentialAppearancePicker from 'src/components/dashboard/CredentialAppearancePicker.vue';
import type { CredentialLook } from 'src/lib/descriptor';

function lastEmit(wrapper: ReturnType<typeof mount>): CredentialLook {
  const emits = wrapper.emitted('update:modelValue');
  return (emits?.at(-1)?.[0] ?? {}) as CredentialLook;
}

describe('appearance picker — mode stays open through a v-model round-trip', () => {
  it('switching to Icon opens the grid and keeps it open after the parent writes back', async () => {
    const wrapper = mount(CredentialAppearancePicker, { props: { modelValue: {} as CredentialLook } });
    expect(wrapper.find('[data-test="icon-grid"]').exists()).toBe(false);

    await wrapper.get('[data-test="mark-icon"]').trigger('click');
    // Simulate the v-model parent writing the emitted look back.
    await wrapper.setProps({ modelValue: lastEmit(wrapper) });

    expect(wrapper.find('[data-test="icon-grid"]').exists()).toBe(true);
  });

  it('picking an icon emits it and the grid survives the write-back', async () => {
    const wrapper = mount(CredentialAppearancePicker, { props: { modelValue: {} as CredentialLook } });
    await wrapper.get('[data-test="mark-icon"]').trigger('click');
    await wrapper.setProps({ modelValue: lastEmit(wrapper) });

    await wrapper.get('[data-test="icon-grid"] .icon-choice').trigger('click');
    const look = lastEmit(wrapper);
    expect(look.icon).toBe('badge-check');
    await wrapper.setProps({ modelValue: look });
    expect(wrapper.find('[data-test="icon-grid"]').exists()).toBe(true);
  });

  it('switching to Image opens the URL field and keeps it open', async () => {
    const wrapper = mount(CredentialAppearancePicker, { props: { modelValue: {} as CredentialLook } });
    await wrapper.get('[data-test="mark-image"]').trigger('click');
    await wrapper.setProps({ modelValue: lastEmit(wrapper) });
    expect(wrapper.find('[data-test="image-field"]').exists()).toBe(true);
  });

  it('a background swatch sets look.background and is independent of the mark mode', async () => {
    const wrapper = mount(CredentialAppearancePicker, { props: { modelValue: {} as CredentialLook } });
    await wrapper.get('[data-test="bg-swatches"] .swatch').trigger('click');
    const look = lastEmit(wrapper);
    expect(look.background).toMatch(/^#[0-9a-f]{6}$/i);
    // Still in logo mode — a background does not open the icon grid.
    expect(wrapper.find('[data-test="icon-grid"]').exists()).toBe(false);
  });

  it('an existing icon credential opens in Icon mode (external model drives mode)', () => {
    const wrapper = mount(CredentialAppearancePicker, {
      props: { modelValue: { icon: 'leaf', background: '#2e7d32' } as CredentialLook },
    });
    expect(wrapper.find('[data-test="icon-grid"]').exists()).toBe(true);
  });
});
