<template>
  <q-dialog :model-value="show" @update:model-value="(v) => !v && !busy && emit('close')">
    <q-card class="catalogue-modal" style="min-width: 520px; max-width: 640px;">
      <q-card-section class="modal-header">
        <div class="flex items-center justify-between w-full">
          <div class="flex items-center gap-3">
            <Layers class="w-5 h-5" />
            <h3 class="text-lg font-semibold">Credentials</h3>
          </div>
          <q-btn
            unelevated
            no-caps
            dense
            color="white"
            text-color="primary"
            class="px-3"
            icon="add"
            label="Create credential"
            data-test="create-credential-btn"
            :disable="busy"
            @click="openCreate"
          />
        </div>
      </q-card-section>

      <q-separator />

      <q-card-section class="modal-body">
        <p class="intro">
          The community's credential catalogue. A credential opens doors; it gives no powers in the
          app. A rename or new look reaches credentials issued afterwards only.
        </p>

        <div v-if="catalogue.loading" class="muted-row">
          <Loader2 class="w-4 h-4 animate-spin" /> Loading the catalogue…
        </div>
        <div v-else-if="entries.length === 0" class="muted-row">No credentials defined yet.</div>

        <ul v-else class="catalogue-list">
          <li
            v-for="entry in entries"
            :key="entry.slug"
            class="catalogue-card"
            :class="{ retired: entry.retired }"
            data-test="catalogue-card"
            :data-slug="entry.slug"
          >
            <span class="card-mark">
              <CredentialLookMark :look="entry.look" :icon-size="20" />
            </span>
            <span class="card-text">
              <span class="card-name-row">
                <span class="card-name">{{ catalogueDisplayName(entry) }}</span>
                <span class="card-tag">{{ isBuiltinCredential(entry) ? 'Built-in' : 'Credential' }}</span>
                <span v-if="entry.retired" class="card-tag retired-tag" data-test="retired-tag">Retired</span>
              </span>
              <span class="card-slug">{{ entry.slug }}</span>
              <span v-if="entry.description" class="card-desc">{{ entry.description }}</span>
            </span>
            <span class="card-actions">
              <q-btn
                outline
                dense
                no-caps
                color="primary"
                label="Edit"
                class="px-3"
                :disable="busy"
                :data-test="'edit-' + entry.slug"
                @click="openEdit(entry)"
              />
            </span>
          </li>
        </ul>

        <div v-if="error" class="error-box" data-test="catalogue-error">
          <XCircle class="w-4 h-4 shrink-0 mt-0.5" />
          <span>{{ error }}</span>
        </div>
      </q-card-section>
    </q-card>
  </q-dialog>

  <!-- Create / edit dialog -->
  <CreateCredentialDialog
    :show="showEditor"
    :entry="editingEntry"
    :existing-slugs="existingSlugs"
    :busy="busy"
    :error-message="editorError"
    @close="closeEditor"
    @create="onCreate"
    @save="onSave"
    @delete="onEditorDelete"
  />

  <!-- Retire / delete choice (ADR 0311 d.6: revoke-from-all or retire) -->
  <q-dialog :model-value="!!deletingEntry" @update:model-value="(v) => !v && !busy && closeDelete()">
    <q-card v-if="deletingEntry" class="delete-dialog" style="min-width: 440px; max-width: 520px;">
      <q-card-section class="modal-header danger">
        <div class="flex items-center gap-3">
          <AlertTriangle class="w-5 h-5" />
          <h3 class="text-lg font-semibold">Retire or delete “{{ catalogueDisplayName(deletingEntry) }}”</h3>
        </div>
      </q-card-section>
      <q-separator />
      <q-card-section class="delete-body">
        <p class="holders-line" data-test="holders-line">
          <template v-if="holdersLoading"><Loader2 class="w-4 h-4 animate-spin inline" /> Counting holders…</template>
          <template v-else-if="holders.length === 0">No one currently holds this credential.</template>
          <template v-else>
            <strong>{{ holders.length }}</strong>
            {{ holders.length === 1 ? 'member holds' : 'members hold' }} this credential.
          </template>
        </p>

        <label class="choice" :class="{ selected: mode === 'retire' }">
          <input type="radio" value="retire" v-model="mode" :disabled="busy" data-test="mode-retire" />
          <span>
            <strong>Retire</strong> — stop issuing it; existing holders keep theirs.
          </span>
        </label>
        <label class="choice" :class="{ selected: mode === 'revoke' }">
          <input type="radio" value="revoke" v-model="mode" :disabled="busy" data-test="mode-revoke" />
          <span>
            <strong>Revoke from everyone and delete</strong> — revoke every holder's credential, then
            remove it from the catalogue. This cannot be undone.
          </span>
        </label>

        <p v-if="progressTotal > 0" class="progress-line" data-test="revoke-progress">
          Revoking {{ progressDone }} of {{ progressTotal }}…
        </p>

        <div v-if="deleteError" class="error-box" data-test="delete-error">
          <XCircle class="w-4 h-4 shrink-0 mt-0.5" />
          <span>{{ deleteError }}</span>
        </div>
      </q-card-section>
      <q-separator />
      <q-card-actions align="right" class="dialog-actions">
        <q-btn flat no-caps label="Cancel" :disable="busy" @click="closeDelete" />
        <q-btn
          unelevated
          no-caps
          :color="mode === 'revoke' ? 'negative' : 'primary'"
          :label="mode === 'revoke' ? 'Revoke & delete' : 'Retire'"
          :loading="busy"
          data-test="confirm-delete"
          @click="confirmDelete"
        />
      </q-card-actions>
    </q-card>
  </q-dialog>
