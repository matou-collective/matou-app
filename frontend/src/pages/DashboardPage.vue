<template>
  <div class="dashboard-page">
    <!-- Welcome Header -->
    <section class="welcome-header rounded-b-3xl">
      <span class="greeting">Kia ora</span>
      <button class="theme-toggle" @click="toggleDarkMode" :title="isDark ? 'Switch to light mode' : 'Switch to dark mode'">
        <Sun v-if="isDark" class="toggle-icon" />
        <Moon v-else class="toggle-icon" />
      </button>
      <div class="welcome-content">
        <div class="welcome-text">
          <h1 class="welcome-title">Welcome back</h1>
          <div class="moon-phase-display" v-if="moonPhaseState === 'loaded' && moonData">
            <div class="moon-phase-header">
              <span class="moon-date">{{ formatDate(moonData.date) }}</span>
              <span class="moon-circle">{{ moonData.moon_circle }}</span>
              <span class="moon-name">{{ moonData.name }}</span>
            </div>
            <div class="moon-phase-details">
              <div class="moon-energy">
                <span class="energy-label">Energy:</span>
                <div class="energy-bars">
                  <div
                    class="energy-bar"
                    :class="{ active: moonData.energy === 'low' || moonData.energy === 'medium' || moonData.energy === 'high' }"
                  ></div>
                  <div
                    class="energy-bar"
                    :class="{ active: moonData.energy === 'medium' || moonData.energy === 'high' }"
                  ></div>
                  <div
                    class="energy-bar"
                    :class="{ active: moonData.energy === 'high' }"
                  ></div>
                </div>
                <span class="energy-text">{{ moonData.energy }}</span>
              </div>
              <p class="moon-description">{{ moonData.description }}</p>
            </div>
          </div>
          <div class="moon-phase-loading" v-else-if="moonPhaseState === 'loading'">
            Loading moon phase...
          </div>
          <!-- 'unavailable': render nothing so a terminal fetch failure
               collapses to hidden rather than a permanent loading string (#122) -->
        </div>
        <div class="stats-row">
          <button
            v-for="(stat, index) in notificationStats.filter(s => s.visible)"
            :key="index"
            class="stat-item"
            :class="{ 'stat-coming-soon': stat.comingSoon }"
            :disabled="stat.comingSoon"
          >
            <div class="stat-value">
              <component :is="stat.icon" class="stat-icon" />
              <span>{{ stat.value }}</span>
            </div>
            <span class="stat-label">{{ stat.label }}</span>
          </button>
        </div>
      </div>
    </section>

    <!-- Content Grid -->
    <div class="content-area">
      <div class="content-grid">
        <!-- Left Column -->
        <div class="left-column">
          <!-- Community Activity -->
          <div class="card community-card">
            <div class="community-header">
              <h3 class="card-title">Community Activity</h3>
              <button class="refresh-btn" @click="refreshActivity" :disabled="refreshingActivity">
                <RotateCw class="refresh-icon" :class="{ spinning: refreshingActivity }" />
              </button>
            </div>
            <div class="community-stats">
              <div class="community-stat clickable" @click="scrollToMembers">
                <Users class="community-stat-icon" />
                <span class="community-stat-value">{{ liveMembers.length }}</span>
                <span class="community-stat-label">Members</span>
              </div>
              <div v-if="chatEnabled" class="community-stat clickable" @click="router.push({ name: 'chat' })">
                <MessageCircle class="community-stat-icon" />
                <span class="community-stat-value">{{ totalChannels }}</span>
                <span class="community-stat-label">Channels</span>
              </div>
              <div v-if="noticesEnabled && eventsFeatureEnabled" class="community-stat clickable" @click="navigateToNotices('event')">
                <CalendarDays class="community-stat-icon" />
                <span class="community-stat-value">{{ totalEvents }}</span>
                <span class="community-stat-label">Events</span>
              </div>
              <div v-if="noticesEnabled" class="community-stat clickable" @click="navigateToNotices('announcement')">
                <Megaphone class="community-stat-icon" />
                <span class="community-stat-value">{{ totalAnnouncements }}</span>
                <span class="community-stat-label">Notices</span>
              </div>
              <div v-if="noticesEnabled" class="community-stat clickable" @click="navigateToNotices('update')">
                <RefreshCw class="community-stat-icon" />
                <span class="community-stat-value">{{ totalUpdates }}</span>
                <span class="community-stat-label">Updates</span>
              </div>
            </div>
            <div class="activity-list">
              <div v-if="activityFeed.length === 0" class="activity-empty">
                No recent activity
              </div>
              <div
                v-for="item in activityFeed"
                :key="item.key"
                class="activity-item clickable"
                @click="handleFeedClick(item)"
              >
                <div class="activity-icon" :class="item.iconBg">
                  <component :is="item.icon" class="icon" :class="item.iconColor" />
                </div>
                <div class="activity-info">
                  <h4>{{ item.title }}</h4>
                  <p>{{ item.timeAgo }}</p>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Right Column -->
        <div class="right-column">
          <WitnessAdoptionBanner
            v-if="isSteward && orgHasWitnesses === false"
            :loading="isAdoptingWitnesses"
            :error-message="adoptError ?? undefined"
            @adopt="adoptWitnesses"
          />
          <StewardInboxNotice
            v-if="isSteward"
            :message="orgActInbox.lastError.value"
            :pending-count="orgActInbox.pending.value"
            :affected="skippedAffected"
          />
          <SoloStewardNudge
            v-if="isSteward && orgSignerCount !== undefined"
            :signer-count="orgSignerCount"
            :org-aid="orgGroupAid"
            @invite="showInviteModal = true"
          />
          <div
            v-if="isSteward && (pollingError || unreachableApplicants.length > 0 || expiredRegistrations.length > 0)"
            class="card registration-alert"
          >
            <p v-if="pollingError" class="registration-alert-line">
              {{ pollingError }}
              <button class="registration-alert-retry" @click="retryPolling">Retry</button>
            </p>
            <p
              v-for="reg in unreachableApplicants"
              :key="'unreachable-' + reg.applicantAid"
              class="registration-alert-line"
            >
              Can't verify applicant "{{ reg.profile.name }}" — their identity has been
              unreachable for days. They may need to reopen their app or re-register.
            </p>
            <p
              v-for="expired in expiredRegistrations"
              :key="'expired-' + expired.applicantAid"
              class="registration-alert-line"
            >
              The application from "{{ expired.applicantName || expired.applicantAid.slice(0, 12) + '…' }}"
              expired — their identity was never reachable and the request has been
              discarded. Ask them to re-apply.
              <button class="registration-alert-retry" @click="dismissExpired(expired.notificationId)">Dismiss</button>
            </p>
          </div>
          <div ref="membersCardRef" class="card members-card">
            <div class="members-header">
              <h3 class="card-title" v-if="pendingMembers.length > 0">Pending</h3>
              <h3 class="card-title" v-else>Members</h3>
              <div class="members-header-actions">
                <button
                  v-if="isSteward && isIdssBackend"
                  class="invite-btn secondary"
                  data-test="manage-credentials-btn"
                  @click="showCatalogueModal = true"
                >
                  <Layers class="w-4 h-4" />
                  Credentials
                </button>
                <button
                  class="invite-btn"
                  @click="showInviteModal = true"
                >
                  <UserPlus class="w-4 h-4" />
                  Invite Member
                </button>
              </div>
            </div>
            <template v-if="pendingMembers.length > 0">
              <div class="members-list">
                <ProfileCard
                  v-for="member in pendingMembers"
                  :key="'pending-' + ((member.profile.aid as string) || (member.profile.id as string))"
                  :profile="member.profile"
                  :communityProfile="member.communityProfile"
                  :adminAids="adminAids"
                  @click="handleMemberClick(member)"
                />
              </div>
            </template>

            <h3 v-if="pendingMembers.length > 0" class="card-title" style="padding-top: 1rem">Members</h3>
            <div class="members-list">
              <ProfileCard
                v-for="member in liveMembers"
                :key="'member-' + ((member.profile.aid as string) || (member.profile.id as string))"
                :profile="member.profile"
                :communityProfile="member.communityProfile"
                :adminAids="adminAids"
                @click="handleMemberClick(member)"
              />
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Invite Member Modal -->
    <InviteMemberModal ref="inviteModalRef" v-model="showInviteModal" :isSteward="isSteward" />

    <!-- Manage the credential catalogue (IDSS steward only, spec §8) -->
    <ManageCatalogueModal :show="showCatalogueModal" @close="showCatalogueModal = false" />

    <!-- Member Profile Dialog -->
    <ProfileModal
      :show="!!selectedMember"
      :sharedProfile="selectedMemberSharedProfile"
      :communityProfile="selectedMemberCommunityProfile"
      :registration="selectedMemberRegistration"
      :isProcessing="isProcessing"
      :error="actionError || endorseError || attendanceError"
      :isSteward="isSteward"
      :stewardBlockedReason="stewardReadiness.ready.value ? null : stewardReadiness.reason.value"
      :currentUserAid="identityStore.currentAID?.prefix || ''"
      :endorsements="selectedMemberEndorsements"
      :hasEndorsed="selectedMemberHasEndorsed"
      :isEndorsing="isEndorsing"
      :hasMarkedAttended="selectedMemberHasAttended"
      :isMarkingAttended="isMarkingAttended"
      :canChangeRole="canManageMembers && !!selectedMemberSharedProfile && (selectedMemberSharedProfile.aid as string) !== (identityStore.currentAID?.prefix || '')"
      :canRemoveMember="canManageMembers && !!selectedMemberSharedProfile && (selectedMemberSharedProfile.aid as string) !== (identityStore.currentAID?.prefix || '')"
      :isRemoving="isRemoving"
      :canManageStatus="isIdssBackend && canManageMembers && !!selectedMemberSharedProfile && (selectedMemberSharedProfile.aid as string) !== (identityStore.currentAID?.prefix || '')"
      :membershipStatus="selectedMemberStatus"
      :isUpdatingStatus="isProcessing"
      @close="handleCloseModal"
      @approve="handleApprove"
      @decline="handleDecline"
      @remove="handleRemoveMember"
      @suspend="handleSuspendMember"
      @readmit="handleReadmitMember"
      @endorse="handleEndorse"
      @mark-attended="handleMarkAttended"
      @role-updated="handleRoleUpdated"
    />

    <!-- Credential Issuance Overlay -->
    <Teleport to="body">
      <Transition name="overlay-fade">
        <div v-if="showOverlay" class="issuance-overlay">
          <div class="issuance-dialog">
            <Loader2 class="issuance-spinner" />
            <p class="issuance-title">{{ overlayTitle }}</p>
            <p class="issuance-step">{{ overlayStep }}</p>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import {
  Moon,
  Sun,
  Users,
  TrendingUp,
  UserPlus,
  UserRoundPlus,
  MessageCircle,
  CalendarDays,
  Megaphone,
  RefreshCw,
  RotateCw,
  Loader2,
  Layers,
} from 'lucide-vue-next';
import { getCommunityDescriptor } from 'src/lib/clientConfig';
import { BACKEND_KIND_IDSS } from 'src/lib/descriptor';
import { useBackendEvents } from 'src/composables/useBackendEvents';
import { useAdminAccess } from 'src/composables/useAdminAccess';
import { useIsMobile } from 'src/composables/useIsMobile';
import { buildHeaderStats } from 'src/pages/dashboardHeaderStats';
import { useOrgWitnessState } from 'src/composables/useOrgWitnessState';
import WitnessAdoptionBanner from 'src/components/dashboard/WitnessAdoptionBanner.vue';
import SoloStewardNudge from 'src/components/dashboard/SoloStewardNudge.vue';
import StewardInboxNotice, { type AffectedMember } from 'src/components/dashboard/StewardInboxNotice.vue';
import { useKERINotificationService } from 'src/composables/useKERINotificationService';
import { fetchOrgConfig } from 'src/api/config';
import { useRegistrationPolling, type PendingRegistration } from 'src/composables/useRegistrationPolling';
import { useAdminActions } from 'src/composables/useAdminActions';
import { useMultisigJoin } from 'src/composables/useMultisigJoin';
import { useOrgActInbox } from 'src/composables/useOrgActInbox';
import { useStewardReadiness } from 'src/composables/useStewardReadiness';
import { useMultisigRotationSignal } from 'src/composables/useMultisigRotationSignal';
import { useEndorsements } from 'src/composables/useEndorsements';
import { useMoonPhase } from 'src/composables/useMoonPhase';
import { useEventAttendance } from 'src/composables/useEventAttendance';
import { eventsEnabled } from 'src/composables/noticeTypes';
import { KIT } from 'src/generated/kit';
import { applyTheme, persistTheme } from 'src/boot/theme';
import { useProfilesStore } from 'stores/profiles';
import { useIdentityStore } from 'stores/identity';
import { useActivityStore } from 'stores/activity';
import { useChatStore } from 'stores/chat';
import InviteMemberModal from 'src/components/dashboard/InviteMemberModal.vue';
import ManageCatalogueModal from 'src/components/dashboard/ManageCatalogueModal.vue';
import ProfileCard from 'src/components/profiles/ProfileCard.vue';
import ProfileModal from 'src/components/profiles/ProfileModal.vue';

// Admin functionality
const { isSteward, canManageMembers, checkAdminStatus, recheckAdminStatus } = useAdminAccess();

// Community-stat tiles that link into build-time-optional modules must not
// render (or navigate) when the module is disabled — the target route
// doesn't exist in that build (coa phase 4).
const chatEnabled = KIT.features.chat;
const noticesEnabled = KIT.features.notices;
const eventsFeatureEnabled = eventsEnabled();

// On mobile (≤767px) the three placeholder "coming soon" stat tiles are hidden (#123)
const isMobile = useIsMobile();
const {
  pendingRegistrations,
  expiredRegistrations,
  startPolling,
  stopPolling,
  removeRegistration,
  dismissExpired,
  error: pollingError,
  retry: retryPolling,
} = useRegistrationPolling();

// Applicants whose key state has been unresolvable for days (see
// useRegistrationPolling's de-escrow loop) — surfaced so a steward knows
// approve/decline/message cannot be delivered for them.
const unreachableApplicants = computed(() =>
  pendingRegistrations.value.filter(r => r.unreachable)
);
const {
  isProcessing,
  processingStep,
  error: actionError,
  approveRegistration,
  declineRegistration,
  removeMember,
  suspendMember,
  readmitMember,
  clearError,
  runAdoptWitnesses,
} = useAdminActions();

const {
  hasWitnesses: orgHasWitnesses,
  signerCount: orgSignerCount,
  orgAid: orgGroupAid,
  refresh: refreshOrgWitnesses,
} = useOrgWitnessState();

// Peer stewards' issues/revokes replayed promptly; Approve gated until this
// steward's app has joined, synced and adopted the org registry.
const orgActInbox = useOrgActInbox();
const stewardReadiness = useStewardReadiness();
const notificationService = useKERINotificationService();

// Map each skipped credential SAID (keys[0] unsignable, #709) to the member it
// concerns: the credential's holder is its `sad.a.i`, resolved to a name via
// the member list. Unresolvable SAIDs fall back to the truncated SAID.
const skippedAffected = computed<AffectedMember[]>(() => {
  const saids = orgActInbox.skipped.value;
  if (saids.length === 0) return [];
  const holderBySaid = new Map<string, string>();
  for (const cred of notificationService.credentials.value as Array<{ sad?: { d?: string; a?: { i?: string } } }>) {
    const sad = cred?.sad;
    if (sad?.d && sad?.a?.i) holderBySaid.set(sad.d, sad.a.i);
  }
  const nameByAid = new Map<string, string>();
  for (const m of allMembers.value) {
    const aid = m.profile.aid as string | undefined;
    const name = m.profile.name as string | undefined;
    if (aid && name) nameByAid.set(aid, name);
  }
  return saids.map((said) => {
    const aid = holderBySaid.get(said);
    return { said, name: aid ? nameByAid.get(aid) ?? null : null };
  });
});
const isAdoptingWitnesses = ref(false);
const adoptError = ref<string | null>(null);

async function adoptWitnesses() {
  isAdoptingWitnesses.value = true;
  adoptError.value = null;
  try {
    const result = await runAdoptWitnesses();
    if (result === 'failed') {
      adoptError.value = 'Witness adoption failed. See console for details.';
      return;
    }
    await refreshOrgWitnesses();
  } catch (err) {
    adoptError.value = err instanceof Error ? err.message : String(err);
  } finally {
    isAdoptingWitnesses.value = false;
  }
}

const {
  hasJoined: hasJoinedMultisig,
  startPolling: startMultisigPolling,
  stopPolling: stopMultisigPolling,
} = useMultisigJoin();

const {
  start: startRotationSignalWatcher,
  stop: stopRotationSignalWatcher,
} = useMultisigRotationSignal();

const {
  isEndorsing,
  endorsingStep,
  error: endorseError,
  endorseApplicant,
  hasEndorsed,
  getEndorsements,
  loadIssuedEndorsements,
  clearError: clearEndorseError,
} = useEndorsements();

const {
  isMarking: isMarkingAttended,
  markingStep,
  error: attendanceError,
  markAttended,
  hasMarkedAttended,
  clearError: clearAttendanceError,
} = useEventAttendance();

const identityStore = useIdentityStore();

const profilesStore = useProfilesStore();

const activityStore = useActivityStore();
const chatStore = useChatStore();
const router = useRouter();
const route = useRoute();
const membersCardRef = ref<HTMLElement | null>(null);
const inviteModalRef = ref<InstanceType<typeof InviteMemberModal> | null>(null);

const isInviting = computed(() => inviteModalRef.value?.isSubmitting ?? false);
const invitingStep = computed(() => inviteModalRef.value?.progress ?? '');

const showOverlay = computed(() =>
  isProcessing.value || isEndorsing.value || isMarkingAttended.value || isInviting.value
);

const overlayTitle = computed(() => {
  if (isProcessing.value) return statusActionLabel.value || 'Issuing Membership Credential';
  if (isEndorsing.value) return 'Issuing Endorsement';
  if (isMarkingAttended.value) return 'Recording Attendance';
  if (isInviting.value) return 'Creating Invitation';
  return '';
});

const overlayStep = computed(() => {
  if (isProcessing.value) return processingStep.value;
  if (isEndorsing.value) return endorsingStep.value;
  if (isMarkingAttended.value) return markingStep.value;
  if (isInviting.value) return invitingStep.value;
  return '';
});

function scrollToMembers() {
  const el = membersCardRef.value;
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  el.classList.add('bounce');
  el.addEventListener('animationend', () => el.classList.remove('bounce'), { once: true });
}

// The steward inbox deep-link (`matou://inbox`, #599) lands here with
// `?focus=pending` so the steward sees their pending approvals, not the home
// screen. Only a steward has the Pending card, so a non-steward (or a wallet
// with no community) simply stays on its normal home — no scroll, no error.
async function focusPendingApprovals() {
  if (route.query.focus !== 'pending' || !isSteward.value) return;
  await nextTick();
  scrollToMembers();
}

function navigateToNotices(filter: 'event' | 'announcement' | 'update') {
  activityStore.setFilter(filter);
  router.push({ name: 'activity' });
}

const { lastEvent } = useBackendEvents();

// Track recent profile creation events from SSE
interface ProfileEvent {
  displayName: string;
  timestamp: Date;
}
const recentProfileEvents = ref<ProfileEvent[]>([]);

watch(lastEvent, (event) => {
  if (event?.type === 'profile:updated' && event.data?.displayName) {
    recentProfileEvents.value.unshift({
      displayName: event.data.displayName,
      timestamp: new Date(),
    });
    // Keep only last 10
    if (recentProfileEvents.value.length > 10) {
      recentProfileEvents.value.length = 10;
    }
  }
});

const adminAids = ref<string[]>([]);
const showInviteModal = ref(false);
const showCatalogueModal = ref(false);
const refreshingActivity = ref(false);

async function refreshActivity() {
  refreshingActivity.value = true;
  try {
    await Promise.all([
      activityStore.loadNotices(),
      chatStore.loadChannels(),
    ]);
  } finally {
    refreshingActivity.value = false;
  }
}
const isRemoving = ref(false);
// Whether this community is served by an IDSS gateway — gates the roster-state
// controls (suspend / re-admit), which have no meaning on a Coa-only backend
// (spec §11). Resolved once on mount from the descriptor.
const isIdssBackend = ref(false);
// A title for the progress overlay while a roster-state act runs (suspend /
// re-admit go through isProcessing, so without this the overlay would show the
// generic issuance title).
const statusActionLabel = ref('');
const selectedMember = ref<{ shared?: Record<string, unknown>; community?: Record<string, unknown> } | null>(null);

// Reactively track the selected member's SharedProfile from the store.
// Without this, the sharedProfile prop passed to ProfileModal is a stale
// snapshot captured at click-time and never sees attendanceRecord updates.
const selectedMemberSharedProfile = computed(() => {
  const aid = selectedMember.value?.shared?.aid as string;
  if (!aid) return selectedMember.value?.shared;
  const fresh = profilesStore.communityProfiles.find(p => {
    const data = (p.data as Record<string, unknown>) || {};
    return data.aid === aid || (p.id as string)?.includes(aid);
  });
  if (fresh) return (fresh.data as Record<string, unknown>) || fresh;
  return selectedMember.value?.shared;
});

// Reactively track the selected member's CommunityProfile from the store.
// Without this, the communityProfile prop is a stale snapshot that may not
// have loaded yet when the modal first opens (CommunityProfile syncs async).
const selectedMemberCommunityProfile = computed(() => {
  const aid = selectedMember.value?.shared?.aid as string;
  if (!aid) return selectedMember.value?.community;
  return findCommunityProfile({ data: { aid } } as Record<string, unknown>) || selectedMember.value?.community;
});

// The selected member's roster standing as the app mirrors it locally
// (CommunityProfile.membershipStatus, written by suspend/re-admit). Defaults to
// 'active' — a member with no mirrored status is live.
const selectedMemberStatus = computed(() => {
  const status = (selectedMemberCommunityProfile.value?.membershipStatus as string) || 'active';
  return status === 'suspended' ? 'suspended' : 'active';
});

// Find matching PendingRegistration for the selected member (enables approve/decline buttons)
const selectedMemberRegistration = computed(() => {
  const aid = selectedMember.value?.shared?.aid as string;
  if (!aid) return null;
  const found = pendingRegistrations.value.find(r => r.applicantAid === aid);
  if (found) return found;
  // If the SharedProfile is pending but the KERIA notification is gone,
  // construct a minimal registration so the modal still shows action buttons.
  const shared = selectedMember.value?.shared;
  if (shared && (shared.status as string) === 'pending') {
    return {
      notificationId: `fallback-${aid}`,
      applicantAid: aid,
      isPending: true,
      profile: {
        name: (shared.displayName as string) || 'Unknown',
        email: (shared.publicEmail as string) || '',
        bio: (shared.bio as string) || '',
        location: (shared.location as string) || '',
        indigenousCommunity: (shared.indigenousCommunity as string) || '',
        joinReason: (shared.joinReason as string) || '',
        interests: (shared.participationInterests as string[]) || [],
        customInterests: (shared.customInterests as string) || '',
        customAnswers: (shared.customAnswers as PendingRegistration['profile']['customAnswers']) || [],
        submittedAt: (shared.createdAt as string) || new Date().toISOString(),
      },
    } as PendingRegistration;
  }
  return null;
});

const selectedMemberEndorsements = computed(() => {
  const aid = selectedMember.value?.shared?.aid as string;
  if (!aid) return [];
  return getEndorsements(aid);
});

const selectedMemberHasEndorsed = computed(() => {
  const aid = selectedMember.value?.shared?.aid as string;
  if (!aid) return false;
  return hasEndorsed(aid);
});

// Reload issued endorsements from KERIA when a member is selected.
// The onMounted load may have run before any endorsements were issued
// (e.g. the invite flow issues credentials after the dashboard mounts).
watch(selectedMember, (member) => {
  if (member) {
    loadIssuedEndorsements();
  }
});

const selectedMemberHasAttended = computed(() => {
  const aid = selectedMember.value?.shared?.aid as string;
  if (!aid) return false;
  return hasMarkedAttended(aid);
});

// Dark mode state
const isDark = ref(false);

// Moon phase data — lifecycle state (loading / loaded / unavailable) and the
// fetch live in a composable so a terminal failure collapses to a hidden state
// instead of a permanent "Loading moon phase..." string (#122).
const { moonData, moonPhaseState, fetchMoonPhase } = useMoonPhase();

// Format date for display
function formatDate(dateString: string): string {
  const date = new Date(dateString);
  return date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  });
}

