<template>
  <Teleport to="body">
    <Transition name="modal">
      <div v-if="show" class="modal-overlay fixed inset-0 flex items-center justify-center p-4" @click.self="!isUpdating && $emit('close')">
        <div class="modal-content bg-card border border-border rounded-2xl shadow-xl max-w-md w-full overflow-hidden">
          <!-- Header -->
          <div class="modal-header bg-primary p-4 border-b border-white/20 flex items-center justify-between">
            <h3 class="font-semibold text-lg text-white">Change Role</h3>
            <q-btn v-if="!isUpdating" flat @click="$emit('close')" class="p-1.5 rounded-lg transition-colors">
              <X class="w-5 h-5 text-white" />
            </q-btn>
          </div>

          <!-- Role selection (hidden once upgrade starts) -->
          <div v-if="!upgradeStarted" class="modal-body p-4">
            <p class="text-sm text-black/70 mb-4">
              Select a new role for <strong>{{ memberName }}</strong>
            </p>

            <div class="space-y-2">
              <label
                v-for="role in roles"
                :key="role"
                class="flex items-center gap-3 p-3 rounded-lg border cursor-pointer transition-colors"
                :class="selectedRole === role
                  ? 'border-primary bg-primary/10'
                  : 'border-border hover:bg-secondary'"
              >
                <input
                  type="radio"
                  :value="role"
                  v-model="selectedRole"
                  class="accent-[var(--matou-primary)]"
                />
                <span class="text-sm font-medium" :class="role === currentRole ? 'text-primary' : 'text-black'">
                  {{ role }}
                  <span v-if="role === currentRole" class="text-xs text-black/50 ml-1">(current)</span>
                </span>
              </label>
            </div>

            <!-- Steward not ready (spec §3.6): role changes wait, naming the step -->
            <p v-if="stewardBlockedReason" class="mt-4 text-xs text-black/60">
              {{ stewardBlockedReason }}
            </p>

            <!-- Error -->
            <div v-if="error" class="mt-4 p-3 bg-destructive/10 border border-destructive/20 rounded-lg">
              <p class="text-sm text-destructive">{{ error }}</p>
            </div>
          </div>

          <!-- Progress stepper (shown once steward upgrade starts) -->
          <div v-if="upgradeStarted" class="modal-body p-4">
            <p class="text-sm text-black/70 mb-4">
              {{ progressVerb }} <strong>{{ memberName }}</strong> to <strong>{{ selectedRole }}</strong>
            </p>

            <div class="space-y-3">
              <div
                v-for="(step, index) in upgradeSteps"
                :key="step.id"
                class="flex items-center gap-3 p-3 rounded-lg border transition-colors"
                :class="stepClass(index)"
              >
                <!-- Step icon -->
                <div class="flex-shrink-0 w-6 h-6 flex items-center justify-center">
                  <CheckCircle2 v-if="step.status === 'done'" class="w-5 h-5 text-green-600" />
                  <Loader2 v-else-if="step.status === 'active'" class="w-5 h-5 text-primary animate-spin" />
                  <XCircle v-else-if="step.status === 'error'" class="w-5 h-5 text-destructive" />
                  <Circle v-else class="w-5 h-5 text-black/20" />
                </div>

                <!-- Step text -->
                <div class="flex-1 min-w-0">
                  <p class="text-sm font-medium" :class="step.status === 'pending' ? 'text-black/40' : 'text-black'">
                    {{ step.label }}
                  </p>
                  <p v-if="step.status === 'active' && step.detail" class="text-xs text-black/50 mt-0.5">
                    {{ step.detail }}
                  </p>
                </div>
              </div>
            </div>

            <!-- Cancelled rotation (#872): a neutral notice, not an error. -->
            <div v-if="wasCancelled" data-test="role-cancelled-notice" class="mt-4 p-3 bg-secondary border border-border rounded-lg">
              <p class="text-sm text-black/70">
                {{ isDemotion
                  ? `Demotion cancelled — ${memberName} is still a steward.`
                  : `Promotion cancelled — ${memberName} was not made a steward.` }}
              </p>
            </div>

            <!-- Error during upgrade -->
            <div v-if="error" class="mt-4 p-3 bg-destructive/10 border border-destructive/20 rounded-lg">
              <p class="text-sm text-destructive">{{ error }}</p>
            </div>
          </div>

          <!-- Footer -->
          <div class="p-4 border-t border-border flex items-center gap-3">
            <button
              v-if="!upgradeStarted"
              @click="$emit('close')"
              class="flex-1 px-4 py-2.5 text-sm rounded-lg border border-border hover:bg-secondary transition-colors"
            >
              Cancel
            </button>
            <button
              v-if="!upgradeStarted"
              @click="handleConfirm"
              class="flex-1 px-4 py-2.5 text-sm rounded-lg bg-primary text-white hover:bg-primary/90 transition-colors disabled:opacity-50"
              :disabled="selectedRole === currentRole || !!stewardBlockedReason"
              :title="stewardBlockedReason || undefined"
            >
              Confirm
            </button>
            <button
              v-if="canCancel"
              data-test="cancel-promotion-btn"
              @click="handleCancel"
              class="flex-1 px-4 py-2.5 text-sm rounded-lg border border-destructive/40 text-destructive hover:bg-destructive/10 transition-colors"
            >
              {{ isDemotion ? 'Cancel demotion' : 'Cancel promotion' }}
            </button>
            <button
              v-if="upgradeStarted && !isUpdating"
              @click="handleDone"
              class="flex-1 px-4 py-2.5 text-sm rounded-lg bg-primary text-white hover:bg-primary/90 transition-colors"
            >
              {{ upgradeComplete ? 'Done' : 'Close' }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { ref, reactive, watch, computed } from 'vue';
import { X, Loader2, CheckCircle2, Circle, XCircle } from 'lucide-vue-next';
import { updateMemberRole } from 'src/lib/api/client';
import { useAdminActions } from 'src/composables/useAdminActions';
import { StewardRefusal } from 'src/lib/keri/steward/errors';
import { useRolePolicyStore } from 'src/stores/rolePolicy';

interface Props {
  show: boolean;
  memberName: string;
  memberAid: string;
  currentRole: string;
  /** Why this steward cannot change roles yet (not joined / behind / registry not adopted); null = ready. */
  stewardBlockedReason?: string | null;
}

const props = withDefaults(defineProps<Props>(), { stewardBlockedReason: null });

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'role-updated', role: string): void;
}>();

