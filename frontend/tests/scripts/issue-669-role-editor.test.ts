// @vitest-environment happy-dom
/**
 * #669 — the in-app role editor and founding member, per backend.
 *
 * On an IDSS backend the founding-member fact is the signer set (conferred by the
 * promotion rail), not an assignable role string. So:
 *
 *   - the Invite Member editor does NOT offer Founding Member as an initial role
 *     on IDSS (it would mint a founding member with no signing power — a second
 *     source of truth), but a Coa community keeps it (its own role model, AC7);
 *   - the Change Role editor offers Founding Member as a PROMOTION: selecting it
 *     runs `upgradeMemberToSteward` (the rail), never a plain role-history
 *     re-issue. That is what "not offered as a role-history grant" means here.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { ref } from 'vue';

// ---- Mutable app-store backend flag (flipped per test) ----------------------
const appState = vi.hoisted(() => ({ isIdssBackend: false }));
vi.mock('stores/app', () => ({ useAppStore: () => appState }));

// ---- Invite composable + api client (kept as light stubs) -------------------
vi.mock('src/composables/usePreCreatedInvite', () => ({
  usePreCreatedInvite: () => ({
    isSubmitting: ref(false),
    error: ref(null),
    progress: ref(''),
    result: ref(null),
    createInvite: vi.fn(async () => true),
    reset: vi.fn(),
  }),
}));

// On IDSS the invite modal uses the gateway-token path (#870): the preset
// picker (catalogue store) + useIdssInvite, NOT the role dropdown. Stub both so
// the IDSS branch mounts under happy-dom without pinia / KERIA.
vi.mock('src/composables/useIdssInvite', () => ({
  useIdssInvite: () => ({
    isSubmitting: ref(false),
    error: ref(null),
    result: ref(null),
    createInvite: vi.fn(async () => true),
    reset: vi.fn(),
  }),
}));
vi.mock('stores/catalogue', () => ({
  useCatalogueStore: () => ({ loaded: true, offerable: [], load: vi.fn() }),
}));

const spies = vi.hoisted(() => ({
  upgradeMemberToSteward: vi.fn(async () => true),
  demoteSteward: vi.fn(async () => true),
  reissueMembershipCredential: vi.fn(async () => true),
  updateMemberRole: vi.fn(async () => ({ error: null })),
}));
const { upgradeMemberToSteward, demoteSteward, reissueMembershipCredential, updateMemberRole } = spies;
vi.mock('src/composables/useAdminActions', () => ({
  useAdminActions: () => ({
    upgradeMemberToSteward: spies.upgradeMemberToSteward,
    demoteSteward: spies.demoteSteward,
    reissueMembershipCredential: spies.reissueMembershipCredential,
  }),
}));
vi.mock('src/lib/api/client', () => ({
  sendInviteEmail: vi.fn(async () => ({ success: true })),
  updateMemberRole: spies.updateMemberRole,
}));

vi.mock('src/stores/rolePolicy', () => ({
  useRolePolicyStore: () => ({ load: vi.fn(), roleOptions: [] }),
}));

import InviteMemberModal from 'src/components/dashboard/InviteMemberModal.vue';
import ChangeRoleModal from 'src/components/dashboard/ChangeRoleModal.vue';

// Passthrough stubs for the Quasar wrappers the invite modal uses, so its slot
// content (the role <select>) renders under happy-dom without the Quasar plugin.
const slotStub = { template: '<div><slot /></div>' };
const inviteStubs = {
  QDialog: slotStub,
  QCard: slotStub,
  QCardSection: slotStub,
  QSeparator: { template: '<hr />' },
  QCardActions: slotStub,
};

function mountInvite() {
  return mount(InviteMemberModal, {
    props: { modelValue: true, isSteward: true },
    global: { stubs: inviteStubs },
  });
}

describe('#669 Invite Member editor — Founding Member per backend', () => {
  beforeEach(() => {
    appState.isIdssBackend = false;
  });

  it('offers Founding Member on a Coa backend (AC7 — role model unchanged)', () => {
    const wrapper = mountInvite();
    const options = wrapper.findAll('option').map((o) => o.attributes('value'));
    expect(options).toContain('Founding Member');
    expect(options).toContain('Community Steward');
    wrapper.unmount();
  });

  it('does NOT offer Founding Member on an IDSS backend (AC4)', () => {
    appState.isIdssBackend = true;
    const wrapper = mountInvite();
    // On IDSS the invite is the gateway-token preset path (#870): there is no
    // initial-role dropdown at all, so Founding Member (and every other role
    // string) is impossible to confer by invite — the signer-conferring fact is
    // the promotion rail's alone. The preset picker is shown instead.
    const options = wrapper.findAll('option').map((o) => o.attributes('value'));
    expect(options).not.toContain('Founding Member');
    expect(options).not.toContain('Community Steward');
    expect(wrapper.text()).toContain('Credential preset');
    wrapper.unmount();
  });
});

describe('#669 Change Role editor — Founding Member is a promotion, not a grant', () => {
  beforeEach(() => {
    appState.isIdssBackend = true;
    upgradeMemberToSteward.mockClear();
    reissueMembershipCredential.mockClear();
    updateMemberRole.mockClear();
  });

  it('routes a Founding Member change through the promotion rail on IDSS', async () => {
    const wrapper = mount(ChangeRoleModal, {
      props: { show: true, memberName: 'Kahu', memberAid: 'DMEMBER', currentRole: 'Member' },
      global: { stubs: { teleport: true } },
    });

    await wrapper.find('input[value="Founding Member"]').setValue();
    const confirm = wrapper.findAll('button').find((b) => b.text() === 'Confirm');
    expect(confirm).toBeTruthy();
    await confirm!.trigger('click');
    await flushPromises();

    // The promotion rail runs; the plain role-history re-issue does NOT. The
    // 4th arg is the cancel handle (#872): a { signal } for the between-rounds
    // wait.
    expect(upgradeMemberToSteward).toHaveBeenCalledWith(
      'DMEMBER',
      'Founding Member',
      expect.anything(),
      expect.objectContaining({ signal: expect.anything() }),
    );
    expect(reissueMembershipCredential).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it('routes a steward → Member change through the reverse rotation (#872)', async () => {
    demoteSteward.mockClear();
    const wrapper = mount(ChangeRoleModal, {
      props: { show: true, memberName: 'Kahu', memberAid: 'DMEMBER', currentRole: 'Founding Member' },
      global: { stubs: { teleport: true } },
    });

    await wrapper.find('input[value="Member"]').setValue();
    const confirm = wrapper.findAll('button').find((b) => b.text() === 'Confirm');
    await confirm!.trigger('click');
    await flushPromises();

    // A current steward moved to a non-steward role is a demotion: the reverse
    // rotation runs, never a plain role-history re-issue.
    expect(demoteSteward).toHaveBeenCalledWith('DMEMBER', 'Member', expect.anything());
    expect(reissueMembershipCredential).not.toHaveBeenCalled();
    expect(upgradeMemberToSteward).not.toHaveBeenCalled();

    wrapper.unmount();
  });
});

describe('Change Role is gated by steward readiness (spec §3.6)', () => {
  beforeEach(() => {
    appState.isIdssBackend = false;
    upgradeMemberToSteward.mockClear();
    reissueMembershipCredential.mockClear();
  });
  const mountWith = (stewardBlockedReason: string | null) => mount(ChangeRoleModal, {
    props: { show: true, memberName: 'Kahu', memberAid: 'DMEMBER', currentRole: 'Member', stewardBlockedReason },
    global: { stubs: { teleport: true } },
  });

  it('disables Confirm and shows the reason while this steward is not ready', async () => {
    const wrapper = mountWith("Your wallet can't issue into the community's registry yet — try again in a moment.");
    await wrapper.find('input[value="Community Steward"]').setValue();
    const confirm = wrapper.findAll('button').find((b) => b.text() === 'Confirm')!;
    expect(confirm.attributes('disabled')).toBeDefined();
    expect(wrapper.text()).toContain("Your wallet can't issue into the community's registry yet");
    await confirm.trigger('click');
    await flushPromises();
    expect(upgradeMemberToSteward).not.toHaveBeenCalled();
    expect(reissueMembershipCredential).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('enables Confirm once ready', async () => {
    const wrapper = mountWith(null);
    await wrapper.find('input[value="Community Steward"]').setValue();
    const confirm = wrapper.findAll('button').find((b) => b.text() === 'Confirm')!;
    expect(confirm.attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });
});
