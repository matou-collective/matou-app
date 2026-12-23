<template>
  <Teleport to="body">
    <Transition name="modal">
      <div
        v-if="show"
        class="modal-overlay fixed inset-0 flex items-center justify-center p-4"
        @click.self="!busy && $emit('close')"
      >
        <div class="modal-content bg-card border border-border rounded-2xl shadow-xl max-w-md w-full overflow-hidden flex flex-col max-h-[85vh]">
          <!-- Header -->
          <div class="modal-header bg-primary p-4 border-b border-white/20 flex items-center justify-between">
            <h3 class="font-semibold text-lg text-white">Credentials</h3>
            <q-btn v-if="!busy" flat @click="$emit('close')" class="p-1.5 rounded-lg transition-colors" aria-label="Close">
              <X class="w-5 h-5 text-white" />
            </q-btn>
          </div>

          <div class="modal-body p-4 overflow-y-auto">
            <p class="text-sm text-black/70 mb-4">
              Issue or revoke credentials for <strong>{{ memberName }}</strong>.
            </p>

            <!-- A gateway floor refusal (or other error) — shown prominently -->
            <div
              v-if="floorMessage"
              data-test="floor-refusal"
              class="mb-4 p-3 bg-destructive/10 border border-destructive/20 rounded-lg"
            >
              <p class="text-sm font-medium text-destructive">Can't revoke this credential</p>
              <p class="text-sm text-destructive/90 mt-1">{{ floorMessage }}</p>
            </div>
            <div v-else-if="actionError" class="mb-4 p-3 bg-destructive/10 border border-destructive/20 rounded-lg">
              <p class="text-sm text-destructive">{{ actionError }}</p>
            </div>

            <!-- Issue a credential: every offerable catalogue entry, Administrator first -->
            <section class="mb-5">
              <h4 class="text-xs font-semibold uppercase tracking-wide text-black/50 mb-2">Issue a credential</h4>
              <div v-if="offerable.length === 0" class="text-sm text-black/50 py-2">
                No credentials are offerable.
              </div>
              <ul v-else class="space-y-2">
                <li
                  v-for="entry in offerable"
                  :key="entry.slug"
                  data-test="issue-card"
                  :data-slug="entry.slug"
                  class="flex items-center gap-3 p-3 rounded-lg border border-border"
                >
                  <span
                    class="cred-swatch flex items-center justify-center rounded-lg shrink-0"
                    :style="swatchStyle(entry)"
                  >
                    <BadgeCheck :size="18" />
                  </span>
                  <span class="min-w-0 flex-1">
                    <span class="flex items-center gap-2">
                      <span class="text-sm font-medium text-black truncate">{{ entry.displayName }}</span>
                      <span class="text-[10px] px-1.5 py-0.5 rounded bg-secondary text-black/60 shrink-0">
                        {{ entry.builtin ? 'Built-in' : 'Credential' }}
                      </span>
                    </span>
                    <span v-if="entry.description" class="block text-xs text-black/50 truncate">{{ entry.description }}</span>
                  </span>
                  <q-btn
                    unelevated
                    dense
                    no-caps
                    color="primary"
                    class="px-3 shrink-0"
                    :disable="busy || heldSlugs.has(entry.slug)"
                    :loading="issuingSlug === entry.slug"
                    :label="heldSlugs.has(entry.slug) ? 'Held' : 'Issue'"
                    :data-test="'issue-btn-' + entry.slug"
                    @click="onIssue(entry)"
                  />
                </li>
              </ul>
            </section>

            <!-- Revoke a held credential (membership stands; removal is a separate act) -->
            <section>
              <h4 class="text-xs font-semibold uppercase tracking-wide text-black/50 mb-2">Revoke a credential</h4>
              <div v-if="loadingHeld" class="text-sm text-black/50 py-2 flex items-center gap-2">
                <Loader2 class="w-4 h-4 animate-spin" /> Loading held credentials…
              </div>
              <div v-else-if="revocable.length === 0" class="text-sm text-black/50 py-2">
                This member holds no revocable credentials.
              </div>
              <ul v-else class="space-y-2">
                <li
                  v-for="held in revocable"
                  :key="held.said"
                  data-test="revoke-row"
                  :data-slug="held.slug"
                  class="flex items-center gap-3 p-3 rounded-lg border border-border"
                >
                  <span class="min-w-0 flex-1">
                    <span class="text-sm font-medium text-black truncate block">{{ held.displayName }}</span>
                    <span class="block text-xs text-black/40 font-mono truncate">{{ held.said.slice(0, 16) }}…</span>
                  </span>
                  <q-btn
                    outline
                    dense
                    no-caps
                    color="negative"
                    class="px-3 shrink-0"
                    :disable="busy"
                    :loading="revokingSaid === held.said"
                    label="Revoke"
                    :data-test="'revoke-btn-' + held.slug"
                    @click="onRevoke(held)"
                  />
                </li>
              </ul>
            </section>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { X, BadgeCheck, Loader2 } from 'lucide-vue-next';