onMounted(async () => {
  isDark.value = document.documentElement.classList.contains('dark');

  // Fetch moon phase data
  await fetchMoonPhase();

  // Check if user is admin/steward
  await checkAdminStatus();

  // Query the org's witness state for the migration banner
  await refreshOrgWitnesses();

  // Resolve the backend kind once — the roster-state controls (suspend /
  // re-admit) only apply on an IDSS gateway (spec §11).
  try {
    const descriptor = await getCommunityDescriptor();
    isIdssBackend.value = descriptor.backend_kind === BACKEND_KIND_IDSS;
  } catch { /* no descriptor → treat as non-IDSS */ }

  // Poll for multisig rotation notifications (e.g., after being promoted to steward)
  startMultisigPolling(5000);

  // Watch for rotation signals from admin so we can pre-emptively query
  // admin's KEL before the /multisig/rot EXN arrives.  No-op if we never
  // receive one (admin's flow falls back to the existing escrow path).
  const myAidPrefix = identityStore.currentAID?.prefix;
  if (myAidPrefix) startRotationSignalWatcher(myAidPrefix);

  // Fetch admin AIDs for endorsement badge distinction
  try {
    const configResult = await fetchOrgConfig();
    const config = configResult.status === 'configured'
      ? configResult.config
      : configResult.status === 'server_unreachable'
        ? configResult.cached
        : null;
    if (config?.admins) {
      adminAids.value = config.admins.map((a: { aid: string }) => a.aid);
    }
  } catch { /* non-fatal */ }

  // Load endorsement credentials issued by this user from KERIA.
  // Covers endorsements issued outside useEndorsements (e.g. invite flow).
  await loadIssuedEndorsements();

  // Only poll for pending registrations if the user is a steward/admin
  if (isSteward.value) {
    startPolling();
    orgActInbox.start();
    stewardReadiness.start();
  }

  // Load activity and chat data for community stats
  activityStore.loadNotices();
  chatStore.loadChannels();

  // A steward inbox deep-link (`matou://inbox`, #599) lands with `?focus=pending`
  // — scroll the Pending card into view once admin status is known.
  await focusPendingApprovals();
});

