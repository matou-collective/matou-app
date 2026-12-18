<template>
  <!-- #893 (idss #2647): this app was opened for a sign-in link that belongs to
       ANOTHER community. Every branded kit claims the one `matou://` scheme, so
       the OS opens whichever community app registered it last — which, on a
       computer with more than one installed, need not be the community whose
       sign-in page it is. Rather than silently show this app's own approve card
       (and leave the member unable to finish), the app says which sign-in site
       the link is for — its address, and the name it claims — and that this
       app is not that community's app. Only OS-delivered links land here. -->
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

        <!-- The address is the one fact — dominant, as on the first-contact
             face (FirstContact.vue). It is the link's door, which the sign-in
             is bound to. -->
        <div
          v-if="linkAddress"
          class="address text-xl font-mono break-all font-semibold"
          data-field="address"
        >
          {{ linkAddress }}
        </div>

        <!-- The name is a claim, never a fact: a lookalike can claim any name,
             this app's own community included. -->
        <p v-if="claimedName" class="text-sm text-muted-foreground" data-field="claim">
          It says it is <b data-field="link-name">{{ claimedName }}</b>.
        </p>

        <!-- This app is a specific community's app; say which, so the member
             knows they opened the wrong one. -->
        <p class="text-sm text-muted-foreground" data-field="this-app">
          <template v-if="homeCommunity">
            This is <b>{{ homeCommunity }}</b
            >'s app, so it can't sign you in there.
          </template>
          <template v-else>This app can't sign you in there.</template>
        </p>

        <p class="text-sm text-muted-foreground" data-field="what-to-do">
          To sign in there, open that community's app on this computer.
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
import { siteAddress } from 'src/lib/signin/view';

const route = useRoute();
const router = useRouter();

function queryValue(key: string): string {
  const raw = route.query[key];
  const value = (typeof raw === 'string' ? raw : Array.isArray(raw) ? raw[0] : '') ?? '';
  return value.trim();
}

/** The link's sign-in site address — the fact. Blank when the route has no door. */
const linkAddress = computed(() => {
  const door = queryValue('door');
  return door ? siteAddress(door) : '';
});

/** The name the link claimed for itself (`name=`) — a claim, shown as one. */
const claimedName = computed(() => queryValue('name'));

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
