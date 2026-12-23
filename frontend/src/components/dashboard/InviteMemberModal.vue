<template>
  <q-dialog :model-value="modelValue" @update:model-value="$emit('update:modelValue', $event)">
    <q-card class="invite-modal" style="min-width: 420px; max-width: 540px;">
      <q-card-section class="modal-header">
        <div class="flex items-center gap-3">
          <UserPlus class="w-5 h-5" />
          <div>
            <h3 class="text-lg font-semibold">Invite Member</h3>
            <p class="text-sm" style="opacity: 0.85">
              {{ isIdssBackend ? 'Create an invite link with a credential preset' : 'Create an invitation code and endorsement' }}
            </p>
          </div>
        </div>
      </q-card-section>

      <q-separator />

      <!-- ============================= IDSS backend ============================= -->
      <!-- Mint the gateway's invite token through the steward door, carrying a
           credential preset (spec §7). No ephemeral agent, no endorsement — the
           gateway bakes the preset into the token and returns the app-first link. -->
      <template v-if="isIdssBackend">
        <!-- Preset picker -->
        <q-card-section v-if="!idssResult" class="modal-body">
          <div class="space-y-4">
            <div>
              <label class="block text-sm font-medium mb-1.5">Credential preset</label>
              <p class="text-xs text-muted-foreground mb-2">
                Pick what the member is issued when they join. Membership is always included.
              </p>
              <div class="preset-grid">
                <button
                  v-for="entry in presetEntries"
                  :key="entry.slug"
                  type="button"
                  class="preset-card"
                  :class="{ selected: isPresetSelected(entry.slug), locked: entry.slug === MEMBERSHIP_SLUG }"
                  :disabled="entry.slug === MEMBERSHIP_SLUG || idssSubmitting"
                  @click="togglePreset(entry.slug)"
                >
                  <CheckSquare v-if="isPresetSelected(entry.slug)" class="w-4 h-4 shrink-0" />
                  <Square v-else class="w-4 h-4 shrink-0 opacity-60" />
                  <div class="preset-card-text">
                    <span class="preset-card-name">{{ entry.displayName || entry.slug }}</span>
                    <span v-if="entry.slug === MEMBERSHIP_SLUG" class="preset-card-tag">Always included</span>
                  </div>
                </button>
                <p v-if="presetEntries.length === 0" class="text-xs text-muted-foreground">
                  No credentials in the catalogue yet.
                </p>
              </div>
            </div>

            <div>
              <label class="block text-sm font-medium mb-1.5">Uses</label>
              <select
                v-model="useMode"
                class="w-full px-3 py-2.5 bg-background border border-border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                :disabled="idssSubmitting"
              >
                <option value="single">Single use (one person)</option>
                <option value="multi">Multi use (reusable until it expires)</option>
              </select>
            </div>

            <div>
              <label class="block text-sm font-medium mb-1.5">Expires</label>
              <select
                v-model="expiry"
                class="w-full px-3 py-2.5 bg-background border border-border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                :disabled="idssSubmitting"
              >
                <option value="0">No expiry</option>
                <option value="1">In 1 day</option>
                <option value="7">In 7 days</option>
                <option value="30">In 30 days</option>
              </select>
            </div>

            <!-- Error -->
            <div v-if="idssError" class="error-box bg-destructive/10 border border-destructive/30 rounded-lg p-3">
              <div class="flex items-start gap-2">
                <XCircle class="w-4 h-4 text-destructive shrink-0 mt-0.5" />
                <span class="text-sm text-destructive">{{ idssError }}</span>
              </div>
            </div>
          </div>
        </q-card-section>

        <!-- Result: app-first link + QR -->
        <q-card-section v-else class="modal-body">
          <div class="space-y-4">
            <div class="success-box bg-accent/10 border border-accent/20 rounded-lg p-3">
              <div class="flex items-start gap-2">
                <CheckCircle2 class="w-4 h-4 text-accent shrink-0 mt-0.5" />
                <span class="text-sm">Invite link created. It opens the {{ KIT.brand.name }} app.</span>
              </div>
            </div>

            <div v-if="idssQrDataUrl" class="flex justify-center">
              <img :src="idssQrDataUrl" alt="Invite QR code" class="invite-qr" />
            </div>

            <div>
              <label class="block text-sm font-medium mb-1.5">Invite link</label>
              <div class="flex gap-2">
                <input
                  :value="idssResult.link"
                  type="text"
                  readonly
                  class="flex-1 px-3 py-2.5 bg-secondary/50 border border-border rounded-lg text-xs font-mono focus:outline-none"
                />
                <button
                  class="px-3 py-2.5 bg-primary text-white rounded-lg text-sm font-medium hover:bg-primary/90 transition-colors shrink-0"
                  @click="copyIdssLink"
                >
                  {{ copied ? 'Copied!' : 'Copy' }}
                </button>
              </div>
              <p class="text-xs text-muted-foreground mt-1.5">
                Share this link or QR. {{ useMode === 'single' ? 'It can only be used once.' : 'It can be reused until it expires.' }}
              </p>
            </div>
          </div>
        </q-card-section>

        <q-separator />

        <q-card-actions align="right" class="modal-footer">
          <template v-if="!idssResult">
            <button
              class="px-4 py-2 text-sm text-muted-foreground hover:text-foreground transition-colors rounded-lg"
              :disabled="idssSubmitting"
              @click="$emit('update:modelValue', false)"
            >
              Cancel
            </button>
            <button
              class="px-4 py-2 bg-primary text-white rounded-lg text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50"
              :disabled="idssSubmitting"
              @click="handleCreateIdss"
            >
              <span v-if="idssSubmitting" class="flex items-center gap-2">
                <Loader2 class="w-3.5 h-3.5 animate-spin" />
                Creating...
              </span>
              <span v-else>Create invite link</span>
            </button>
          </template>
          <template v-else>
            <button
              class="px-4 py-2 text-sm text-muted-foreground hover:text-foreground transition-colors rounded-lg"
              @click="handleCreateAnotherIdss"
            >
              Create Another
            </button>
            <button
              class="px-4 py-2 bg-primary text-white rounded-lg text-sm font-medium hover:bg-primary/90 transition-colors"
              @click="$emit('update:modelValue', false)"
            >
              Done
            </button>
          </template>
        </q-card-actions>
      </template>

      <!-- ============================ Coa-only backend ========================== -->
      <!-- The pre-created invite (ephemeral agent + mnemonic + endorsement) —
           unchanged; it must work with no gateway (spec §11). -->
      <template v-else>
        <!-- Form -->
        <q-card-section v-if="!result" class="modal-body">
          <div class="space-y-4">
            <div>
              <label class="block text-sm font-medium mb-1.5">Invitee Name</label>
              <input
                v-model="inviteeName"
                type="text"
                class="w-full px-3 py-2.5 bg-background border border-border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                placeholder=""
                :disabled="isSubmitting"
              />
            </div>

            <div>
              <label class="block text-sm font-medium mb-1.5">Reason for Endorsement</label>
              <textarea
                v-model="endorsementReason"
                class="w-full px-3 py-2.5 bg-background border border-border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/50 resize-none"
                placeholder=""
                rows="3"
                :disabled="isSubmitting"
              />
            </div>

            <div v-if="isSteward">
              <label class="block text-sm font-medium mb-1.5">Initial Role</label>
              <select
                v-model="initialRole"
                class="w-full px-3 py-2.5 bg-background border border-border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                :disabled="isSubmitting"
              >
                <option value="Member">Member</option>
                <option value="Contributor">Contributor</option>
                <option value="Community Steward">Community Steward</option>
                <option value="Operations Steward">Operations Steward</option>
                <option value="Founding Member">Founding Member</option>
                <option value="Financial Steward">Financial Steward</option>
                <option value="Governance Steward">Governance Steward</option>
                <option value="Treasury Steward">Treasury Steward</option>
                <option value="Technical Steward">Technical Steward</option>
                <option value="Cultural Steward">Cultural Steward</option>
              </select>
            </div>

            <div>
              <label class="block text-sm font-medium mb-1.5">Email *</label>
              <input
                v-model="inviteeEmail"
                type="email"
                required
                class="w-full px-3 py-2.5 bg-background border border-border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                placeholder=""
                :disabled="isSubmitting"
              />
              <p class="text-xs text-muted-foreground mt-1">The invite code will be emailed after creation</p>
            </div>

            <!-- Progress -->
            <div v-if="isSubmitting" class="progress-box bg-primary/5 border border-primary/20 rounded-lg p-3">
              <div class="flex items-center gap-2">
                <Loader2 class="w-4 h-4 text-primary animate-spin shrink-0" />
                <span class="text-sm text-foreground">{{ progress }}</span>
              </div>
            </div>

            <!-- Error -->
            <div v-if="inviteError" class="error-box bg-destructive/10 border border-destructive/30 rounded-lg p-3">
              <div class="flex items-start gap-2">
                <XCircle class="w-4 h-4 text-destructive shrink-0 mt-0.5" />
                <span class="text-sm text-destructive">{{ inviteError }}</span>
              </div>
            </div>
          </div>
        </q-card-section>

        <!-- Success Result -->
        <q-card-section v-else class="modal-body">
          <div class="space-y-4">
            <div class="success-box bg-accent/10 border border-accent/20 rounded-lg p-3">
              <div class="flex items-start gap-2">
                <CheckCircle2 class="w-4 h-4 text-accent shrink-0 mt-0.5" />
                <span class="text-sm">Invitation created for <strong>{{ inviteeName }}</strong></span>
              </div>
            </div>

            <div>
              <label class="block text-sm font-medium mb-1.5">Invite Code</label>
              <div class="flex gap-2">
                <input
                  :value="result.inviteCode"
                  type="text"
                  readonly
                  class="flex-1 px-3 py-2.5 bg-secondary/50 border border-border rounded-lg text-xs font-mono focus:outline-none"
                />
                <button
                  class="px-3 py-2.5 bg-primary text-white rounded-lg text-sm font-medium hover:bg-primary/90 transition-colors shrink-0"
                  @click="copyLink"
                >
                  {{ copied ? 'Copied!' : 'Copy' }}
                </button>
              </div>
              <p class="text-xs text-muted-foreground mt-1.5">
                Share this code with {{ inviteeName }}. It can only be used once.
              </p>
            </div>

            <!-- Email invite -->
            <div v-if="inviteeEmail.trim()" class="email-send-box border border-border rounded-lg p-3">
              <div v-if="emailSent" class="flex items-center gap-2">
                <Mail class="w-4 h-4 text-accent shrink-0" />
                <span class="text-sm text-accent">Invite emailed to {{ inviteeEmail }}</span>
              </div>
              <div v-else-if="emailError" class="space-y-2">
                <div class="flex items-start gap-2">
                  <XCircle class="w-4 h-4 text-destructive shrink-0 mt-0.5" />
                  <span class="text-sm text-destructive">{{ emailError }}</span>
                </div>
                <button
                  class="w-full px-3 py-2 bg-primary text-white rounded-lg text-sm font-medium hover:bg-primary/90 transition-colors"
                  @click="handleSendEmail"
                >
                  Retry
                </button>
              </div>
              <div v-else>
                <button
                  class="w-full px-3 py-2 bg-primary text-white rounded-lg text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                  :disabled="emailSending"
                  @click="handleSendEmail"
                >
                  <Loader2 v-if="emailSending" class="w-3.5 h-3.5 animate-spin" />
                  <Mail v-else class="w-3.5 h-3.5" />
                  <span>{{ emailSending ? 'Sending...' : `Email invite to ${inviteeEmail}` }}</span>
                </button>
              </div>
            </div>

            <div class="aid-info bg-secondary/50 border border-border rounded-lg p-3">
              <div class="text-xs text-muted-foreground mb-1">Invitee AID</div>
              <code class="text-xs font-mono text-foreground/80 break-all">{{ result.inviteeAid }}</code>
            </div>
          </div>
        </q-card-section>

        <q-separator />

        <q-card-actions align="right" class="modal-footer">
          <template v-if="!result">
            <button
              class="px-4 py-2 text-sm text-muted-foreground hover:text-foreground transition-colors rounded-lg"
              :disabled="isSubmitting"
              @click="$emit('update:modelValue', false)"
            >
              Cancel
            </button>
            <button
              class="px-4 py-2 bg-primary text-white rounded-lg text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50"
              :disabled="!inviteeName.trim() || !endorsementReason.trim() || !inviteeEmail.trim() || isSubmitting"
              @click="handleCreate"
            >
              <span v-if="isSubmitting" class="flex items-center gap-2">
                <Loader2 class="w-3.5 h-3.5 animate-spin" />
                Creating...
              </span>
              <span v-else>Create Invitation</span>
            </button>
          </template>
          <template v-else>
            <button
              class="px-4 py-2 text-sm text-muted-foreground hover:text-foreground transition-colors rounded-lg"
              @click="handleCreateAnother"
            >
              Invite Another
            </button>
            <button
              class="px-4 py-2 bg-primary text-white rounded-lg text-sm font-medium hover:bg-primary/90 transition-colors"
              @click="$emit('update:modelValue', false)"
            >
              Done
            </button>
          </template>
        </q-card-actions>
      </template>
    </q-card>
  </q-dialog>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import QRCode from 'qrcode';
