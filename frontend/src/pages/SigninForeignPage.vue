<template>
  <!-- #893 (idss #2647): this app was opened for a sign-in link that belongs to
       ANOTHER community. Every branded kit claims the one `matou://` scheme, so
       the OS opens whichever community app registered it last — which, on a
       computer with more than one installed, need not be the community whose
       sign-in page it is. Rather than silently show this app's own approve card
       (and leave the member unable to finish), the app says which community the
       link is for, and that this app is not that community's app. -->
  <div class="signin-foreign-page h-full flex flex-col bg-background">
    <div class="flex-1 overflow-y-auto py-8">
      <div
        class="foreign-door max-w-md mx-auto p-6 space-y-5 text-center"
        data-face="foreign-door"
        role="alert"
      >
        <p class="text-lg font-medium" data-field="heading">
          This sign-in link is for another community
        </p>

        <!-- The community the link names is the fact that matters here. -->
        <p class="text-base" data-field="link-community">
          The link is for <b data-field="link-name">{{ linkCommunity }}</b>.
        </p>

        <!-- This app is a specific community's app; say which, so the member
             knows they opened the wrong one. -->
        <p class="text-sm text-muted-foreground" data-field="this-app">
          <template v-if="homeCommunity">
            This is <b>{{ homeCommunity }}</b
            >'s app, so it can't sign you in to {{ linkCommunity }}.
          </template>
          <template v-else>
            This app can't sign you in to {{ linkCommunity }}.
          </template>
        </p>

        <p class="text-sm text-muted-foreground" data-field="what-to-do">
          Open {{ linkCommunity }}'s app on this computer to sign in there.
        </p>

        <MBtn variant="outline" class="w-full" data-action="close" @click="onClose">Close</MBtn>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import MBtn from 'src/components/base/MBtn.vue';
import { getCommunityDescriptor } from 'src/lib/clientConfig';

const route = useRoute();
const router = useRouter();

/** The community the link claimed (`name=`), or a plain fallback when absent. */
const linkCommunity = computed(() => {
  const name = route.query.name;
  const value = (typeof name === 'string' ? name : Array.isArray(name) ? name[0] : '') ?? '';
  return value.trim() || 'another community';
});

/** This app's own community name, from the baked descriptor. Blank when the
 *  descriptor is missing — the message then drops the "This is X's app" line. */
const homeCommunity = ref('');

onMounted(async () => {
  try {
    const descriptor = await getCommunityDescriptor();
    homeCommunity.value = descriptor.community?.name ?? '';
  } catch {
    /* no descriptor — leave the home-community line out */
  }
});

function onClose(): void {
  if (window.history.length > 1) router.back();
  else void router.replace({ name: 'dashboard' });
}
</script>