// Warm navigation: an inbox deep-link opened while the dashboard is already
// mounted only changes the query (onMounted won't re-run), so react to it here.
watch(() => route.query.focus, () => {
  void focusPendingApprovals();
});

onUnmounted(() => {
  stopPolling();
  stopMultisigPolling();
  stopRotationSignalWatcher();
  orgActInbox.stop();
  stewardReadiness.stop();
});

watch(hasJoinedMultisig, async (joined) => {
  if (joined) {
    console.log('[Dashboard] Joined org multisig, re-checking admin status...');
    await recheckAdminStatus();
    if (isSteward.value) {
      startPolling();
      orgActInbox.start();
      stewardReadiness.start();
    }
  }
});

const toggleDarkMode = () => {
  isDark.value = !isDark.value;
  applyTheme(isDark.value);
  persistTheme(isDark.value ? 'dark' : 'light');
};

// Stats data - computed to show real pending registration count for stewards
// only; the three placeholder tiles are hidden on mobile (#123).
const notificationStats = computed(() =>
  buildHeaderStats({
    isSteward: isSteward.value,
    pendingCount: pendingRegistrations.value.length,
    isMobile: isMobile.value,
  })
);

// Live member data from profiles store (with fallback to static data)
const allMembers = computed(() => {
  const shared = profilesStore.communityProfiles;
  if (shared.length === 0) return [];
  return shared
    .map(p => ({
      profile: (p.data as Record<string, unknown>) || p,
      communityProfile: findCommunityProfile(p),
    }))
    .sort((a, b) => {
      const rawA = (a.communityProfile?.memberSince as string) || (a.profile.createdAt as string) || '';
      const rawB = (b.communityProfile?.memberSince as string) || (b.profile.createdAt as string) || '';
      const timeA = rawA ? new Date(rawA).getTime() : 0;
      const timeB = rawB ? new Date(rawB).getTime() : 0;
      if (timeA !== timeB) return timeA - timeB;
      // Stable tiebreaker: sort by AID so equal-date items never shuffle
      const aidA = (a.profile.aid as string) || '';
      const aidB = (b.profile.aid as string) || '';
      return aidA.localeCompare(aidB);
    });
});