</template>

<script setup lang="ts">
/**
 * Manage the catalogue from the app (spec §8, this repo's #871): the control
 * panel's catalogue drawn as credential cards (mark, name, Built-in/Credential
 * tag, slug line, description), the create dialog, and the card detail's
 * retire / delete choice (revoke-from-all or retire, ADR 0311 d.6). Each write
 * is a signed steward-door post through `useCatalogueManagement`; after a write
 * the catalogue store is refreshed so the republished `credentials` block shows.
 *
 * Built-ins (`membership`/`administrator`) can be renamed and re-looked but
 * NEVER deleted — they carry the two app roles (§3.4), so a built-in card shows
 * Edit but no Retire/Delete.
 */
import { ref, computed, watch } from 'vue';
import { Notify } from 'quasar';
import { Layers, XCircle, Loader2, AlertTriangle } from 'lucide-vue-next';
import CredentialLookMark from './CredentialLookMark.vue';
import CreateCredentialDialog from './CreateCredentialDialog.vue';
import { useCatalogueManagement } from 'src/composables/useCatalogueManagement';
import { useCatalogueStore } from 'src/stores/catalogue';
import type { CatalogueEntry, CredentialLook } from 'src/lib/descriptor';
import { catalogueDisplayName, isBuiltinCredential } from 'src/lib/catalogueDisplay';
import type { CatalogueDraft, CatalogueUpdate } from 'src/lib/keri/steward/catalogueManage';

const props = defineProps<{ show: boolean }>();
const emit = defineEmits<{ (e: 'close'): void }>();

const catalogue = useCatalogueStore();
const {
  isProcessing,
  error,
  createCatalogueCredential,
  updateCatalogueCredential,
  listCatalogueCredentialHolders,
  deleteCatalogueCredential,
  clearError,
} = useCatalogueManagement();

/** Structural look comparison (key-order insensitive, unlike JSON.stringify). */
function looksEqual(a: CredentialLook, b: CredentialLook): boolean {
  return (
    (a.icon ?? '') === (b.icon ?? '') &&
    (a.background ?? '') === (b.background ?? '') &&
    (a.image?.url ?? '') === (b.image?.url ?? '') &&
    (a.image?.digest ?? '') === (b.image?.digest ?? '')
  );
}

