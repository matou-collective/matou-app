<template>
  <q-dialog :model-value="show" @update:model-value="(v) => !v && !busy && emit('close')">
    <q-card class="credential-dialog" style="min-width: 460px; max-width: 560px;">
      <q-card-section class="dialog-header">
        <div class="flex items-center gap-3">
          <BadgeCheck class="w-5 h-5" />
          <h3 class="text-lg font-semibold">{{ isEdit ? 'Edit credential' : 'Create a credential' }}</h3>
        </div>
      </q-card-section>

      <q-separator />

      <q-card-section class="dialog-body">
        <div class="space-y-4">
          <!-- Name -->
          <div>
            <label class="field-label" for="credential-name">Name</label>
            <input
              id="credential-name"
              v-model="displayName"
              data-test="credential-name"
              type="text"
              placeholder="e.g. Harvest Partner"
              class="text-input"
              :disabled="busy"
            />
            <!-- Slug preview — derived from the name, fixed at first create. -->
            <p class="slug-preview" data-test="slug-preview">
              <span class="slug-label">Slug</span>
              <code>{{ slugPreview || '—' }}</code>
              <span v-if="isEdit" class="slug-fixed">· fixed at create</span>
            </p>
          </div>

          <!-- Description -->
          <div>
            <label class="field-label" for="credential-description-input">Description</label>
            <textarea
              id="credential-description-input"
              v-model="description"
              data-test="credential-description-input"
              rows="2"
              placeholder="What this credential is for."
              class="text-input"
              :disabled="busy"
            />
          </div>

          <!-- Criteria (optional) -->
          <div>
            <label class="field-label" for="credential-criteria-input">Criteria <span class="optional">(optional)</span></label>
            <textarea
              id="credential-criteria-input"
              v-model="criteria"
              data-test="credential-criteria-input"
              rows="2"
              placeholder="Who may hold it."
              class="text-input"
              :disabled="busy"
            />
          </div>

          <!-- Appearance -->
          <div>
            <label class="field-label">Appearance</label>
            <CredentialAppearancePicker v-model="look" :disabled="busy" />
          </div>

          <!-- The line the dialog always carries (ADR 0311 d.3). -->
          <p class="no-powers" data-test="no-powers-note">
            This credential opens doors; it gives no powers in the app.
          </p>
          <!-- A rename / new look reaches credentials issued afterwards only. -->
          <p v-if="isEdit" class="later-only" data-test="later-only-note">
            A new name or look reaches credentials issued afterwards only — credentials already held
            keep the name and look they were issued with.
          </p>

          <div v-if="errorMessage" class="error-box" data-test="dialog-error">
            <XCircle class="w-4 h-4 shrink-0 mt-0.5" />
            <span>{{ errorMessage }}</span>
          </div>
        </div>
      </q-card-section>

      <!-- Danger area (#888): retire / delete lives here, apart from Cancel /
           Save. Shown only for a credential that allows it (not a built-in). -->
      <template v-if="canDelete">
        <q-separator />
        <q-card-section class="danger-zone" data-test="danger-zone">
          <div class="danger-text">
            <span class="danger-title">Retire or delete</span>
            <span class="danger-hint">
              Stop issuing this credential, or revoke it from everyone and remove it from the
              catalogue.
            </span>
          </div>
          <q-btn
            outline
            dense
            no-caps
            color="negative"
            class="px-3 shrink-0"
            label="Retire or delete…"
            :disable="busy"
            data-test="open-retire-delete"
            @click="emit('delete')"
          />
        </q-card-section>
      </template>

      <q-separator />

      <q-card-actions align="right" class="dialog-actions">
        <q-btn flat no-caps label="Cancel" :disable="busy" @click="emit('close')" />
        <q-btn
          unelevated
          no-caps
          color="primary"
          :label="isEdit ? 'Save' : 'Create'"
          :loading="busy"
          :disable="!canSubmit"
          data-test="credential-submit"
          @click="submit"
        />
      </q-card-actions>
    </q-card>
  </q-dialog>
</template>

<script setup lang="ts">
/**
 * The create-a-credential dialog (DDR 0312 d.3, spec §8 act 1), reused for edit
 * (rename + change-look + description/criteria, §8 acts 2–3). Fields verbatim:
 * `credential-name`, `credential-description-input`, `credential-criteria-input`,
 * the appearance picker and the `slug-preview`. The dialog always carries the
 * line "This credential opens doors; it gives no powers in the app." (ADR 0311
 * d.3), and the slug is fixed at first create (DDR 0217 r.2); a rename / new
 * look reaches later issuances only (ADR 0311 d.4).
 *
 * This dialog only COLLECTS the draft and validates it; the caller performs the
 * signed door write (create or update) through `useCatalogueManagement`.
 */
import { ref, computed, watch } from 'vue';
import { BadgeCheck, XCircle } from 'lucide-vue-next';
import CredentialAppearancePicker from './CredentialAppearancePicker.vue';
import { deriveSlug, validateDraft, type CatalogueDraft } from 'src/lib/keri/steward/catalogueManage';
import type { CatalogueEntry, CredentialLook } from 'src/lib/descriptor';
import { catalogueDisplayName, isBuiltinCredential } from 'src/lib/catalogueDisplay';

const props = defineProps<{
  show: boolean;
  /** When set, the dialog edits this entry (rename / look / text); else it creates. */
  entry?: CatalogueEntry | null;
  /** Slugs already in the catalogue — a new slug must not collide. */
  existingSlugs?: string[];
  busy?: boolean;
  /** A gateway refusal or validation error to show. */
  errorMessage?: string | null;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'create', draft: CatalogueDraft): void;
  (e: 'save', slug: string, draft: CatalogueDraft): void;
  /** Open the retire-or-delete choice for the edited entry (#888). */
  (e: 'delete'): void;
}>();

