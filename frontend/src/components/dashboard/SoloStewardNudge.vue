<template>
  <div
    v-if="show"
    data-test="solo-steward-nudge"
    class="solo-steward-nudge card"
  >
    <div class="nudge-content">
      <span class="nudge-icon" aria-hidden="true">👥</span>
      <div class="nudge-text">
        <strong class="nudge-headline">You're the only steward</strong>
        <p class="nudge-hint">
          This community has a single steward — it is one lost device away from
          being un-administrable. Promote a second steward so no one person
          holds the keys alone.
        </p>
        <button
          type="button"
          class="nudge-action"
          data-test="solo-steward-nudge-invite"
          @click="$emit('invite')"
        >
          Invite someone to steward
        </button>
      </div>
      <button
        type="button"
        class="nudge-dismiss"
        data-test="solo-steward-nudge-dismiss"
        aria-label="Dismiss"
        @click="dismiss"
      >
        ✕
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';

const props = defineProps<{
  /** Number of current signing keys on the org group AID. */
  signerCount: number;
  /** Org AID — scopes the dismissal so a different community nudges again. */
  orgAid?: string;
}>();

defineEmits<{ (e: 'invite'): void }>();

function storageKey(): string | null {
  return props.orgAid ? `matou:solo-steward-nudge-dismissed:${props.orgAid}` : null;
}

function wasDismissed(): boolean {
  const key = storageKey();
  if (!key) return false;
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

const dismissed = ref(wasDismissed());

// idss ADR 0197 / ADR 0311 d.13: the nudge shows at 1-of-1 ONLY. A group with
// two or more signers is never one device away from being un-administrable.
const show = computed(() => props.signerCount === 1 && !dismissed.value);

function dismiss() {
  dismissed.value = true;
  const key = storageKey();
  if (key) {
    try {
      localStorage.setItem(key, '1');
    } catch {
      /* dismissal is best-effort; a blocked localStorage just re-nudges next load */
    }
  }
}
</script>

<style scoped>
.solo-steward-nudge {
  padding: 0.75rem 1.25rem;
  border-left: 3px solid var(--q-primary, #1976d2);
}
.nudge-content {
  display: flex;
  gap: 0.75rem;
  align-items: flex-start;
}
.nudge-icon {
  font-size: 1.3em;
  line-height: 1;
}
.nudge-text {
  flex: 1;
}
.nudge-headline {
  display: block;
  font-size: 0.9rem;
}
.nudge-hint {
  margin: 0.35rem 0 0;
  font-size: 0.8rem;
  opacity: 0.85;
}
.nudge-action {
  margin-top: 0.5rem;
  background: none;
  border: 1px solid currentColor;
  border-radius: 4px;
  padding: 0.15rem 0.6rem;
  cursor: pointer;
  font-size: 0.8rem;
  color: inherit;
}
.nudge-dismiss {
  background: none;
  border: none;
  cursor: pointer;
  font-size: 0.9rem;
  line-height: 1;
  opacity: 0.6;
  color: inherit;
}
.nudge-dismiss:hover {
  opacity: 1;
}
</style>