const entries = computed<CatalogueEntry[]>(() => catalogue.entries);
const existingSlugs = computed(() => catalogue.entries.map((e) => e.slug));
const busy = computed(() => isProcessing.value);

// --- Create / edit ---
const showEditor = ref(false);
const editingEntry = ref<CatalogueEntry | null>(null);
const editorError = ref<string | null>(null);

function openCreate() {
  clearError();
  editingEntry.value = null;
  editorError.value = null;
  showEditor.value = true;
}
function openEdit(entry: CatalogueEntry) {
  clearError();
  editingEntry.value = entry;
  editorError.value = null;
  showEditor.value = true;
}
function closeEditor() {
  if (busy.value) return;
  showEditor.value = false;
  editingEntry.value = null;
}

// Retire / delete now lives in the Edit dialog's danger area (#888). The dialog
// emits `delete` for a credential that allows it (never a built-in); close the
// editor and open the existing retire-or-delete choice for that entry.
function onEditorDelete() {
  const entry = editingEntry.value;
  if (!entry || busy.value) return;
  showEditor.value = false;
  editingEntry.value = null;
  void openDelete(entry);
}

async function onCreate(draft: CatalogueDraft) {
  editorError.value = null;
  try {
    await createCatalogueCredential(draft);
    Notify.create({ type: 'positive', message: `Created “${draft.displayName.trim()}”.` });
    await catalogue.refresh();
    showEditor.value = false;
  } catch (err) {
    editorError.value = err instanceof Error ? err.message : String(err);
  }
}

async function onSave(slug: string, draft: CatalogueDraft) {
  editorError.value = null;
  const entry = editingEntry.value;
  if (!entry) return;
  // One partial update carrying only the fields that actually changed — a
  // rename, a new description/criteria and a change-look all ride the same post
  // (ADR 0311 d.4: reaches later issuances only), and an unchanged field is
  // never sent so it cannot clobber the record.
  const update: CatalogueUpdate = {};
  // Compare against the RESOLVED name (#888): the dialog pre-fills with
  // catalogueDisplayName(entry), so a steward who leaves a built-in's fallback
  // name untouched sends no phantom rename.
  if (draft.displayName.trim() !== catalogueDisplayName(entry)) update.displayName = draft.displayName;
  if (draft.description.trim() !== (entry.description ?? '')) update.description = draft.description;
  if ((draft.criteria ?? '').trim() !== (entry.criteria ?? '')) update.criteria = draft.criteria;
  if (!looksEqual(draft.look, entry.look)) update.look = draft.look;

  if (Object.keys(update).length === 0) {
    // Nothing changed — close without a misleading "updated" and without a
    // no-op door post.
    showEditor.value = false;
    editingEntry.value = null;
    return;
  }
  try {
    await updateCatalogueCredential(slug, update);
    Notify.create({ type: 'positive', message: 'Credential updated.' });
    await catalogue.refresh();
    showEditor.value = false;
    editingEntry.value = null;
  } catch (err) {
    editorError.value = err instanceof Error ? err.message : String(err);
  }
}

// --- Retire / delete ---
const deletingEntry = ref<CatalogueEntry | null>(null);
const mode = ref<'retire' | 'revoke'>('retire');
const holders = ref<Array<{ aid: string; said: string }>>([]);
const holdersLoading = ref(false);
const deleteError = ref<string | null>(null);
const progressDone = ref(0);
const progressTotal = ref(0);

async function openDelete(entry: CatalogueEntry) {
  clearError();
  deletingEntry.value = entry;
  mode.value = 'retire';
  deleteError.value = null;
  progressDone.value = 0;
  progressTotal.value = 0;
  holders.value = [];
  holdersLoading.value = true;
  try {
    holders.value = await listCatalogueCredentialHolders(entry.slug);
  } catch {
    holders.value = [];
  } finally {
    holdersLoading.value = false;
  }
}
function closeDelete() {
  if (busy.value) return;
  deletingEntry.value = null;
}

