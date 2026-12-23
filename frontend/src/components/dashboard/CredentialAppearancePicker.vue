<template>
  <div class="appearance-picker" data-test="appearance-picker">
    <!-- Preview -->
    <div class="appearance-preview">
      <div class="preview-mark">
        <CredentialLookMark :look="modelValue" :icon-size="26" />
      </div>
      <span class="preview-caption">Preview</span>
    </div>

    <!-- Mark mode: community logo (the seal) / an icon / an uploaded image -->
    <div class="mark-modes" role="group" aria-label="Credential mark">
      <button
        type="button"
        data-test="mark-logo"
        class="mark-mode"
        :class="{ selected: mode === 'logo' }"
        :disabled="disabled"
        @click="setMode('logo')"
      >
        <BadgeCheck class="w-4 h-4" />
        Community logo
      </button>
      <button
        type="button"
        data-test="mark-icon"
        class="mark-mode"
        :class="{ selected: mode === 'icon' }"
        :disabled="disabled"
        @click="setMode('icon')"
      >
        <Shapes class="w-4 h-4" />
        Icon
      </button>
      <button
        type="button"
        data-test="mark-image"
        class="mark-mode"
        :class="{ selected: mode === 'image' }"
        :disabled="disabled"
        @click="setMode('image')"
      >
        <ImageIcon class="w-4 h-4" />
        Image
      </button>
    </div>

    <!-- Icon grid -->
    <div v-if="mode === 'icon'" class="icon-grid" data-test="icon-grid">
      <button
        v-for="key in ICON_CHOICES"
        :key="key"
        type="button"
        class="icon-choice"
        :class="{ selected: modelValue.icon === key }"
        :disabled="disabled"
        :aria-label="key"
        :data-icon="key"
        @click="pickIcon(key)"
      >
        <component :is="iconFor(key)" class="w-5 h-5" />
      </button>
    </div>

    <!-- Image by URL (fetched + verified by content digest, so every wallet
         can re-verify it offline — the same path the wallet already uses). -->
    <div v-else-if="mode === 'image'" class="image-field" data-test="image-field">
      <label class="field-label">Image URL</label>
      <input
        v-model="imageUrlInput"
        type="url"
        inputmode="url"
        placeholder="https://…/badge.png"
        class="text-input"
        :disabled="disabled || verifying"
        data-test="image-url-input"
        @keyup.enter="verifyImage"
        @blur="verifyImage"
      />
      <p v-if="verifying" class="field-hint">Verifying image…</p>
      <p v-else-if="imageError" class="field-error" data-test="image-error">{{ imageError }}</p>
      <p v-else-if="modelValue.image" class="field-hint">
        Verified · digest {{ modelValue.image.digest.slice(0, 12) }}…
      </p>
    </div>

    <!-- Background swatch -->
    <div class="bg-section">
      <label class="field-label">Background</label>
      <div class="swatch-row" data-test="bg-swatches">
        <button
          v-for="swatch in SWATCHES"
          :key="swatch"
          type="button"
          class="swatch"
          :class="{ selected: modelValue.background === swatch }"
          :style="{ background: swatch }"
          :disabled="disabled"
          :aria-label="'Background ' + swatch"
          :data-swatch="swatch"
          @click="pickBackground(swatch)"
        />
        <button
          type="button"
          class="swatch swatch-none"
          :class="{ selected: !modelValue.background }"
          :disabled="disabled"
          aria-label="No background"
          data-test="bg-none"
          @click="pickBackground(null)"
        >
          <Ban class="w-4 h-4" />
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * The create-a-credential dialog's appearance picker (DDR 0312 d.3, spec §8):
 * the mark (community logo / icon / uploaded image) plus a background swatch.
 * The app needs its OWN copy of this picker — the control panel's lives in idss
 * — and it renders the SAME `CredentialLook` the wallet draws (CredentialMark.vue),
 * so the picker and the card share one look model (spec §8).
 *
 * v-models a {@link CredentialLook}. The seal ("Community logo") is a look with
 * no icon and no image; an icon sets `look.icon`; an image is fetched, hashed
 * and stored as `{url, digest}` so every wallet re-verifies it by content — the
 * same content-addressed path the wallet already uses for verified image marks.
 */
import { ref, watch } from 'vue';
import { BadgeCheck, Shapes, Image as ImageIcon, Ban } from 'lucide-vue-next';
import CredentialLookMark from './CredentialLookMark.vue';
import type { CredentialLook } from 'src/lib/descriptor';
import { resolveLucideIcon, sha256Hex } from 'src/lib/credentialAppearance';

const props = withDefaults(
  defineProps<{ modelValue: CredentialLook; disabled?: boolean }>(),
  { disabled: false },
);
const emit = defineEmits<{ (e: 'update:modelValue', look: CredentialLook): void }>();

// A curated set of Lucide keys (kebab-case) — a sensible palette for a
// community credential. Any valid key resolves; this is just the grid.
const ICON_CHOICES = [
  'badge-check', 'leaf', 'anchor', 'award', 'shield', 'star',
  'heart', 'users', 'handshake', 'briefcase', 'key', 'graduation-cap',
  'waves', 'mountain', 'flame', 'feather', 'gift', 'map-pin',
  'music', 'book-open',
];

const SWATCHES = [
  '#1f2937', '#0f766e', '#2e7d32', '#b45309',
  '#991b1b', '#6d28d9', '#1d4ed8', '#be185d',
];