import {
  UserPlus,
  Loader2,
  XCircle,
  CheckCircle2,
  CheckSquare,
  Square,
  Mail,
} from 'lucide-vue-next';
import { usePreCreatedInvite } from 'src/composables/usePreCreatedInvite';
import { useIdssInvite } from 'src/composables/useIdssInvite';
import { useCatalogueStore } from 'stores/catalogue';
import { MEMBERSHIP_SLUG, ADMINISTRATOR_SLUG } from 'src/lib/descriptor';
import { sendInviteEmail } from 'src/lib/api/client';
import { useAppStore } from 'stores/app';
import { KIT } from 'src/generated/kit';

const props = defineProps<{
  modelValue: boolean;
  isSteward?: boolean;
}>();

// On an IDSS backend the Invite mints the gateway token with a preset (§7); the
// Coa-only pre-created invite stays for Coa-only backends (§11).
const appStore = useAppStore();
const isIdssBackend = computed(() => appStore.isIdssBackend);

defineEmits<{
  (e: 'update:modelValue', value: boolean): void;
}>();

// ---- Coa-only pre-created invite (unchanged) ----
const { isSubmitting, error: inviteError, progress, result, createInvite, reset } = usePreCreatedInvite();

const inviteeName = ref('');
const endorsementReason = ref('');
const initialRole = ref('Member');
const inviteeEmail = ref('');
const copied = ref(false);
const emailSending = ref(false);
const emailSent = ref(false);
const emailError = ref('');

