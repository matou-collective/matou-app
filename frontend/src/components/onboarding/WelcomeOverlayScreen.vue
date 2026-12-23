<template>
  <div class="welcome-overlay relative h-full flex flex-col items-center justify-center p-8 md:p-12">
    <div class="flex flex-col items-center gap-6 max-w-md w-full">
      <!-- Success state: Logo + Text Logo + Rotating Welcome -->
      <template v-if="allChecksPassed">
        <!-- M Logo -->
        <div class="logo-container">
          <img
            :src="kitLogo"
            :alt="`${KIT.brand.name} Logo`"
            class="w-[250px] h-[140px]"
          />
        </div>

        <!-- Name + tagline -->
        <div class="text-center">
          <h1 class="text-white text-4xl font-bold mb-2">{{ KIT.brand.name }}</h1>
          <p v-if="KIT.brand.tagline" class="text-white/80 text-base md:text-lg">{{ KIT.brand.tagline }}</p>
        </div>

        <!-- Rotating Indigenous Welcome -->
        <p class="text-white text-xl md:text-2xl font-light mt-4 mb-6 text-center">
          <span class="welcome-word" :class="{ 'fade-out': wordFading }">{{ currentWelcome.word }}</span>, {{ displayName }}
        </p>
      </template>

      <!-- Checking state: Simple logo + status checks -->
      <template v-else>
        <!-- Logo -->
        <div class="logo-container backdrop-blur-sm rounded-3xl">
          <img
            :src="kitLogo"
            :alt="`${KIT.brand.name} Logo`"
            class="w-[200px] h-[112px]"
          />
        </div>

        <!-- Welcome Message -->
        <div class="text-center space-y-3">
          <h1 class="text-3xl md:text-4xl font-bold text-white">
            {{ KIT.brand.welcomeText || 'Welcome to ' + KIT.brand.name }}
          </h1>
          <p v-if="displayName" class="text-xl text-white/90">
            {{ displayName }}
          </p>
          <p class="text-white/70 text-base md:text-lg mt-2">
            {{ subtitle }}
          </p>
        </div>

        <!-- Waiting for sync state (retryable backend 503 / pending space access) -->
        <div v-if="waitingForSync" class="w-full space-y-3">
          <div
            v-if="autoRetryExhausted"
            class="status-item sync-exhausted flex items-center gap-3 bg-white/10 rounded-xl px-4 py-3"
          >
            <XCircle class="w-5 h-5 text-red-300 shrink-0" />
            <span class="text-white/90 text-sm">
              We couldn't reach your data after several attempts. Check your connection, then tap Retry.
            </span>
          </div>
          <div v-else class="status-item flex items-center gap-3 bg-white/10 rounded-xl px-4 py-3">
            <Loader2 class="w-5 h-5 text-white/70 shrink-0 animate-spin" />
            <span class="text-white/90 text-sm">Waiting for your data to sync&hellip;</span>
          </div>
          <MBtn
            class="w-full retry-btn"
            size="lg"
            @click="onManualRetry"
          >
            <RefreshCw class="w-5 h-5 mr-2" />
            Retry
          </MBtn>
        </div>

        <!-- Sync Status (register path) -->
        <div v-else-if="isRegisterFlow" class="w-full space-y-3">
          <div
            v-for="check in syncChecks"
            :key="check.id"
            class="status-item flex items-center gap-3 bg-white/10 rounded-xl px-4 py-3"
          >
            <CheckCircle2
              v-if="check.status === 'passed'"
              class="w-5 h-5 text-emerald-300 shrink-0"
            />
            <Loader2
              v-else-if="check.status === 'checking'"
              class="w-5 h-5 text-white/70 shrink-0 animate-spin"
            />
            <Circle
              v-else
              class="w-5 h-5 text-white/30 shrink-0"
            />
            <span class="text-white/90 text-sm">{{ check.label }}</span>
          </div>
        </div>

        <!-- Recovery/Returning Status Summary -->
        <div v-else class="w-full space-y-3">
          <div
            v-for="check in checks"
            :key="check.id"
            class="status-item flex items-center gap-3 bg-white/10 rounded-xl px-4 py-3"
          >
            <!-- Passed -->
            <CheckCircle2
              v-if="check.status === 'passed'"
              class="w-5 h-5 text-emerald-300 shrink-0"
            />
            <!-- Checking -->
            <Loader2
              v-else-if="check.status === 'checking'"
              class="w-5 h-5 text-white/70 shrink-0 animate-spin"
            />
            <!-- Failed -->
            <XCircle
              v-else-if="check.status === 'failed'"
              class="w-5 h-5 text-red-300 shrink-0"
            />
            <!-- Pending -->
            <Circle
              v-else
              class="w-5 h-5 text-white/30 shrink-0"
            />
            <div class="flex-1 min-w-0">
              <span class="text-white/90 text-sm">{{ check.label }}</span>
              <p v-if="check.status === 'failed' && check.error" class="text-red-300 text-xs mt-0.5">
                {{ check.error }}
              </p>
            </div>
          </div>
        </div>
      </template>

      <!-- A check failed outright: let the member try again instead of leaving
           them with a disabled button and a force-close (#570) -->
      <MBtn
        v-if="canRetryFailed"
        class="w-full retry-btn retry-failed-btn"
        size="lg"
        @click="onManualRetry"
      >
        <RefreshCw class="w-5 h-5 mr-2" />
        Retry
      </MBtn>

      <!-- Continue Button -->
      <MBtn
        v-else-if="!waitingForSync"
        class="w-full continue-btn"
        size="lg"
        :disabled="!allChecksPassed"
        @click="handleContinue"
      >
        {{ allChecksPassed ? 'Enter Community' : (isRegisterFlow ? 'Syncing...' : 'Verifying...') }}
        <ArrowRight class="w-5 h-5 ml-2" />
      </MBtn>
    </div>

    <!-- Version -->
    <span class="absolute bottom-4 right-4 text-white/30 text-xs">v{{ appVersion }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { CheckCircle2, XCircle, Circle, ArrowRight, Loader2, RefreshCw } from 'lucide-vue-next';
import MBtn from '../base/MBtn.vue';
import { useOnboardingStore } from 'stores/onboarding';
import { canRetryFailedChecks } from 'src/lib/welcomeRetry';
import { useIdentityStore } from 'stores/identity';
import { useAppStore } from 'stores/app';
import { useKERIClient } from 'src/lib/keri/client';
import { getMembershipSchemaSaid } from 'src/lib/clientConfig';
import { hasMembershipCredential } from 'src/lib/membership';
import { useSpaceFallback, type SpaceFallbackAction } from 'src/composables/useSpaceFallback';
import { setBackendIdentity, getSyncStatus, getProfiles } from 'src/lib/api/client';
import { secureStorage } from 'src/lib/secureStorage';
import { version as appVersion } from '../../../package.json';
import { KIT } from 'src/generated/kit';
import kitLogo from 'src/assets/kit/logo.png';

const emit = defineEmits<{
  (e: 'continue'): void;
  (e: 'needs-approval'): void;
}>();

const onboardingStore = useOnboardingStore();
const identityStore = useIdentityStore();
const appStore = useAppStore();
const keriClient = useKERIClient();

// Display name: prefer AID name, then profile name, then truncated AID
const displayName = computed(() => {
  if (onboardingStore.profile.name) return onboardingStore.profile.name;
  const aid = identityStore.currentAID;
  if (aid?.name) return aid.name;
  const prefix = aid?.prefix ?? '';
  if (prefix.length > 20) return `${prefix.slice(0, 10)}...${prefix.slice(-6)}`;
  return prefix || 'Member';
});

// Welcome words in indigenous languages
const welcomeWords = [
  { word: 'Welcome', language: 'English' },
  { word: 'Nau mai', language: 'Māori' },
  { word: 'Oro mai', language: 'Cook Islands Maori' },
  { word: 'E komo mai', language: 'Hawaiian' },
  { word: "Yá'át'ééh", language: 'Navajo' },
  { word: 'Osiyo', language: 'Cherokee' },
  { word: 'Taŋyáŋ yahí', language: 'Lakota' },
  { word: 'Hamuykuy', language: 'Quechua' },
  { word: 'Ximopanolti', language: 'Nahuatl' },
  { word: 'Tunngasugit', language: 'Inuktitut' },
  { word: 'Tereg̃uahẽ porãite', language: 'Guaraní' },
  { word: 'Mari mari', language: 'Mapudungun' },
];

const welcomeIndex = ref(0);
const currentWelcome = computed(() => welcomeWords[welcomeIndex.value]);
const wordFading = ref(false);
let welcomeTimer: ReturnType<typeof setInterval> | null = null;

function startWelcomeRotation() {
  stopWelcomeRotation();
  welcomeIndex.value = 0;
  welcomeTimer = setInterval(() => {
    wordFading.value = true;
    setTimeout(() => {
      welcomeIndex.value = (welcomeIndex.value + 1) % welcomeWords.length;
      wordFading.value = false;
    }, 400);
  }, 3000);
}

function stopWelcomeRotation() {
  if (welcomeTimer) {
    clearInterval(welcomeTimer);
    welcomeTimer = null;
  }
}

type CheckStatus = 'pending' | 'checking' | 'passed' | 'failed';

interface StatusCheck {
  id: string;
  label: string;
  status: CheckStatus;
  error: string | null;
}

const isRecoveryFlow = computed(() => onboardingStore.onboardingPath === 'recover');
const isReturningFlow = computed(() => onboardingStore.onboardingPath === 'returning');
const isRegisterFlow = computed(() => onboardingStore.onboardingPath === 'register');
// Linked-device sign-in (#466: desktop #472, mobile #473): the receiving
// device runs the same recovery-style checks as `recover`, but its backend
// identity/set uses mode:"link" so it adopts the existing private space
// instead of forking it (spec §3.2). Everything else treats it like recovery.
const isLinkFlow = computed(() => onboardingStore.onboardingPath === 'link');

const subtitle = computed(() => {
  if (waitingForSync.value) {
    return autoRetryExhausted.value
      ? 'Your data is not reachable yet.'
      : 'Waiting for your data to sync…';
  }
  if (isRegisterFlow.value) {
    return syncReady.value
      ? 'Your community spaces are ready!'
      : 'Setting up your community spaces...';
  }
  if (!isRecoveryFlow.value && !isReturningFlow.value && !isLinkFlow.value) {
    return 'Your identity has been claimed, your community spaces are ready, and your profiles have been created.';
  }
  if (allChecksPassed.value) {
    return 'All checks passed. You are ready to continue.';
  }
  if (checks.some(c => c.status === 'failed')) {
    return 'Some checks failed. Please review the issues below.';
  }
  if (isReturningFlow.value) {
    return 'Verifying your membership status...';
  }
  return 'Verifying your membership and community access...';
});

const checks = reactive<StatusCheck[]>([
  { id: 'identity', label: 'Identity recovered', status: 'pending', error: null },
  { id: 'backend', label: 'Backend identity configured', status: 'pending', error: null },
  { id: 'community', label: 'Community space access', status: 'pending', error: null },
  { id: 'credential', label: 'Membership credential', status: 'pending', error: null },
]);

// True when a check hit a retryable condition (backend 503 "private space not
// reachable", or an adopted space still has spaceAccess:'pending') — data is
// still syncing on the backend. We show a Retry button instead of failing the
// check or letting the user through to a dashboard that can't read its data.
const waitingForSync = ref(false);

// Auto-retry for the sync-wait gate (#506). A linked device that is merely
// waiting for a slow-but-eventual cold space pull must reach the dashboard
// without a human clicking Retry, so while waitingForSync is set we re-run the
// checks on a bounded exponential backoff. The manual Retry button remains and
// resets the backoff.
//
// Link flow ONLY. The retry re-POSTs identity/set, and only link mode is safe
// to repeat unattended: it adopts or 503s and never creates. In the recovery
// flow identity/set creates the private space (at its derived id) whenever the
// probe misses, and every identity/set restarts the any-sync SDK, so an
// unattended loop there would churn on every tick. Recovery keeps the manual
// Retry button only.
const AUTO_RETRY_MAX_ATTEMPTS = 12;
const AUTO_RETRY_INITIAL_MS = 2000;
const AUTO_RETRY_MAX_MS = 15000;
let autoRetryTimer: ReturnType<typeof setTimeout> | null = null;
let autoRetryAttempt = 0;
// True once the auto-retry ceiling has been reached without success: the
// waiting row stops claiming "syncing" and says the data was not reachable,
// while the manual Retry button stays. Cleared whenever we leave the waiting
// state (a manual Retry resets the backoff and re-enters it).
const autoRetryExhausted = ref(false);

function clearAutoRetry() {
  if (autoRetryTimer) {
    clearTimeout(autoRetryTimer);
    autoRetryTimer = null;
  }
}

// Schedule the next auto-retry with exponential backoff, up to a ceiling of
// AUTO_RETRY_MAX_ATTEMPTS. Once the ceiling is reached we stop the timer, flag
// the exhausted state, and leave waitingForSync set so the manual Retry button
// is still offered.
function scheduleAutoRetry() {
  clearAutoRetry();
  if (autoRetryAttempt >= AUTO_RETRY_MAX_ATTEMPTS) {
    autoRetryExhausted.value = true;
    return;
  }
  const delay = Math.min(
    AUTO_RETRY_INITIAL_MS * 2 ** autoRetryAttempt,
    AUTO_RETRY_MAX_MS,
  );
  autoRetryAttempt++;
  autoRetryTimer = setTimeout(() => {
    autoRetryTimer = null;
    // Only retry if we are still waiting — a manual Retry or success may have
    // moved us on in the meantime.
    if (waitingForSync.value) {
      void retrySync();
    }
  }, delay);
}

// Sync state (for register path — polls sync/status after community join)
const communityReady = ref(false);
const readOnlyReady = ref(false);
const syncReady = computed(() => communityReady.value && readOnlyReady.value);
let pollTimer: ReturnType<typeof setInterval> | null = null;

const syncChecks = computed(() => [
  {
    id: 'sync-community',
    label: communityReady.value ? 'Profile synced' : 'Syncing your profile...',
    status: (communityReady.value ? 'passed' : 'checking') as CheckStatus,
    error: null,
  },
  {
    id: 'sync-readonly',
    label: readOnlyReady.value ? 'Community directory loaded' : 'Loading community directory...',
    status: (readOnlyReady.value ? 'passed' : (communityReady.value ? 'checking' : 'pending')) as CheckStatus,
    error: null,
  },
  {
    id: 'sync-ready',
    label: 'Ready!',
    status: (syncReady.value ? 'passed' : 'pending') as CheckStatus,
    error: null,
  },
]);

const allChecksPassed = computed(() => {
  if (isRegisterFlow.value) {
    return syncReady.value;
  }
  return checks.every(c => c.status === 'passed');
});

function findCheck(id: string): StatusCheck {
  return checks.find(c => c.id === id)!;
}

async function pollSyncStatus() {
  try {
    const status = await getSyncStatus();
    readOnlyReady.value = status.readOnly.hasObjectTree && status.readOnly.profileCount > 0;

    // Check if the current user's SharedProfile has synced to the community space
    if (status.community.hasObjectTree && !communityReady.value) {
      const userAID = identityStore.currentAID?.prefix;
      const sharedProfiles = await getProfiles('SharedProfile');
      const profileSummary = sharedProfiles.map((p: any) => {
        const d = p.data as Record<string, unknown>;
        return `${p.id}(aid=${d?.aid})`;
      });
      console.log(`[WelcomeOverlayScreen] SharedProfiles (${sharedProfiles.length}): ${profileSummary.join(', ')}`);
      if (userAID) {
        const myProfile = sharedProfiles.find((p: any) => (p.data as Record<string, unknown>)?.aid === userAID);
        if (myProfile) {
          console.log('[WelcomeOverlayScreen] Found current user SharedProfile:', myProfile.id);
          communityReady.value = true;
        } else {
          console.log('[WelcomeOverlayScreen] Waiting for SharedProfile with AID:', userAID);
        }
      } else {
        // Fallback: no AID available, use profileCount
        communityReady.value = status.community.profileCount > 0;
      }
    }

    if (communityReady.value && readOnlyReady.value) {
      stopSyncPolling();
    }
  } catch {
    // Ignore errors, keep polling
  }
}

function startSyncPolling() {
  stopSyncPolling();
  pollSyncStatus();
  pollTimer = setInterval(pollSyncStatus, 2500);
}

function stopSyncPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/**
 * The message a FAILED community-space check shows (#887). When the descriptor
 * named no spaces yet, name the real cause — a steward is told setting them up
 * didn't finish (door unreachable/refused, or the new spaces aren't reachable
 * yet); a non-steward is told to wait for a steward. Otherwise keep the original
 * wording (the gateway genuinely has spaces recorded, or no content layer, so a
 * missing space really is a backend-configuration matter).
 */
function communitySpaceFailureMessage(
  spacesNotCreatedYet: boolean,
  action: SpaceFallbackAction | null,
): string {
  if (!spacesNotCreatedYet) {
    return 'No community space found — your backend may need reconfiguration';
  }
  if (action?.action === 'none' && action.reason === 'not-steward') {
    return "This community's spaces haven't been set up yet. Please wait for a steward to create them, then tap Retry.";
  }
  return "This community's spaces haven't been set up yet. Setting them up didn't finish — check your connection, then tap Retry.";
}

async function runRecoveryChecks() {
  // Check 1: Identity recovered — already true (we're on this screen)
  const identityCheck = findCheck('identity');
  identityCheck.status = 'checking';
  await sleep(300);
  if (identityStore.hasIdentity && identityStore.currentAID) {
    identityCheck.status = 'passed';
  } else {
    identityCheck.status = 'failed';
    identityCheck.error = 'No identity found in session';
    return;
  }

  // Check 2: Backend identity configured
  const backendCheck = findCheck('backend');
  backendCheck.status = 'checking';
  try {
    const aid = identityStore.currentAID!.prefix;
    const mnemonic = await secureStorage.getItem('matou_mnemonic');
    if (!mnemonic) {
      backendCheck.status = 'failed';
      backendCheck.error = 'No mnemonic found — cannot configure backend';
      return;
    }
    const result = await setBackendIdentity({
      aid,
      mnemonic,
      orgAid: appStore.orgAid ?? undefined,
      communitySpaceId: appStore.orgConfig?.communitySpaceId ?? undefined,
      readOnlySpaceId: appStore.orgConfig?.readOnlySpaceId ?? undefined,
      adminSpaceId: appStore.orgConfig?.adminSpaceId ?? undefined,
      // Linked-device receiver adopts the existing private space, never forks
      // a new one (spec §3.2).
      ...(isLinkFlow.value ? { mode: 'link' } : {}),
    });
    if (result.success) {
      backendCheck.status = 'passed';
    } else if (result.retryable) {
      // Transient 503 ("private space not reachable") — data is still
      // syncing on the backend. Don't fail the check or continue on; let the
      // user retry from the top once their data is reachable.
      waitingForSync.value = true;
      return;
    } else {
      backendCheck.status = 'failed';
      backendCheck.error = result.error || 'Backend identity setup failed';
      return;
    }
  } catch (err) {
    backendCheck.status = 'failed';
    backendCheck.error = 'Failed to reach backend';
    return;
  }

  // Check 3: Community space access
  // The backend may need time after identity setup to derive keys and sync spaces,
  // so retry with backoff.
  const communityCheck = findCheck('community');
  communityCheck.status = 'checking';

  // First-steward space-creation fallback (#534, #887). On a gateway whose
  // descriptor carries a content layer but names no space IDs, the community's
  // spaces have not been created yet. Run the SAME fallback the boot path uses
  // (the shared useSpaceFallback composable) here, BEFORE the community-space
  // check: a wallet that holds a steward credential creates and records the
  // three spaces so an in-app recover → dashboard succeeds in one run instead
  // of only after an app restart. The fallback looks at the steward credential
  // itself, so the credential is now consulted before the space verdict on this
  // path (it used to be the last check).
  //
  // The fallback NEVER pre-empts the community-space check — a descriptor can
  // carry a non-empty `anysync` block with no recorded space IDs yet still have
  // a reachable community space (the coa-shared / dev config-server document
  // whose `community.aid` is blank, so no wallet is a steward of it). So we run
  // the fallback, remember whether the descriptor named no spaces, and only turn
  // that into the reworded failure message if the access check below actually
  // FAILS — otherwise every such wallet would dead-end even when its space is
  // reachable. A failed check against a no-spaces descriptor then says the
  // spaces aren't created yet (a steward is told setting-up didn't finish; a
  // non-steward is told to wait for a steward), not "reconfigure your backend".
  let spacesNotCreatedYet = false;
  let fallbackAction: SpaceFallbackAction | null = null;
  try {
    fallbackAction = await useSpaceFallback().run();
    if (fallbackAction.action === 'fallback') {
      // The descriptor had a content layer and no recorded spaces, and this
      // wallet is a steward: it created / joined (or tried to). Either way the
      // descriptor named no spaces.
      console.log('[WelcomeOverlay] Space-creation fallback:', fallbackAction.result.outcome);
      spacesNotCreatedYet = true;
    } else if (fallbackAction.reason === 'not-steward') {
      // Content layer present, no spaces recorded, and this wallet is not a
      // steward of the community — only the `create-fallback` posture reports
      // this reason, so the descriptor names no spaces.
      spacesNotCreatedYet = true;
    }
  } catch (err) {
    // Best-effort, exactly as on the boot path — a fallback failure must never
    // break the recovery checks. Fall through to the community-space check.
    console.warn('[WelcomeOverlay] Space-creation fallback deferred:', err);
  }

  try {
    let hasAccess = false;
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt > 0) await sleep(2000);
      await identityStore.fetchUserSpaces();
      if (identityStore.hasPendingSpaceAccess) {
        // Space was adopted but its read key isn't available from ACL yet.
        waitingForSync.value = true;
        return;
      }
      hasAccess = await identityStore.verifyCommunityAccess();
      if (hasAccess) break;
    }
    if (hasAccess) {
      communityCheck.status = 'passed';
    } else {
      communityCheck.status = 'failed';
      communityCheck.error = communitySpaceFailureMessage(spacesNotCreatedYet, fallbackAction);
      return;
    }
  } catch {
    communityCheck.status = 'failed';
    communityCheck.error = 'Failed to verify community access';
    return;
  }

  // Check 4: Membership credential in KERI wallet
  // The agent may need time to sync credentials after reconnection, so retry.
  const credentialCheck = findCheck('credential');
  credentialCheck.status = 'checking';
  try {
    const client = keriClient.getSignifyClient();
    if (!client) {
      credentialCheck.status = 'failed';
      credentialCheck.error = 'KERI client not connected';
      return;
    }
    // Match the schema the community actually issues under (the descriptor's
    // schemas.membership.said), not merely "any credential" — an IDSS founder
    // holds a Membership credential of the community's OWN schema (#615).
    const membershipSchema = await getMembershipSchemaSaid();
    const myAid = identityStore.currentAID?.prefix ?? '';
    let found = false;
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt > 0) await sleep(2000);
      const credentials = await client.credentials().list();
      console.log(`[WelcomeOverlay] Credential check attempt ${attempt + 1}: ${credentials.length} credentials`);
      if (hasMembershipCredential(credentials, { membershipSchema, holderAid: myAid })) {
        found = true;
        break;
      }
    }
    if (found) {
      credentialCheck.status = 'passed';
    } else {
      credentialCheck.status = 'failed';
      credentialCheck.error = 'No membership credential in wallet';
    }
  } catch (err) {
    console.error('[WelcomeOverlay] Credential check error:', err);
    credentialCheck.status = 'failed';
    credentialCheck.error = 'Failed to check credentials';
  }
}