const { upgradeMemberToSteward, demoteSteward, cancelRotation, reissueMembershipCredential, error: adminError } = useAdminActions();

const rolePolicyStore = useRolePolicyStore();
void rolePolicyStore.load();

const STEWARD_ROLES = ['Founding Member', 'Community Steward'];

// Map builtin contribution-role IDs back to KERI credential role strings.
const BUILTIN_KERI_NAMES: Record<string, string> = {
  member: 'Member',
  contributor: 'Contributor',
  community_steward: 'Community Steward',
  operations_steward: 'Operations Steward',
  founding_member: 'Founding Member',
  project_lead: '',    // not directly assignable as a credential role
  project_steward: '', // not directly assignable as a credential role
};
function keriNameForBuiltin(id: string): string {
  return BUILTIN_KERI_NAMES[id] ?? '';
}

// Builtin roles use their KERI display names (which equal their credential
// role strings); custom roles use their policy IDs. Both are valid
// credential role values (backend isAssignableRole).
const roles = computed<string[]>(() => {
  const opts = rolePolicyStore.roleOptions;
  if (opts.length === 0) {
    // Policy not loaded yet — builtin fallback, identical to the old list.
    return [
      'Member', 'Contributor', 'Community Steward', 'Operations Steward',
      'Founding Member', 'Financial Steward', 'Governance Steward',
      'Treasury Steward', 'Technical Steward', 'Cultural Steward',
    ];
  }
  const mapped = opts.map((r) => (r.builtin ? keriNameForBuiltin(r.id) : r.id)).filter((r) => r !== '');
  for (const extra of ['Financial Steward', 'Governance Steward', 'Cultural Steward']) {
    if (!mapped.includes(extra)) mapped.push(extra);
  }
  return mapped;
});

interface UpgradeStep {
  id: string;
  label: string;
  detail?: string;
  status: 'pending' | 'active' | 'done' | 'error';
}

const selectedRole = ref(props.currentRole);
const isUpdating = ref(false);
const upgradeStarted = ref(false);
const upgradeComplete = ref(false);
const error = ref<string | null>(null);

// Cancel a pending promotion (#872): the AbortController is live only during
// a steward upgrade's between-rounds wait. Aborting stops before round 2
// commits, leaving the group at its pre-round-2 key state.
const cancelController = ref<AbortController | null>(null);
const wasCancelled = ref(false);