// ---- IDSS gateway invite (§7) ----
const catalogue = useCatalogueStore();
const {
  isSubmitting: idssSubmitting,
  error: idssError,
  result: idssResult,
  createInvite: createIdssInvite,
  reset: resetIdss,
} = useIdssInvite();

// The catalogue entries offerable as a preset — retired entries are hidden
// (§7), and Administrator is withheld: founding member is conferred by the
// promotion rail, never an invite preset (§5.2, the #669 guard). Membership is
// sorted first (it is always included and locked on).
const presetEntries = computed(() => {
  const offerable = catalogue.offerable.filter((e) => e.slug !== ADMINISTRATOR_SLUG);
  return [...offerable].sort((a, b) =>
    a.slug === MEMBERSHIP_SLUG ? -1 : b.slug === MEMBERSHIP_SLUG ? 1 : 0,
  );
});
// Membership is locked on; the steward ticks any extra credentials.
const selectedPresets = ref<string[]>([MEMBERSHIP_SLUG]);
const useMode = ref<'single' | 'multi'>('single');
const expiry = ref('0');
const idssQrDataUrl = ref<string | null>(null);

function isPresetSelected(slug: string): boolean {
  return slug === MEMBERSHIP_SLUG || selectedPresets.value.includes(slug);
}

function togglePreset(slug: string) {
  if (slug === MEMBERSHIP_SLUG) return; // locked on
  const i = selectedPresets.value.indexOf(slug);
  if (i === -1) selectedPresets.value.push(slug);
  else selectedPresets.value.splice(i, 1);
}