async function runReturningChecks() {
  // Check 1: Identity — already restored
  const identityCheck = findCheck('identity');
  identityCheck.status = 'checking';
  await sleep(200);
  if (identityStore.hasIdentity && identityStore.currentAID) {
    identityCheck.status = 'passed';
  } else {
    identityCheck.status = 'failed';
    identityCheck.error = 'No identity found in session';
    return;
  }

  // Check 2: Backend identity configured
  const backendCheck = findCheck('backend');
  backendCheck.status = 'checking';
  try {
    const aid = identityStore.currentAID!.prefix;
    const mnemonic = await secureStorage.getItem('matou_mnemonic');
    if (!mnemonic) {
      backendCheck.status = 'failed';
      backendCheck.error = 'No mnemonic found';
      return;
    }
    const result = await setBackendIdentity({
      aid,
      mnemonic,
      orgAid: appStore.orgAid ?? undefined,
      communitySpaceId: appStore.orgConfig?.communitySpaceId ?? undefined,
      readOnlySpaceId: appStore.orgConfig?.readOnlySpaceId ?? undefined,
      adminSpaceId: appStore.orgConfig?.adminSpaceId ?? undefined,
    });
    if (result.success) {
      backendCheck.status = 'passed';
    } else if (result.retryable) {
      // Transient 503 ("private space not reachable") — data is still
      // syncing on the backend. Don't fail the check or route to the
      // dashboard; let the user retry once their data is reachable.
      waitingForSync.value = true;
      return;
    } else {
      backendCheck.status = 'failed';
      backendCheck.error = result.error || 'Backend identity setup failed';
      return;
    }
  } catch {
    backendCheck.status = 'failed';
    backendCheck.error = 'Failed to reach backend';
    return;
  }

  // Check 3: Membership credential — this determines if we continue or redirect
  const credentialCheck = findCheck('credential');
  credentialCheck.status = 'checking';
  try {
    const client = keriClient.getSignifyClient();
    if (!client) {
      // No KERI client — redirect to pending approval
      console.log('[WelcomeOverlay] No KERI client, redirecting to pending-approval');
      emit('needs-approval');
      return;
    }
    const credentials = await client.credentials().list();
    console.log(`[WelcomeOverlay] Returning user credential check: ${credentials.length} credentials`);
    // Match the descriptor's Membership schema, not merely "any credential" —
    // an IDSS founder holds the community's OWN Membership schema (#615).
    const membershipSchema = await getMembershipSchemaSaid();
    const myAid = identityStore.currentAID?.prefix ?? '';
    if (hasMembershipCredential(credentials, { membershipSchema, holderAid: myAid })) {
      credentialCheck.status = 'passed';
    } else {
      // No membership credential — redirect to pending approval
      console.log('[WelcomeOverlay] No membership credential found, redirecting to pending-approval');
      emit('needs-approval');
      return;
    }
  } catch (err) {
    console.error('[WelcomeOverlay] Credential check error:', err);
    // On error, redirect to pending approval to poll
    emit('needs-approval');
    return;
  }

  // Check 4: Community space access
  const communityCheck = findCheck('community');
  communityCheck.status = 'checking';
  try {
    await identityStore.fetchUserSpaces();
    if (identityStore.hasPendingSpaceAccess) {
      // Space was adopted but its read key isn't available from ACL yet.
      waitingForSync.value = true;
      return;
    }
    const hasAccess = await identityStore.verifyCommunityAccess();
    if (hasAccess) {
      communityCheck.status = 'passed';
    } else {
      communityCheck.status = 'failed';
      communityCheck.error = 'No community space access';
    }
  } catch {
    communityCheck.status = 'failed';
    communityCheck.error = 'Failed to verify community access';
  }
}

