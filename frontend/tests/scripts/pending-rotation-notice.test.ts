// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import type { PendingRotation } from '../../src/composables/useAdminActions';

const { default: PendingRotationNotice } = await import('../../src/components/dashboard/PendingRotationNotice.vue');

const promote: PendingRotation = { kind: 'promote', targetAid: 'DMEMBERxxxxxxxxxx', targetName: 'Aroha', startedAt: 0 };
const demote: PendingRotation = { kind: 'demote', targetAid: 'DMEMBERxxxxxxxxxx', targetName: 'Aroha', startedAt: 0 };

describe('PendingRotationNotice (#872)', () => {
  it('shows a cancellable notice for a promotion in flight', async () => {
    const w = mount(PendingRotationNotice, { props: { rotation: promote } });
    expect(w.find('[data-test="pending-rotation-notice"]').exists()).toBe(true);
    expect(w.text()).toContain('Aroha');
    await w.get('[data-test="pending-rotation-cancel"]').trigger('click');
    expect(w.emitted('cancel')).toHaveLength(1);
  });

  it('shows a cancellable notice for a demotion in flight (it waits on co-signers)', async () => {
    const w = mount(PendingRotationNotice, { props: { rotation: demote } });
    expect(w.find('[data-test="pending-rotation-notice"]').exists()).toBe(true);
    expect(w.text()).toContain('Demotion');
    await w.get('[data-test="pending-rotation-cancel"]').trigger('click');
    expect(w.emitted('cancel')).toHaveLength(1);
  });

  it('renders nothing when no rotation is in flight', () => {
    const w = mount(PendingRotationNotice, { props: { rotation: null } });
    expect(w.find('[data-test="pending-rotation-notice"]').exists()).toBe(false);
  });
});