const pendingMembers = computed(() =>
  allMembers.value.filter(m => (m.profile.status as string) === 'pending')
);

const liveMembers = computed(() =>
  allMembers.value.filter(m => {
    const status = m.profile.status as string;
    return status !== 'pending' && status !== 'removed' && status !== 'declined';
  })
);

// Calculate new members this week
const newMembersThisWeek = computed(() => {
  const now = new Date();
  const startOfWeek = new Date(now);
  startOfWeek.setDate(now.getDate() - now.getDay()); // Sunday
  startOfWeek.setHours(0, 0, 0, 0);

  return profilesStore.communityReadOnlyProfiles.filter(p => {
    const data = (p.data as Record<string, unknown>) || {};
    const memberSince = data.memberSince as string;
    if (!memberSince) return false;
    const joinDate = new Date(memberSince);
    return joinDate >= startOfWeek;
  }).length;
});

// Calculate new members this month
const newMembersThisMonth = computed(() => {
  const now = new Date();
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  return profilesStore.communityReadOnlyProfiles.filter(p => {
    const data = (p.data as Record<string, unknown>) || {};
    const memberSince = data.memberSince as string;
    if (!memberSince) return false;
    const joinDate = new Date(memberSince);
    return joinDate >= startOfMonth;
  }).length;
});