function markAllPassed() {
  for (const check of checks) {
    check.status = 'passed';
  }
}

function resetChecks() {
  waitingForSync.value = false;
  for (const check of checks) {
    check.status = 'pending';
    check.error = null;
  }
}

/**
 * Re-run the checks from the top after a retryable backend 503 or a
 * spaceAccess:'pending' space was hit. Only meaningful for the recovery and
 * returning flows — the register/claim flows don't use waitingForSync.
 */
async function retrySync() {
  resetChecks();
  if (isRecoveryFlow.value || isLinkFlow.value) {
    await runRecoveryChecks();
  } else if (isReturningFlow.value) {
    await runReturningChecks();
  }
}

// A hard-failed check on a flow that can re-run its checks gets a Retry button.
const canRetryFailed = computed(() =>
  canRetryFailedChecks(onboardingStore.onboardingPath, waitingForSync.value, checks),
);

// Manual Retry button: reset the backoff so the user's explicit click restarts
// auto-retry from a short delay, then re-run the checks.
function onManualRetry() {
  autoRetryAttempt = 0;
  void retrySync();
}

function handleContinue() {
  stopSyncPolling();
  emit('continue');
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Start welcome rotation when all checks pass
watch(allChecksPassed, (passed) => {
  if (passed) {
    startWelcomeRotation();
  }
});

// Drive the bounded auto-retry off the sync-wait gate (#506): schedule a retry
// whenever we enter the waiting state, and cancel any pending retry once we
// leave it (success, failure, or manual retry that moved on).
watch(waitingForSync, (waiting) => {
  if (waiting) {
    if (isLinkFlow.value) scheduleAutoRetry();
  } else {
    clearAutoRetry();
    autoRetryExhausted.value = false;
  }
});

onMounted(() => {
  if (isRegisterFlow.value) {
    // Register flow: poll sync status until community + readOnly spaces are ready
    startSyncPolling();
  } else if (isRecoveryFlow.value || isLinkFlow.value) {
    runRecoveryChecks();
  } else if (isReturningFlow.value) {
    // Returning flow: Splash already verified credential exists, skip checks
    markAllPassed();
    startWelcomeRotation();
  } else {
    // Claim flow: everything was verified during claim processing
    markAllPassed();
    startWelcomeRotation();
  }
});

onUnmounted(() => {
  stopWelcomeRotation();
  stopSyncPolling();
  clearAutoRetry();
});
</script>

<style lang="scss" scoped>
.welcome-overlay {
  background: var(--matou-brand-gradient);
  min-height: calc(100vh - var(--titlebar-height));
}

.logo-container {
  img {
    object-fit: contain;
    line-height: 0;
  }
}

.welcome-word {
  display: inline-block;
  transition: opacity 0.4s ease;
}

.welcome-word.fade-out {
  opacity: 0;
}

.continue-btn {
  background-color: #ffffff !important;
  color: var(--matou-primary) !important;
  height: 3.5rem !important;
  border-radius: 10px !important;

  &:hover:not(:disabled) {
    background-color: rgba(255, 255, 255, 0.9) !important;
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}
</style>
