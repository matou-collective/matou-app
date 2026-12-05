<template>
  <!-- A rotation (promote or demote) waits on the other wallets to rotate, so
       any steward may cancel it before it completes (#872). -->
  <div
    v-if="rotation"
    data-test="pending-rotation-notice"
    class="pending-rotation-notice card"
  >
    <div class="notice-content">
      <span class="notice-icon" aria-hidden="true">⏳</span>
      <div class="notice-text">
        <strong class="notice-headline">{{ headline }}</strong>
        <p class="notice-hint">{{ hint }}</p>
      </div>
      <button
        type="button"
        class="notice-cancel"
        data-test="pending-rotation-cancel"
        @click="$emit('cancel')"
      >
        Cancel
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import type { PendingRotation } from 'src/composables/useAdminActions';

const props = defineProps<{ rotation: PendingRotation | null }>();

defineEmits<{ (e: 'cancel'): void }>();

const headline = computed(() => {
  const r = props.rotation;
  if (!r) return '';
  const who = r.targetName || `${r.targetAid.slice(0, 12)}…`;
  return r.kind === 'promote'
    ? `Promotion of ${who} in progress`
    : `Demotion of ${who} in progress`;
});

const hint = computed(() =>
  props.rotation?.kind === 'promote'
    ? 'This promotion is waiting for the other wallet to accept and rotate. Any steward may cancel it before it completes — the member is simply not made a steward.'
    : 'This demotion is waiting for the other stewards to rotate. Any steward may cancel it before it completes — the member stays a steward.',
);
</script>

<style scoped>
.pending-rotation-notice {
  padding: 0.75rem 1.25rem;
  border-left: 3px solid var(--q-warning, #f2c037);
}
.notice-content {
  display: flex;
  gap: 0.75rem;
  align-items: flex-start;
}
.notice-icon {
  font-size: 1.3em;
  line-height: 1;
}
.notice-text {
  flex: 1;
}
.notice-headline {
  display: block;
  font-size: 0.9rem;
}
.notice-hint {
  margin: 0.35rem 0 0;
  font-size: 0.8rem;
  opacity: 0.85;
}
.notice-cancel {
  background: none;
  border: 1px solid var(--q-negative, #c10015);
  color: var(--q-negative, #c10015);
  border-radius: 4px;
  padding: 0.15rem 0.6rem;
  cursor: pointer;
  font-size: 0.8rem;
  align-self: center;
}
.notice-cancel:hover {
  background: rgba(193, 0, 21, 0.08);
}
</style>