// Community stats from activity and chat stores
const totalChannels = computed(() => chatStore.channels.length);
const totalEvents = computed(() => activityStore.notices.filter(n => n.type === 'event').length);
const totalAnnouncements = computed(() => activityStore.notices.filter(n => n.type === 'announcement').length);
const totalUpdates = computed(() => activityStore.notices.filter(n => n.type === 'update').length);

// Time ago helper
function timeAgo(dateStr: string): string {
  const now = Date.now();
  const then = new Date(dateStr).getTime();
  const seconds = Math.floor((now - then) / 1000);
  if (seconds < 60) return 'Just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w ago`;
  const months = Math.floor(days / 30);
  return `${months}mo ago`;
}

// Unified activity feed
const noticeIconMap = {
  event: { icon: CalendarDays, iconBg: 'bg-primary-light', iconColor: 'text-primary' },
  announcement: { icon: Megaphone, iconBg: 'bg-accent-light', iconColor: 'text-accent' },
  update: { icon: RefreshCw, iconBg: 'bg-primary-light', iconColor: 'text-primary' },
};

interface FeedItem {
  key: string;
  icon: typeof Users;
  iconBg: string;
  iconColor: string;
  title: string;
  timeAgo: string;
  timestamp: number;
  action: { type: 'member'; member: { profile: Record<string, unknown>; communityProfile?: Record<string, unknown> } }
    | { type: 'channel'; channelId: string }
    | { type: 'notice' };
}