// Load the catalogue when the modal opens on an IDSS backend, so the preset
// picker has the community's credentials to show.
onMounted(() => {
  if (isIdssBackend.value && !catalogue.loaded) void catalogue.load();
});
watch(
  () => props.modelValue,
  (open) => {
    if (open && isIdssBackend.value && !catalogue.loaded) void catalogue.load();
  },
);

// Render the app-first link as a QR when the gateway mints it.
watch(idssResult, async (r) => {
  if (!r) {
    idssQrDataUrl.value = null;
    return;
  }
  try {
    idssQrDataUrl.value = await QRCode.toDataURL(r.link, { margin: 1, width: 256 });
  } catch {
    idssQrDataUrl.value = null; // the copyable link still stands
  }
});

async function handleCreateIdss() {
  await createIdssInvite({
    presetSlugs: selectedPresets.value,
    singleUse: useMode.value === 'single',
    expiresInDays: Number(expiry.value),
  });
}

function handleCreateAnotherIdss() {
  resetIdss();
  selectedPresets.value = [MEMBERSHIP_SLUG];
  useMode.value = 'single';
  expiry.value = '0';
  idssQrDataUrl.value = null;
  copied.value = false;
}

function copyIdssLink() {
  if (!idssResult.value) return;
  navigator.clipboard.writeText(idssResult.value.link);
  copied.value = true;
  setTimeout(() => {
    copied.value = false;
  }, 2000);
}

