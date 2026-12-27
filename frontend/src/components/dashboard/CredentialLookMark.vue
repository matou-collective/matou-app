<template>
  <div
    class="look-mark"
    :class="{ 'has-bg': !!background }"
    :style="background ? { background, color: ink } : undefined"
  >
    <img v-if="imageUrl" :src="imageUrl" alt="" class="look-image" />
    <component v-else-if="iconComponent" :is="iconComponent" :size="iconSize" />
    <!-- No icon and no image → the COMMUNITY LOGO (the `mark-logo` default), as
         the IDSS panel's CredentialTile draws it. This is what an issued
         credential then carries: issuance bakes the logo as its image. -->
    <img v-else :src="kitLogo" alt="" class="look-logo" data-test="look-community-logo" />
  </div>
</template>

<script setup lang="ts">
/**
 * Render a catalogue credential's `CredentialLook` (icon / verified image /
 * seal + background) the same way the wallet draws an issued credential's look
 * (CredentialMark.vue), so the appearance picker, the catalogue cards and the
 * wallet all share ONE look model (spec §3.2/§8). Unlike CredentialMark.vue
 * (which binds a whole WalletCredential), this binds a bare `CredentialLook` —
 * what the catalogue and the picker carry before anyone holds the credential.
 */
import { ref, computed, watch, toRef } from 'vue';
import kitLogo from 'src/assets/kit/logo.png';
import type { CredentialLook } from 'src/lib/descriptor';
import { resolveLucideIcon, pickInk, loadVerifiedImage } from 'src/lib/credentialAppearance';

const props = withDefaults(
  defineProps<{ look: CredentialLook; iconSize?: number }>(),
  { iconSize: 20 },
);

const lookRef = toRef(props, 'look');
const background = computed(() => props.look.background || null);
const ink = computed(() => (background.value ? pickInk(background.value) : null));

const iconComponent = ref<unknown | null>(null);
const imageUrl = ref<string | null>(null);

watch(
  lookRef,
  (look) => {
    iconComponent.value = null;
    imageUrl.value = null;
    if (look.icon) {
      const key = look.icon;
      void resolveLucideIcon(key).then((comp) => {
        if (props.look.icon === key) iconComponent.value = comp;
      });
    }
    if (look.image?.url && look.image.digest) {
      const img = look.image;
      void loadVerifiedImage(img).then((url) => {
        if (props.look.image?.url === img.url) imageUrl.value = url;
      });
    }
  },
  { immediate: true, deep: true },
);
</script>

<style scoped>
.look-mark {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  border-radius: inherit;
  overflow: hidden;
  background: var(--matou-secondary, #eef2f7);
  color: var(--matou-primary, #334155);
}
.look-image {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
/* The logo is a wide mark, so it is contained (never cropped) with the panel
   tile's 2px breathing room. */
.look-logo {
  width: 100%;
  height: 100%;
  padding: 2px;
  box-sizing: border-box;
  object-fit: contain;
}
</style>