const activityFeed = computed(() => {
  const items: FeedItem[] = [];

  // New members (exclude declined/removed)
  for (const m of liveMembers.value) {
    const dateStr = (m.communityProfile?.memberSince as string) || (m.profile.createdAt as string);
    if (!dateStr) continue;
    const name = (m.profile.displayName as string) || (m.profile.name as string) || 'Unknown';
    items.push({
      key: `member-${m.profile.aid || name}`,
      icon: UserRoundPlus,
      iconBg: 'bg-accent-light',
      iconColor: 'text-accent',
      title: `${name} joined`,
      timeAgo: timeAgo(dateStr),
      timestamp: new Date(dateStr).getTime(),
      action: { type: 'member', member: m },
    });
  }

  // New channels
  for (const ch of chatStore.channels) {
    items.push({
      key: `channel-${ch.id}`,
      icon: MessageCircle,
      iconBg: 'bg-primary-light',
      iconColor: 'text-primary',
      title: `#${ch.name} channel created`,
      timeAgo: timeAgo(ch.createdAt),
      timestamp: new Date(ch.createdAt).getTime(),
      action: { type: 'channel', channelId: ch.id },
    });
  }

  // Notices (events, announcements, updates)
  for (const n of activityStore.notices.filter(n => n.state === 'published')) {
    const meta = noticeIconMap[n.type];
    const dateStr = n.publishedAt || n.createdAt;
    items.push({
      key: `notice-${n.id}`,
      icon: meta.icon,
      iconBg: meta.iconBg,
      iconColor: meta.iconColor,
      title: n.title,
      timeAgo: timeAgo(dateStr),
      timestamp: new Date(dateStr).getTime(),
      action: { type: 'notice' },
    });
  }

  // Sort by most recent first, limit to 20
  return items.sort((a, b) => b.timestamp - a.timestamp).slice(0, 20);
});

function handleFeedClick(item: FeedItem) {
  if (item.action.type === 'member') {
    handleMemberClick(item.action.member);
  } else if (item.action.type === 'channel') {
    chatStore.selectChannel(item.action.channelId);
    router.push({ name: 'chat' });
  } else if (item.action.type === 'notice') {
    router.push({ name: 'activity' });
  }
}

function findCommunityProfile(sharedProfile: Record<string, unknown>): Record<string, unknown> | undefined {
  const aid = ((sharedProfile.data as Record<string, unknown>)?.aid || sharedProfile.id) as string;
  if (!aid) return undefined;
  const cp = profilesStore.communityReadOnlyProfiles.find(p => {
    const data = (p.data as Record<string, unknown>) || {};
    return data.userAID === aid ||
           (p.id as string)?.includes(aid);
  });
  return cp ? ((cp.data as Record<string, unknown>) || cp) : undefined;
}

function handleMemberClick(member: { profile: Record<string, unknown>; communityProfile?: Record<string, unknown> }) {
  selectedMember.value = { shared: member.profile, community: member.communityProfile };
}

// Admin action handlers
async function handleApprove(registration: PendingRegistration) {
  clearError();
  const success = await approveRegistration(registration);
  if (success) {
    removeRegistration(registration.notificationId);
    selectedMember.value = null;
  }
}

async function handleDecline(registration: PendingRegistration, reason?: string) {
  clearError();
  const success = await declineRegistration(registration, reason);
  if (success) {
    removeRegistration(registration.notificationId);
    selectedMember.value = null;
    await profilesStore.loadCommunityProfiles();
  }
}

async function handleRemoveMember(aid: string, reason?: string) {
  const community = selectedMemberCommunityProfile.value;
  const credentialSaid = (community?.credential as string) || '';

  isRemoving.value = true;
  const success = await removeMember(aid, credentialSaid, reason);
  isRemoving.value = false;

  if (success) {
    selectedMember.value = null;
    await profilesStore.loadCommunityProfiles();
  }
}

// Refresh BOTH profile stores after a status change: the status chip and the
// Suspend/Re-admit toggle read membershipStatus off the CommunityProfile, which
// findCommunityProfile reads from communityReadOnlyProfiles — loading only
// loadCommunityProfiles (SharedProfiles) would leave the toggle stale until the
// SSE profile:updated broadcast converges.
async function refreshMemberProfiles() {
  await Promise.all([
    profilesStore.loadCommunityProfiles(),
    profilesStore.loadCommunityReadOnlyProfiles(),
  ]);
}

async function handleSuspendMember(aid: string) {
  clearError();
  statusActionLabel.value = 'Suspending Member';
  try {
    const success = await suspendMember(aid);
    if (success) await refreshMemberProfiles();
  } finally {
    statusActionLabel.value = '';
  }
}

async function handleReadmitMember(aid: string) {
  clearError();
  statusActionLabel.value = 'Re-admitting Member';
  try {
    const success = await readmitMember(aid);
    if (success) await refreshMemberProfiles();
  } finally {
    statusActionLabel.value = '';
  }
}

async function handleEndorse(message?: string) {
  clearEndorseError();
  const aid = selectedMember.value?.shared?.aid as string;
  if (!aid) return;
  const registration = selectedMemberRegistration.value;
  const oobi = registration?.applicantOOBI;
  await endorseApplicant(aid, oobi, message);
}

async function handleMarkAttended() {
  clearAttendanceError();
  const aid = selectedMember.value?.shared?.aid as string;
  if (!aid) return;
  const registration = selectedMemberRegistration.value;
  const oobi = registration?.applicantOOBI;
  await markAttended(aid, oobi);
}

function handleCloseModal() {
  clearError();
  clearEndorseError();
  clearAttendanceError();
  selectedMember.value = null;
}

function handleRoleUpdated(newRole: string) {
  if (selectedMember.value?.community) {
    (selectedMember.value.community as Record<string, unknown>).role = newRole;
  }
  // A promote/demote changed the group's signer set — re-read it so the
  // solo-steward nudge appears/disappears without a reload (#872).
  void refreshOrgWitnesses();
}
</script>

<style lang="scss" scoped>
// Dashboard Page
.dashboard-page {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  // Edge-to-edge mobile: DashboardLayout pads .main-content by the top
  // safe-area inset. Pull this page back up by the same amount so the
  // welcome header (which pads itself by the inset) paints behind the status
  // bar. The negative margin has to live here, not on .welcome-header,
  // because this element's overflow:hidden would clip it. env() is 0 on
  // web/Electron, so this is a no-op there.
  margin-top: calc(-1 * var(--matou-safe-area-top));
}