type Mode = 'logo' | 'icon' | 'image';
function modeOf(look: CredentialLook): Mode {
  if (look.image?.url) return 'image';
  if (look.icon) return 'icon';
  return 'logo';
}
const mode = ref<Mode>(modeOf(props.modelValue));
const imageUrlInput = ref(props.modelValue.image?.url ?? '');
const verifying = ref(false);
const imageError = ref<string | null>(null);

// `mode` is LOCAL UI state the steward drives — it is NOT re-derived from the
// look on our own emits, or switching to Icon/Image (whose mark is empty until
// a choice is made) would snap straight back to logo and trap the picker. We
// only re-sync it when the model is reset from OUTSIDE (the dialog opening a
// different entry), tracked by the self-emit guard below.
let selfEmit = false;
watch(
  () => props.modelValue,
  (look) => {
    imageUrlInput.value = look.image?.url ?? '';
    if (selfEmit) {
      selfEmit = false;
      return;
    }
    mode.value = modeOf(look);
  },
);

function emitLook(next: CredentialLook) {
  selfEmit = true;
  emit('update:modelValue', next);
}

function setMode(next: Mode) {
  mode.value = next;
  imageError.value = null;
  // Switching mode clears the OTHER mark so a look never carries both an icon
  // and an image; the current mode's mark (if already chosen) is preserved.
  const base = stripMark(props.modelValue);
  if (next === 'icon' && props.modelValue.icon) base.icon = props.modelValue.icon;
  else if (next === 'image' && props.modelValue.image) base.image = props.modelValue.image;
  emitLook(base);
}

/** A look with its mark (icon + image) removed, keeping the background. */
function stripMark(look: CredentialLook): CredentialLook {
  return look.background ? { background: look.background } : {};
}

function pickIcon(key: string) {
  emitLook({ ...stripMark(props.modelValue), icon: key });
}

function pickBackground(swatch: string | null) {
  const next: CredentialLook = { ...props.modelValue };
  if (swatch) next.background = swatch;
  else delete next.background;
  emitLook(next);
}

async function verifyImage() {
  const url = imageUrlInput.value.trim();
  imageError.value = null;
  if (!url) {
    // Cleared the field → drop the image mark.
    if (props.modelValue.image) emitLook({ ...stripMark(props.modelValue) });
    return;
  }
  if (props.modelValue.image?.url === url) return; // already verified this url
  verifying.value = true;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`the image URL answered HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    const digest = await sha256Hex(buf);
    emitLook({ ...stripMark(props.modelValue), image: { url, digest } });
  } catch (err) {
    imageError.value = `Couldn't fetch that image (${err instanceof Error ? err.message : String(err)}).`;
  } finally {
    verifying.value = false;
  }
}

// Icon grid components, resolved lazily (the whole Lucide set is one async chunk).
const iconComponents = ref<Record<string, unknown>>({});
function iconFor(key: string): unknown {
  if (!(key in iconComponents.value)) {
    iconComponents.value[key] = null;
    void resolveLucideIcon(key).then((comp) => {
      iconComponents.value = { ...iconComponents.value, [key]: comp ?? BadgeCheck };
    });
  }
  return iconComponents.value[key] ?? BadgeCheck;
}
</script>

<style scoped>
.appearance-picker {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}
.appearance-preview {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}
.preview-mark {
  width: 52px;
  height: 52px;
  border-radius: 0.75rem;
  overflow: hidden;
  border: 1px solid var(--matou-border, #e5e7eb);
}
.preview-caption {
  font-size: 0.75rem;
  color: var(--matou-muted-foreground, #6b7280);
}
.mark-modes {
  display: flex;
  gap: 0.5rem;
}
.mark-mode {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  padding: 0.5rem;
  font-size: 0.8rem;
  border: 1px solid var(--matou-border, #e5e7eb);
  border-radius: 0.5rem;
  background: var(--matou-card, #fff);
  cursor: pointer;
}
.mark-mode.selected {
  border-color: var(--matou-primary, #1d4ed8);
  background: color-mix(in srgb, var(--matou-primary, #1d4ed8) 10%, transparent);
}
.mark-mode:disabled { opacity: 0.5; cursor: not-allowed; }
.icon-grid {
  display: grid;
  grid-template-columns: repeat(10, 1fr);
  gap: 0.35rem;
}
.icon-choice {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0.4rem;
  border: 1px solid var(--matou-border, #e5e7eb);
  border-radius: 0.5rem;
  background: var(--matou-card, #fff);
  cursor: pointer;
}
.icon-choice.selected {
  border-color: var(--matou-primary, #1d4ed8);
  background: color-mix(in srgb, var(--matou-primary, #1d4ed8) 12%, transparent);
}
.field-label {
  display: block;
  font-size: 0.8rem;
  font-weight: 500;
  margin-bottom: 0.35rem;
}
.field-hint { font-size: 0.72rem; color: var(--matou-muted-foreground, #6b7280); margin-top: 0.25rem; }
.field-error { font-size: 0.72rem; color: #b91c1c; margin-top: 0.25rem; }
.text-input {
  width: 100%;
  padding: 0.55rem 0.65rem;
  border: 1px solid var(--matou-border, #e5e7eb);
  border-radius: 0.5rem;
  font-size: 0.85rem;
}
.swatch-row { display: flex; flex-wrap: wrap; gap: 0.4rem; }
.swatch {
  width: 28px;
  height: 28px;
  border-radius: 0.4rem;
  border: 2px solid transparent;
  cursor: pointer;
}
.swatch.selected { border-color: var(--matou-primary, #1d4ed8); box-shadow: 0 0 0 2px #fff inset; }
.swatch-none {
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--matou-secondary, #f1f5f9);
  color: var(--matou-secondary-foreground, #334155);
}
</style>