async function handleCreate() {
  if (!inviteeName.value.trim() || !endorsementReason.value.trim()) return;
  await createInvite({
    inviteeName: inviteeName.value.trim(),
    reason: endorsementReason.value.trim(),
    role: initialRole.value,
  });
}

async function handleSendEmail() {
  if (!result.value || !inviteeEmail.value.trim()) return;

  emailSending.value = true;
  emailError.value = '';

  try {
    const response = await sendInviteEmail({
      email: inviteeEmail.value.trim(),
      inviteCode: result.value.inviteCode,
      inviterName: 'Organisation Admin',
      inviteeName: inviteeName.value.trim(),
    });

    if (response.success) {
      emailSent.value = true;
    } else {
      emailError.value = response.error ?? 'Failed to send email';
    }
  } catch (err) {
    emailError.value = err instanceof Error ? err.message : 'Failed to send email';
  } finally {
    emailSending.value = false;
  }
}

function handleCreateAnother() {
  reset();
  inviteeName.value = '';
  endorsementReason.value = '';
  initialRole.value = 'Member';
  inviteeEmail.value = '';
  copied.value = false;
  emailSending.value = false;
  emailSent.value = false;
  emailError.value = '';
}

function copyLink() {
  if (!result.value) return;
  navigator.clipboard.writeText(result.value.inviteCode);
  copied.value = true;
  setTimeout(() => {
    copied.value = false;
  }, 2000);
}

defineExpose({ isSubmitting, progress });
</script>

<style lang="scss" scoped>
.invite-modal {
  background-color: var(--matou-card);
  border-radius: 12px;
}

.modal-header {
  padding: 1.25rem 1.5rem;
  background: var(--matou-brand-gradient);
  color: white;
  border-radius: 12px 12px 0 0;
}

.modal-body {
  padding: 1.25rem 1.5rem;
}

.modal-footer {
  padding: 0.75rem 1.5rem;
  gap: 0.5rem;
}

.progress-box {
  background-color: color-mix(in srgb, var(--matou-primary) 5%, transparent);
  border-color: color-mix(in srgb, var(--matou-primary) 20%, transparent);
}

.error-box {
  background-color: rgba(239, 68, 68, 0.1);
  border-color: rgba(239, 68, 68, 0.3);
}

.success-box {
  background-color: color-mix(in srgb, var(--matou-accent) 10%, transparent);
  border-color: color-mix(in srgb, var(--matou-accent) 20%, transparent);
}

.preset-grid {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.preset-card {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  width: 100%;
  padding: 0.75rem;
  text-align: left;
  background-color: var(--matou-background, transparent);
  border: 1px solid var(--matou-border, rgba(0, 0, 0, 0.1));
  border-radius: 0.5rem;
  transition: border-color 0.15s, background-color 0.15s;
  cursor: pointer;

  &.selected {
    border-color: var(--matou-primary);
    background-color: color-mix(in srgb, var(--matou-primary) 6%, transparent);
  }

  &.locked {
    cursor: default;
  }

  &:disabled:not(.locked) {
    opacity: 0.6;
    cursor: not-allowed;
  }
}

.preset-card-text {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
}

.preset-card-name {
  font-size: 0.875rem;
  font-weight: 500;
}

.preset-card-tag {
  font-size: 0.6875rem;
  opacity: 0.7;
}

.invite-qr {
  width: 200px;
  height: 200px;
  border-radius: 0.5rem;
  background: white;
  padding: 0.5rem;
}
</style>