// Steward upgrades run the full multisig + credential re-issue flow; plain
// role changes are credential-backed too (issue #20 item 3) but skip the
// multisig steps, so the stepper only shows the credential steps.
// Step order mirrors execution order: the credential (and, for stewards, the
// multisig) work runs FIRST, and the profile role write comes last.
const STEWARD_STEPS: UpgradeStep[] = [
  { id: 'resolve', label: 'Resolving steward identity', status: 'pending' },
  { id: 'invite', label: 'Inviting steward (round 1)', status: 'pending' },
  { id: 'wait', label: 'Waiting for steward to accept', status: 'pending' },
  { id: 'promote', label: 'Promoting steward to signer (round 2)', status: 'pending' },
  { id: 'revoke', label: 'Revoking old credential', status: 'pending' },
  { id: 'issue', label: 'Issuing new credential', status: 'pending' },
  { id: 'role', label: 'Updating role', status: 'pending' },
];
const CREDENTIAL_STEPS: UpgradeStep[] = [
  { id: 'revoke', label: 'Revoking old credential', status: 'pending' },
  { id: 'issue', label: 'Issuing new credential', status: 'pending' },
  { id: 'role', label: 'Updating role', status: 'pending' },
];
// Demotion (#872): the reverse rotation drops the steward from the group AID
// first, then the credential is re-issued at the non-steward role.
const DEMOTE_STEPS: UpgradeStep[] = [
  { id: 'resolve', label: 'Resolving steward identity', status: 'pending' },
  { id: 'demote', label: 'Removing from stewards (reverse rotation)', status: 'pending' },
  { id: 'revoke', label: 'Revoking old credential', status: 'pending' },
  { id: 'issue', label: 'Issuing new credential', status: 'pending' },
  { id: 'role', label: 'Updating role', status: 'pending' },
];

const upgradeSteps = reactive<UpgradeStep[]>([...STEWARD_STEPS]);

type ChangeKind = 'promote' | 'demote' | 'credential';

function setStepsFor(kind: ChangeKind) {
  const steps = kind === 'promote' ? STEWARD_STEPS : kind === 'demote' ? DEMOTE_STEPS : CREDENTIAL_STEPS;
  upgradeSteps.splice(0, upgradeSteps.length, ...steps.map(s => ({ ...s })));
}

// A current steward being moved to a non-steward role is a demotion: it must
// run the reverse rotation, not just re-issue the credential (#872).
const isDemotion = computed(
  () => STEWARD_ROLES.includes(props.currentRole) && !STEWARD_ROLES.includes(selectedRole.value),
);

const progressVerb = computed(() =>
  isDemotion.value ? 'Demoting' : STEWARD_ROLES.includes(selectedRole.value) ? 'Upgrading' : 'Updating',
);

function stepClass(index: number) {
  const step = upgradeSteps[index];
  if (step.status === 'done') return 'border-green-200 bg-green-50';
  if (step.status === 'active') return 'border-primary/30 bg-primary/5';
  if (step.status === 'error') return 'border-destructive/30 bg-destructive/5';
  return 'border-border';
}

function resetSteps() {
  for (const step of upgradeSteps) {
    step.status = 'pending';
    step.detail = undefined;
  }
}

const stepMap: Record<string, string> = {
  'Resolving steward identity...': 'resolve',
  'Inviting steward (round 1)...': 'invite',
  'Waiting for steward to accept...': 'wait',
  'Promoting steward to signer (round 2)...': 'promote',
  'Removing steward (reverse rotation)...': 'demote',
  'Revoking old credential...': 'revoke',
  'Issuing new credential...': 'issue',
  'Complete': 'done',
};

function advanceStep(stepMessage: string) {
  const stepId = stepMap[stepMessage];
  if (!stepId) return;

  // Mark the matched step as active, all previous as done
  let foundActive = false;
  for (const step of upgradeSteps) {
    if (step.id === stepId && stepId !== 'done') {
      step.status = 'active';
      foundActive = true;
    } else if (!foundActive) {
      step.status = 'done';
    }
    if (stepId === 'done') {
      step.status = 'done';
    }
  }
}

watch(() => props.show, (isOpen) => {
  if (isOpen) {
    selectedRole.value = props.currentRole;
    error.value = null;
    upgradeStarted.value = false;
    upgradeComplete.value = false;
    wasCancelled.value = false;
    cancelController.value = null;
    resetSteps();
  }
});

// The cancel window is the long between-wallets wait: the 'wait' step for a
// promotion, the 'demote' (reverse-rotation / co-signer wait) step for a
// demotion (#872).
const canCancel = computed(
  () => upgradeStarted.value && isUpdating.value
    && upgradeSteps.some(s => (s.id === 'wait' || s.id === 'demote') && s.status === 'active'),
);