const isEdit = computed(() => !!props.entry);
const busy = computed(() => props.busy === true);
// The danger area shows only when editing a credential that may be retired /
// deleted — never on create, and never for a built-in (#888; built-ins carry
// the two app roles and show Edit only — see ManageCatalogueModal). Detection
// is by slug as well as the flag, so a built-in whose descriptor does not set
// `builtin` (pre-#889) still shows no danger area.
const canDelete = computed(() => !!props.entry && !isBuiltinCredential(props.entry));

const displayName = ref('');
const description = ref('');
const criteria = ref('');
const look = ref<CredentialLook>({});
const localError = ref<string | null>(null);

const errorMessage = computed(() => props.errorMessage || localError.value);

// The slug preview: an existing entry's fixed slug, else derived live from the name.
const slugPreview = computed(() => (props.entry ? props.entry.slug : deriveSlug(displayName.value)));
const canSubmit = computed(() => displayName.value.trim().length > 0 && !busy.value);

watch(
  () => props.show,
  (open) => {
    if (!open) return;
    localError.value = null;
    if (props.entry) {
      // Open with the resolved name so Edit is never blank — the entry's own
      // name, or the built-in / slug fallback (#888).
      displayName.value = catalogueDisplayName(props.entry);
      description.value = props.entry.description ?? '';
      criteria.value = props.entry.criteria ?? '';
      look.value = { ...props.entry.look };
    } else {
      displayName.value = '';
      description.value = '';
      criteria.value = '';
      look.value = {};
    }
  },
  { immediate: true },
);

function submit() {
  if (busy.value) return;
  const draft: CatalogueDraft = {
    displayName: displayName.value,
    description: description.value,
    criteria: criteria.value,
    look: look.value,
  };
  const reason = validateDraft(
    { displayName: draft.displayName },
    { isCreate: !props.entry, existingSlugs: new Set(props.existingSlugs ?? []) },
  );
  if (reason) {
    localError.value = reason;
    return;
  }
  localError.value = null;
  if (props.entry) emit('save', props.entry.slug, draft);
  else emit('create', draft);
}
</script>

<style scoped>
.dialog-header { background: var(--matou-primary, #1d4ed8); color: #fff; }
.field-label { display: block; font-size: 0.82rem; font-weight: 500; margin-bottom: 0.35rem; }
.optional { font-weight: 400; color: var(--matou-muted-foreground, #6b7280); }
.text-input {
  width: 100%;
  padding: 0.55rem 0.65rem;
  border: 1px solid var(--matou-border, #e5e7eb);
  border-radius: 0.5rem;
  font-size: 0.9rem;
  font-family: inherit;
  resize: vertical;
}
.slug-preview {
  margin-top: 0.4rem;
  font-size: 0.75rem;
  color: var(--matou-muted-foreground, #6b7280);
  display: flex;
  align-items: center;
  gap: 0.4rem;
}
.slug-label { text-transform: uppercase; letter-spacing: 0.04em; }
.slug-preview code {
  background: var(--matou-secondary, #f1f5f9);
  /* On the brand-tinted secondary chip, pair with secondary-foreground for AA
     contrast on a warm brand (#888). */
  color: var(--matou-secondary-foreground, #334155);
  padding: 0.1rem 0.4rem;
  border-radius: 0.3rem;
}
.slug-fixed { font-style: italic; }
.no-powers {
  font-size: 0.8rem;
  /* Text on the brand-tinted secondary surface uses secondary-foreground for
     AA contrast on a warm brand (#888). */
  color: var(--matou-secondary-foreground, #334155);
  background: var(--matou-secondary, #f1f5f9);
  border-radius: 0.5rem;
  padding: 0.5rem 0.65rem;
}
.later-only { font-size: 0.78rem; color: var(--matou-muted-foreground, #6b7280); }
.error-box {
  display: flex;
  gap: 0.5rem;
  align-items: flex-start;
  color: #b91c1c;
  background: color-mix(in srgb, #b91c1c 10%, transparent);
  border: 1px solid color-mix(in srgb, #b91c1c 30%, transparent);
  border-radius: 0.5rem;
  padding: 0.5rem 0.65rem;
  font-size: 0.82rem;
}
.dialog-actions { padding: 0.65rem 1rem; }
.danger-zone {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.75rem 1rem;
  background: color-mix(in srgb, var(--matou-destructive, #c8463a) 6%, transparent);
}
.danger-text { display: flex; flex-direction: column; gap: 0.15rem; min-width: 0; }
.danger-title {
  font-size: 0.85rem;
  font-weight: 600;
  color: var(--matou-destructive, #b91c1c);
}
.danger-hint { font-size: 0.76rem; color: var(--matou-muted-foreground, #6b7280); }
</style>
