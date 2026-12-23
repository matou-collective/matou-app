// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';

const { default: SoloStewardNudge } = await import('../../src/components/dashboard/SoloStewardNudge.vue');

describe('SoloStewardNudge (#872) — the solo-steward nudge', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('shows at exactly one signer (1-of-1)', () => {
    const w = mount(SoloStewardNudge, { props: { signerCount: 1 } });
    expect(w.find('[data-test="solo-steward-nudge"]').exists()).toBe(true);
    expect(w.text()).toContain('only steward');
  });

  it('is hidden with two or more signers', () => {
    for (const n of [2, 3, 5]) {
      const w = mount(SoloStewardNudge, { props: { signerCount: n } });
      expect(w.find('[data-test="solo-steward-nudge"]').exists()).toBe(false);
    }
  });

  it('is hidden with no signers (not yet resolved / empty group)', () => {
    const w = mount(SoloStewardNudge, { props: { signerCount: 0 } });
    expect(w.find('[data-test="solo-steward-nudge"]').exists()).toBe(false);
  });

  it('emits invite when the CTA is clicked', async () => {
    const w = mount(SoloStewardNudge, { props: { signerCount: 1 } });
    await w.get('[data-test="solo-steward-nudge-invite"]').trigger('click');
    expect(w.emitted('invite')).toHaveLength(1);
  });

  it('dismisses and stays dismissed for the same org (persisted)', async () => {
    const w = mount(SoloStewardNudge, { props: { signerCount: 1, orgAid: 'ORGAID' } });
    expect(w.find('[data-test="solo-steward-nudge"]').exists()).toBe(true);
    await w.get('[data-test="solo-steward-nudge-dismiss"]').trigger('click');
    expect(w.find('[data-test="solo-steward-nudge"]').exists()).toBe(false);

    // A fresh mount for the same org honours the stored dismissal.
    const w2 = mount(SoloStewardNudge, { props: { signerCount: 1, orgAid: 'ORGAID' } });
    expect(w2.find('[data-test="solo-steward-nudge"]').exists()).toBe(false);
  });

  it('nudges again for a different org (dismissal is scoped per org)', async () => {
    const w = mount(SoloStewardNudge, { props: { signerCount: 1, orgAid: 'ORG-A' } });
    await w.get('[data-test="solo-steward-nudge-dismiss"]').trigger('click');
    const other = mount(SoloStewardNudge, { props: { signerCount: 1, orgAid: 'ORG-B' } });
    expect(other.find('[data-test="solo-steward-nudge"]').exists()).toBe(true);
  });
});
