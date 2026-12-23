// @vitest-environment happy-dom
/**
 * The RolePolicy / custom-role editor is hidden on an IDSS backend, shown on a
 * Coa-only backend (ADR 0311 d.3, spec §3.3; issue #866).
 *
 * On IDSS a community has exactly two roles from the two built-in credentials,
 * so the permission tables and the add-a-role dialog — the "two lists, two
 * homes, never a third mapping" the ADR forbids — have no home. Org details and
 * the Data section stay. On a Coa-only backend the whole editor is present and
 * unchanged.
 *
 * This mounts CommunitySettingsPage under each backend kind and asserts the
 * permission tables are absent on IDSS and present on Coa-only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { setActivePinia, createPinia } from 'pinia';

vi.mock('src/generated/kit', () => ({
  KIT: { features: { identity: true, chat: false, projects: false, proposals: false, notices: false, events: false, maramataka: false, order: [] }, brand: { name: 'Test Community' } },
}));
vi.mock('src/lib/api/communitySettings', () => ({
  checkCommunitySettingsAccess: vi.fn().mockResolvedValue(true),
}));
vi.mock('src/api/config', () => ({
  fetchOrgConfig: vi.fn().mockResolvedValue({
    status: 'configured',
    config: { organization: { aid: 'a', name: 'Org', oobi: '' }, admins: [], generated: '' },
  }),
  saveOrgConfig: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('quasar', () => ({ useQuasar: () => ({ notify: vi.fn() }) }));
vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ replace: vi.fn() }),
}));
vi.mock('src/stores/types', () => ({
  useTypesStore: () => ({ loaded: true, loading: false, definitions: new Map(), loadDefinitions: vi.fn() }),
}));
vi.mock('src/lib/api/rolePolicy', async (orig) => {
  const actual = await orig<typeof import('src/lib/api/rolePolicy')>();
  return { ...actual, fetchRolePolicy: vi.fn(), updateRolePolicy: vi.fn() };
});

import CommunitySettingsPage from 'src/pages/Dashboard/CommunitySettingsPage.vue';
import { fetchRolePolicy } from 'src/lib/api/rolePolicy';
import { useAppStore } from 'src/stores/app';
import { BACKEND_KIND_IDSS } from 'src/lib/descriptor';

function policyResponse() {
  return {
    policy: {
      version: 1,
      roles: [{ id: 'member', displayName: 'Member', builtin: true, scope: 'community' }],
      grants: { member: [] as string[] },
    },
    source: 'synced' as const,
    capabilities: {
      open_community_settings: [],
      manage_community_settings: [],
      manage_members: [],
      manage_roles: [],
    },
    capabilityOrder: ['open_community_settings', 'manage_community_settings', 'manage_members', 'manage_roles'],
    projectCapabilities: [],
    callerCapabilities: ['manage_roles'],
    capabilityMeta: [],
  };
}

const Pass = defineComponent({ template: '<div><slot /></div>' });
const STUBS = {
  QToggle: { template: '<button class="qtoggle"><slot /></button>' },
  QTooltip: { template: '<span />' },
  QBanner: Pass,
  QMarkupTable: Pass,
  QBtnToggle: { template: '<div class="cs-subnav" />' },
  QBadge: Pass,
  QDialog: Pass,
  QCard: Pass,
  QCardSection: Pass,
  QCardActions: Pass,
  QInput: { template: '<input />' },
  QSelect: { template: '<div />' },
  QBtn: Pass,
};

async function mountPage(backendKind: string | null) {
  setActivePinia(createPinia());
  useAppStore().backendKind = backendKind;
  vi.mocked(fetchRolePolicy).mockResolvedValue(policyResponse());
  const wrapper = mount(CommunitySettingsPage, {
    global: { stubs: STUBS, directives: { 'close-popup': {} } },
  });
  await flushPromises();
  await flushPromises();
  return wrapper;
}

describe('IDSS hides the custom-role editor (#866, spec §3.3)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows the permission tables on a Coa-only backend', async () => {
    const wrapper = await mountPage(null);
    expect(wrapper.find('.community-permissions-section').exists()).toBe(true);
    // Org details and the Data section are present too.
    expect(wrapper.find('.org-section').exists()).toBe(true);
    expect(wrapper.find('.cs-data').exists()).toBe(true);
    wrapper.unmount();
  });

  it('hides the permission tables on an IDSS backend, keeping org details + data', async () => {
    const wrapper = await mountPage(BACKEND_KIND_IDSS);
    // The RolePolicy / custom-role editor is gone entirely (v-if, not merely hidden).
    expect(wrapper.find('.community-permissions-section').exists()).toBe(false);
    // Everything else stays.
    expect(wrapper.find('.org-section').exists()).toBe(true);
    expect(wrapper.find('.cs-data').exists()).toBe(true);
    wrapper.unmount();
  });
});