.top-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.75rem 1.5rem;
  background-color: var(--matou-card);
  border-bottom: 1px solid var(--matou-border);
}

.greeting {
  font-size: 0.875rem;
  color: white
}

.theme-toggle {
  padding: 0.5rem;
  border-radius: var(--matou-radius);
  background: transparent;
  border: none;
  cursor: pointer;
  color: var(--matou-muted-foreground);
  transition: all 0.15s ease;

  &:hover {
    background-color: var(--matou-secondary);
    color: var(--matou-foreground);
  }
}

.toggle-icon {
  width: 18px;
  height: 18px;
}

// Welcome Header
.welcome-header {
  background: var(--matou-brand-gradient);
  padding: 2rem 1.5rem;
  // Edge-to-edge mobile: .dashboard-page pulls itself up under the status bar
  // (see above); pad the header by the inset so its content clears the bar
  // while the gradient paints behind it. env() is 0 on web/Electron.
  padding-top: calc(2rem + var(--matou-safe-area-top));
}

.welcome-content {
  display: flex;
  flex-direction: column;
  gap: 1.5rem;

  @media (min-width: 768px) {
    flex-direction: row;
    align-items: flex-end;
    justify-content: space-between;
  }
}

.welcome-title {
  font-size: 2rem;
  font-weight: 600;
  color: white;
  margin: 0;
}

.member-since {
  font-size: 0.875rem;
  color: rgba(255, 255, 255, 0.8);
  margin-top: 0.25rem;
}

// Moon Phase Display
.moon-phase-display {
  margin-top: 0.75rem;
  padding: 1rem;
  background: rgba(255, 255, 255, 0.1);
  border-radius: var(--matou-radius);
  backdrop-filter: blur(10px);
  display: flex;
  align-items: center;
  gap: 1.5rem;
  flex-wrap: wrap;
}

.moon-phase-header {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  flex-wrap: wrap;
  flex-shrink: 0;

  @media (max-width: 767px) {
    // Keep date + moon + name on a single line rather than letting them
    // separate onto their own lines when the header is narrow.
    flex-wrap: nowrap;
    gap: 0.5rem;
    width: 100%;
  }
}

.moon-date {
  font-size: 0.875rem;
  color: rgba(255, 255, 255, 0.9);
  font-weight: 500;
  white-space: nowrap;
}

.moon-circle {
  font-size: 1.5rem;
  line-height: 1;
  // The API returns an emoji glyph rendered via the system emoji font, so
  // `color` has no effect — desaturate + brighten it to read as white on the
  // gradient header (light or dark theme) instead of its native yellow.
  filter: grayscale(1) brightness(1.9);
}

.moon-name {
  font-size: 1rem;
  color: rgba(255, 255, 255, 0.95);
  font-weight: 600;
  white-space: nowrap;
}

.moon-phase-details {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  flex: 1;
  min-width: 200px;

  @media (max-width: 767px) {
    min-width: 0;
    width: 100%;
  }
}

.moon-energy {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.energy-label {
  font-size: 0.8rem;
  color: rgba(255, 255, 255, 0.8);
  font-weight: 500;
}

.energy-bars {
  display: flex;
  gap: 0.25rem;
  align-items: center;
}

.energy-bar {
  width: 20px;
  height: 6px;
  border-radius: 3px;
  background-color: rgba(255, 255, 255, 0.2);
  transition: all 0.2s ease;

  &.active {
    background-color: rgba(255, 255, 255, 0.9);
  }
}

.energy-text {
  font-size: 0.75rem;
  color: rgba(255, 255, 255, 0.8);
  text-transform: capitalize;
  font-weight: 500;
}

.moon-description {
  font-size: 0.85rem;
  color: rgba(255, 255, 255, 0.85);
  margin: 0;
  line-height: 1.4;
  font-style: italic;
}

.moon-phase-loading {
  margin-top: 0.75rem;
  font-size: 0.875rem;
  color: rgba(255, 255, 255, 0.7);
}

.stats-row {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 0.75rem;

  @media (min-width: 768px) {
    grid-template-columns: repeat(4, 1fr);
  }
}

.stat-item {
  background: transparent;
  border: none;
  padding: 0.75rem;
  text-align: left;
  cursor: pointer;
  transition: all 0.15s ease;

  &:hover:not(.stat-coming-soon) {
    .stat-value,
    .stat-label {
      filter: drop-shadow(0 0 8px rgba(255, 255, 255, 0.8));
    }
  }

  &.stat-coming-soon {
    opacity: 0.5;
    cursor: default;
    position: relative;

    &:hover::after {
      content: 'Coming soon';
      position: absolute;
      bottom: 100%;
      left: 50%;
      transform: translateX(-50%);
      margin-bottom: 6px;
      padding: 4px 8px;
      background: var(--matou-popover);
      color: var(--matou-popover-foreground);
      font-size: 0.65rem;
      border-radius: 4px;
      white-space: nowrap;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
      z-index: 10;
      pointer-events: none;
    }
  }
}

.stat-value {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  color: rgba(255, 255, 255, 0.9);
  font-size: 1.25rem;
  font-weight: 600;
  transition: filter 0.15s ease;
}

.stat-icon {
  width: 16px;
  height: 16px;
}

.stat-label {
  display: block;
  font-size: 0.7rem;
  color: rgba(255, 255, 255, 0.7);
  margin-top: 0.25rem;
  line-height: 1.3;
  transition: all 0.15s ease;
}

.members-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 0.75rem;

  .card-title {
    margin: 0;
  }
}