import { Notify } from 'quasar';
import { useCredentialIssuance } from 'src/composables/useCredentialIssuance';
import { useCatalogueStore } from 'src/stores/catalogue';
import { offerableForIssue } from 'src/lib/keri/steward/catalogueIssue';
import { MEMBERSHIP_SLUG, type CatalogueEntry } from 'src/lib/descriptor';

const props = defineProps<{
  show: boolean;
  memberName: string;
  memberAid: string;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'changed'): void;
}>();

const {
  issueCatalogueCredential,
  revokeCatalogueCredential,
  listMemberCatalogueCredentials,
  error: actionError,
} = useCredentialIssuance();
const catalogueStore = useCatalogueStore();

const issuingSlug = ref<string | null>(null);
const revokingSaid = ref<string | null>(null);
const floorMessage = ref<string | null>(null);
const loadingHeld = ref(false);
const held = ref<Array<{ slug: string; said: string; displayName: string; builtin: boolean }>>([]);

const busy = computed(() => issuingSlug.value !== null || revokingSaid.value !== null);

// Offerable catalogue entries, ordered Administrator-first, retired hidden (§5.1).
const offerable = computed<CatalogueEntry[]>(() => offerableForIssue(catalogueStore.entries));
const heldSlugs = computed(() => new Set(held.value.map((h) => h.slug)));
// A member's Membership is revoked by "Remove member", not here (membership
// stands when a single credential is revoked, spec §5.3 / §6).
const revocable = computed(() => held.value.filter((h) => h.slug !== MEMBERSHIP_SLUG));

async function refresh() {
  await catalogueStore.load();
  loadingHeld.value = true;
  try {
    held.value = await listMemberCatalogueCredentials(props.memberAid);
  } catch {
    held.value = [];
  } finally {
    loadingHeld.value = false;
  }
}

watch(
  () => props.show,
  (open) => {
    if (open) {
      floorMessage.value = null;
      void refresh();
    }
  },
  { immediate: true },
);

function swatchStyle(entry: CatalogueEntry): Record<string, string> {
  const bg = entry.look?.background;
  return bg ? { background: bg, color: '#fff', width: '34px', height: '34px' } : { background: 'var(--matou-secondary, #eee)', color: 'var(--matou-primary, #333)', width: '34px', height: '34px' };
}

async function onIssue(entry: CatalogueEntry) {
  if (busy.value) return;
  floorMessage.value = null;
  issuingSlug.value = entry.slug;
  try {
    const ok = await issueCatalogueCredential({ slug: entry.slug, memberAid: props.memberAid, subject: { name: props.memberName } });
    if (ok) {
      Notify.create({ type: 'positive', message: `Issued ${entry.displayName} to ${props.memberName}.` });
      emit('changed');
      await refresh();
    }
  } finally {
    issuingSlug.value = null;
  }
}

async function onRevoke(h: { slug: string; said: string; displayName: string }) {
  if (busy.value) return;
  floorMessage.value = null;
  revokingSaid.value = h.said;
  try {
    const result = await revokeCatalogueCredential({ slug: h.slug, said: h.said, memberAid: props.memberAid });
    if (result.outcome === 'revoked') {
      Notify.create({ type: 'positive', message: `Revoked ${h.displayName}.` });
      emit('changed');
      await refresh();
    } else if (result.outcome === 'floor') {
      // The gateway's last-Administrator floor refused — nothing was signed.
      floorMessage.value = result.message;
    }
  } finally {
    revokingSaid.value = null;
  }
}
</script>

<style scoped>
.cred-swatch {
  font-size: 0;
}
</style>