async function confirmDelete() {
  const entry = deletingEntry.value;
  if (!entry || busy.value) return;
  deleteError.value = null;
  progressDone.value = 0;
  progressTotal.value = mode.value === 'revoke' ? holders.value.length : 0;
  const result = await deleteCatalogueCredential({
    entry,
    mode: mode.value,
    onProgress: (done, total) => {
      progressDone.value = done;
      progressTotal.value = total;
    },
  });
  if (result.outcome === 'deleted') {
    Notify.create({
      type: 'positive',
      message:
        mode.value === 'revoke'
          ? `Revoked and deleted “${catalogueDisplayName(entry)}”.`
          : `Retired “${catalogueDisplayName(entry)}”.`,
    });
    await catalogue.refresh();
    deletingEntry.value = null;
  } else {
    deleteError.value = result.message;
  }
}

watch(
  () => props.show,
  (open) => {
    if (open) {
      clearError();
      void catalogue.load();
    }
  },
  { immediate: true },
);
</script>

<style scoped>
.modal-header { background: var(--matou-primary, #1d4ed8); color: #fff; }
.modal-header.danger { background: #b91c1c; }
.intro { font-size: 0.82rem; color: var(--matou-muted-foreground, #6b7280); margin-bottom: 0.85rem; }
.muted-row { display: flex; align-items: center; gap: 0.5rem; font-size: 0.85rem; color: var(--matou-muted-foreground, #6b7280); padding: 0.75rem 0; }
.catalogue-list { display: flex; flex-direction: column; gap: 0.6rem; list-style: none; margin: 0; padding: 0; }
.catalogue-card {
  display: flex;
  align-items: flex-start;
  gap: 0.75rem;
  padding: 0.75rem;
  border: 1px solid var(--matou-border, #e5e7eb);
  border-radius: 0.65rem;
}
.catalogue-card.retired { opacity: 0.6; }
.card-mark { width: 40px; height: 40px; border-radius: 0.55rem; overflow: hidden; flex-shrink: 0; }
.card-text { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 0.15rem; }
.card-name-row { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
.card-name { font-weight: 600; font-size: 0.92rem; }
.card-tag {
  font-size: 0.65rem;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  padding: 0.1rem 0.4rem;
  border-radius: 0.3rem;
  background: var(--matou-secondary, #f1f5f9);
  /* Text on the brand-tinted secondary surface uses secondary-foreground (the
     token paired with it), which clears AA on a warm brand where
     muted-foreground on secondary would not (#888). */
  color: var(--matou-secondary-foreground, #334155);
}
.card-tag.retired-tag { background: #fde68a; color: #92400e; }
.card-slug { font-size: 0.72rem; font-family: monospace; color: var(--matou-muted-foreground, #94a3b8); }
.card-desc { font-size: 0.8rem; color: var(--matou-muted-foreground, #6b7280); }
.card-actions { display: flex; flex-direction: column; gap: 0.1rem; flex-shrink: 0; }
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
  margin-top: 0.85rem;
}
.delete-body { display: flex; flex-direction: column; gap: 0.75rem; }
.holders-line { font-size: 0.85rem; }
.choice {
  display: flex;
  gap: 0.6rem;
  align-items: flex-start;
  padding: 0.65rem;
  border: 1px solid var(--matou-border, #e5e7eb);
  border-radius: 0.55rem;
  font-size: 0.85rem;
  cursor: pointer;
}
.choice.selected { border-color: var(--matou-primary, #1d4ed8); }
.progress-line { font-size: 0.8rem; color: var(--matou-muted-foreground, #6b7280); }
.dialog-actions { padding: 0.65rem 1rem; }
</style>