.members-header-actions {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.invite-btn {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem 1rem;
  background-color: var(--matou-primary);
  color: white;
  border: none;
  border-radius: var(--matou-radius);
  font-size: 0.875rem;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.15s ease;

  &:hover {
    opacity: 0.9;
  }

  &.secondary {
    background-color: transparent;
    color: var(--matou-primary);
    border: 1px solid var(--matou-border, #e5e7eb);
  }
}

// Content Area
.content-area {
  flex: 1;
  overflow-y: auto;
  padding: 1.5rem;
}

.content-grid {
  display: grid;
  gap: 1.5rem;

  @media (min-width: 768px) {
    grid-template-columns: 1fr 1fr;
  }
}

.left-column,
.right-column {
  display: flex;
  flex-direction: column;
  gap: 1.5rem;
}

// Cards
.card {
  background-color: var(--matou-card);
  border: 1px solid var(--matou-border);
  border-radius: var(--matou-radius-xl);
  padding: 1rem;
  transition: box-shadow 0.2s ease;

  &:hover {
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.05);
  }
}

.card-title {
  font-size: 0.875rem;
  font-weight: 600;
  color: var(--matou-foreground);
  margin: 0 0 0.75rem 0;
}

// Community Card
.community-card {
  padding: 1rem 1.25rem;
}

.community-stats {
  display: flex;
  gap: 0.5rem;
  margin-bottom: 1rem;
  flex-wrap: wrap;
}

.community-stat {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.25rem;
  padding: 0.75rem 0.25rem;
  border-radius: var(--matou-radius);
  background-color: var(--matou-secondary);

  &.clickable {
    cursor: pointer;
    transition: background-color 0.2s ease;

    &:hover {
      background-color: color-mix(in srgb, var(--matou-secondary) 85%, var(--matou-primary) 15%);
    }
  }
}

.community-stat-icon {
  width: 18px;
  height: 18px;
  color: var(--matou-primary);
}

.community-stat-value {
  font-size: 1.125rem;
  font-weight: 600;
  color: var(--matou-foreground);
  line-height: 1;
}

.community-stat-label {
  font-size: 0.65rem;
  color: var(--matou-muted-foreground);
  text-align: center;
  line-height: 1.2;
}

.activity-list {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.activity-empty {
  font-size: 0.825rem;
  color: var(--matou-muted-foreground);
  text-align: center;
  padding: 1rem 0;
}

.activity-item {
  display: flex;
  align-items: center;
  gap: 0.75rem;

  &.clickable {
    cursor: pointer;
    border-radius: var(--matou-radius);
    padding: 0.5rem;
    margin: -0.5rem;
    transition: background-color 0.15s ease;

    &:hover {
      background-color: var(--matou-secondary);
    }
  }
}

.community-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 0.75rem;

  .card-title {
    margin: 0;
  }
}

.refresh-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0.375rem;
  border: none;
  background: transparent;
  border-radius: var(--matou-radius);
  cursor: pointer;
  color: var(--matou-muted-foreground);
  transition: all 0.15s ease;

  &:hover {
    background-color: var(--matou-secondary);
    color: var(--matou-foreground);
  }

  &:disabled {
    cursor: default;
  }
}

.refresh-icon {
  width: 16px;
  height: 16px;

  &.spinning {
    animation: spin 0.8s linear infinite;
  }
}

@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

.activity-icon {
  width: 40px;
  height: 40px;
  border-radius: var(--matou-radius);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;

  &.bg-primary-light {
    background-color: color-mix(in srgb, var(--matou-primary) 10%, transparent);
  }

  &.bg-accent-light {
    background-color: color-mix(in srgb, var(--matou-accent) 10%, transparent);
  }

  .icon {
    width: 20px;
    height: 20px;

    &.text-primary {
      color: var(--matou-primary);
    }

    &.text-accent {
      color: var(--matou-accent);
    }
  }
}

.activity-info {
  flex: 1;

  h4 {
    font-size: 0.875rem;
    font-weight: 500;
    color: var(--matou-foreground);
    margin: 0;
  }

  p {
    font-size: 0.8rem;
    color: var(--matou-muted-foreground);
    margin: 0.125rem 0 0;
  }
}

// Registration health alert (polling failures / unreachable applicants)
.registration-alert {
  padding: 0.75rem 1.25rem;
  border-left: 3px solid var(--q-warning, #f2c037);
}

.registration-alert-line {
  margin: 0.25rem 0;
  font-size: 0.85rem;
}

.registration-alert-retry {
  margin-left: 0.5rem;
  background: none;
  border: 1px solid currentColor;
  border-radius: 4px;
  padding: 0.1rem 0.5rem;
  cursor: pointer;
  font-size: 0.8rem;
  color: inherit;
}

// Members Card
.members-card {
  padding: 1rem 1.25rem;

  &.bounce {
    animation: card-bounce 0.5s ease;
  }
}

@keyframes card-bounce {
  0%, 100% { transform: translateY(0); }
  25% { transform: translateY(-6px); }
  50% { transform: translateY(2px); }
  75% { transform: translateY(-2px); }
}

.members-list {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.member-item {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  background: transparent;
  border: none;
  padding: 0;
  cursor: pointer;
  text-align: left;
  width: 100%;

  &:hover h4 {
    text-decoration: underline;
  }
}

.member-avatar {
  width: 44px;
  height: 44px;
  border-radius: var(--matou-radius);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;

  span {
    font-size: 0.95rem;
    font-weight: 700;
    color: white;
  }

  &.gradient-1 {
    background: linear-gradient(135deg, var(--matou-primary), var(--matou-accent));
  }

  &.gradient-2 {
    background: linear-gradient(135deg, var(--matou-accent), var(--matou-chart-2));
  }

  &.gradient-3 {
    background: linear-gradient(135deg, var(--matou-chart-2), var(--matou-primary));
  }

  &.gradient-4 {
    background: linear-gradient(
      135deg,
      color-mix(in srgb, var(--matou-primary) 80%, transparent),
      color-mix(in srgb, var(--matou-accent) 80%, transparent)
    );
  }
}

.member-info {
  flex: 1;

  h4 {
    font-size: 0.875rem;
    font-weight: 500;
    color: var(--matou-foreground);
    margin: 0;
    transition: text-decoration 0.15s ease;
  }

  p {
    font-size: 0.8rem;
    color: var(--matou-muted-foreground);
    margin: 0.125rem 0 0;
  }
}

// Credential Issuance Overlay
.issuance-overlay {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.6);
  backdrop-filter: blur(4px);
}

.issuance-dialog {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.75rem;
  padding: 2rem 3rem;
  background: var(--matou-card);
  border: 1px solid var(--matou-border);
  border-radius: var(--matou-radius-lg, 12px);
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.3);
}

.issuance-spinner {
  width: 32px;
  height: 32px;
  color: var(--matou-primary);
  animation: spin 1s linear infinite;
}

.issuance-title {
  font-size: 1rem;
  font-weight: 600;
  color: var(--matou-foreground);
  margin: 0;
}

.issuance-step {
  font-size: 0.8rem;
  color: var(--matou-muted-foreground);
  margin: 0;
  min-height: 1.2em;
}

@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

.overlay-fade-enter-active,
.overlay-fade-leave-active {
  transition: opacity 0.2s ease;
}

.overlay-fade-enter-from,
.overlay-fade-leave-to {
  opacity: 0;
}
</style>