function handleCancel() {
  // Cancel app-wide: the shared controller is the one threaded into both the
  // promotion wait and the demotion's co-signer waits, so this works whether
  // or not the modal holds its own controller (a demote routes through the
  // composable's controller, not the modal's).
  cancelRotation();
  cancelController.value?.abort();
}

async function handleConfirm() {
  if (selectedRole.value === props.currentRole || props.stewardBlockedReason) return;

  isUpdating.value = true;
  error.value = null;
  wasCancelled.value = false;

  const isStewardRole = STEWARD_ROLES.includes(selectedRole.value);
  const kind: ChangeKind = isStewardRole ? 'promote' : isDemotion.value ? 'demote' : 'credential';
  setStepsFor(kind);

  try {
    // Every role change is credential-backed (issue #20 item 3): the membership
    // credential is revoked + re-issued with the new role so the profile role
    // and the credential role can never drift. Steward roles additionally run
    // the multisig rotation to make the member a group signer.
    //
    // The credential step runs FIRST: the credential is the authoritative
    // record, so on failure nothing has changed and the profile never claims a
    // role no credential asserts. (reissueMembershipCredential also writes the
    // new role onto the profile; the explicit role write below keeps the
    // backend REST path in sync.)
    upgradeStarted.value = true;
    upgradeSteps[0].status = 'active';
    let ok: boolean;
    if (kind === 'promote') {
      // Hold a cancel handle for the between-rounds wait (#872).
      cancelController.value = new AbortController();
      ok = await upgradeMemberToSteward(props.memberAid, selectedRole.value, advanceStep, { signal: cancelController.value.signal });
    } else if (kind === 'demote') {
      ok = await demoteSteward(props.memberAid, selectedRole.value, advanceStep);
    } else {
      ok = await reissueMembershipCredential(props.memberAid, selectedRole.value, advanceStep);
    }

    if (!ok) {
      // A cancel may come from this modal's own button OR app-wide (the
      // dashboard PendingRotationNotice calls cancelRotation()): detect both —
      // the local controller's abort, or the composable's cancellation message
      // (promotion OR demotion).
      const msg = adminError.value ?? '';
      const cancelled = (cancelController.value?.signal.aborted ?? false)
        || msg.startsWith('Promotion cancelled') || msg.startsWith('Demotion cancelled');
      // Mark remaining pending steps: a cancel is not a failure, so its active
      // step reverts to pending rather than painting red.
      for (const step of upgradeSteps) {
        if (step.status === 'active') step.status = cancelled ? 'pending' : 'error';
      }
      if (cancelled) {
        // The promotion was cancelled before round 2 — no role change applied.
        wasCancelled.value = true;
        error.value = null;
        return;
      }
      // A steward refusal (e.g. not joined / behind the witnesses) says why.
      error.value = adminError.value ?? (kind === 'promote'
        ? 'Steward upgrade failed. No role change was applied — the member keeps their previous role and credential.'
        : kind === 'demote'
          ? 'Demotion failed. No role change was applied — the member keeps their previous role and credential.'
          : 'Credential re-issue failed. No role change was applied — the member keeps their previous role and credential.');
      return;
    }

    // Credential is authoritative and now asserts the new role — bring the
    // backend profile record into line.
    const result = await updateMemberRole(props.memberAid, selectedRole.value);
    if (result.error) {
      // The credential (and the profile object patched by
      // reissueMembershipCredential) already assert the new role — only the
      // backend REST mirror failed and will catch up. Log rather than
      // painting an error banner over a successful role change.
      console.warn('[ChangeRole] backend role mirror failed (non-critical):', result.error);
    }

    for (const step of upgradeSteps) step.status = 'done';
    upgradeComplete.value = true;
    emit('role-updated', selectedRole.value);
  } catch (err) {
    for (const step of upgradeSteps) {
      if (step.status === 'active') step.status = 'error';
    }
    error.value = err instanceof StewardRefusal
      ? err.userMessage
      : err instanceof Error ? err.message : 'Failed to update role';
  } finally {
    isUpdating.value = false;
    cancelController.value = null;
  }
}

function handleDone() {
  emit('close');
}
</script>

<style lang="scss" scoped>
.modal-overlay {
  /* Opens from within ProfileModal (z-index 6500), so it must sit above it;
     still below Quasar's .z-top (7000). */
  z-index: 6600;
  background-color: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(4px);
}

.modal-content {
  background-color: var(--matou-card);
}

.modal-enter-active,
.modal-leave-active {
  transition: opacity 0.2s ease;
  .modal-content {
    transition: transform 0.2s ease;
  }
}

.modal-enter-from,
.modal-leave-to {
  opacity: 0;
  .modal-content {
    transform: scale(0.95);
  }
}
</style>
