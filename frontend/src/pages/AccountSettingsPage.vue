<template>
  <div class="account-settings">
    <!-- Header bar with gradient -->
    <div class="settings-header">
      <button class="back-btn" @click="goBack">
        <ArrowLeft :size="20" />
      </button>
      <div>
        <h1 class="header-title">Account Settings</h1>
        <p class="header-subtitle">Manage your profile and preferences</p>
      </div>
    </div>

    <div v-if="loading" class="loading">Loading profiles...</div>

    <!-- Content area -->
    <div v-else class="settings-content">
      <!-- Save feedback -->
      <p v-if="saveError" class="save-error">{{ saveError }}</p>
      <p v-if="saveSuccess" class="save-success">Saved</p>

      <!-- Section 1: Profile Information (SharedProfile) -->
      <h2 class="section-title">Shared Profile Information</h2>
      <section class="settings-card">
        <div class="card-header">
          <h3 class="card-title"><User :size="18" /> Profile Information</h3>
        </div>

        <!-- Avatar row: avatar + (name, member since, AID) -->
        <div class="avatar-row">
          <div class="avatar-container">
            <img
              v-if="avatarUrl"
              :src="avatarUrl"
              class="avatar-img"
              alt="Avatar"
            />
            <div v-else class="avatar-placeholder">
              {{ userInitials }}
            </div>
            <input
              ref="avatarFileInput"
              type="file"
              accept="image/*"
              class="hidden"
              @change="handleAvatarUpload"
            />
            <button
              class="avatar-camera"
              type="button"
              @click="triggerAvatarFileInput"
              :disabled="uploadingAvatar"
              :title="uploadingAvatar ? 'Uploading...' : 'Change avatar'"
            >
              <Loader2 v-if="uploadingAvatar" :size="14" class="animate-spin" />
              <Camera v-else :size="14" />
            </button>
          </div>
          <div class="avatar-info-column">
            <div class="avatar-info">
              <span class="avatar-name">{{ sharedForm.displayName || 'Member' }}</span>
              <span class="avatar-since">Member since {{ formatDate(memberSinceDate) }}</span>
            </div>
            <!-- AID field (read-only) — aligned with name, compact -->
            <div class="field-group aid-field-group mt-2">
              <label class="field-label">AID (Autonomic Identifier)</label>
              <div class="field-box aid-box">
                <span class="aid-text">{{ aidPrefix || '—' }}</span>
                <button class="copy-btn" @click="copyAid" :title="copied ? 'Copied!' : 'Copy AID'">
                  <Check v-if="copied" :size="14" />
                  <Copy v-else :size="14" />
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- Display Name -->
        <div class="field-group">
          <label class="field-label">Display Name</label>
          <input
            type="text"
            class="field-input"
            v-model="sharedForm.displayName"
            placeholder="Your display name"
          />
        </div>

        <!-- Email -->
        <div class="field-group">
          <label class="field-label">Email</label>
          <input
            type="email"
            class="field-input"
            v-model="sharedForm.publicEmail"
            placeholder="Your public email"
          />
          <span class="field-helper">Visible to community members</span>
        </div>
      </section>

      <!-- Section 2: About -->
      <section class="settings-card">
        <div class="card-header">
          <h3 class="card-title"><FileText :size="18" /> About</h3>
        </div>

        <div class="field-group">
          <label class="field-label">Bio</label>
          <textarea
            class="field-input"
            v-model="sharedForm.bio"
            placeholder="Tell us about yourself"
            rows="3"
          ></textarea>
        </div>

        <div class="field-group">
          <label class="field-label">Location</label>
          <input
            type="text"
            class="field-input"
            v-model="sharedForm.location"
            placeholder="Village, City, Country"
          />
        </div>

        <div class="field-group">
          <label class="field-label">Indigenous Community</label>
          <input
            type="text"
            class="field-input"
            v-model="sharedForm.indigenousCommunity"
            placeholder="Your community, people"
          />
        </div>

        <div class="field-group">
          <label class="field-label">Reason for Joining</label>
          <textarea
            class="field-input"
            v-model="sharedForm.joinReason"
            placeholder="Why you joined"
            rows="2"
          ></textarea>
        </div>
      </section>

      <!-- Section 3: Interests & Skills -->
      <section class="settings-card">
        <div class="card-header">
          <h3 class="card-title"><Sparkles :size="18" /> Interests &amp; Skills</h3>
        </div>

        <div class="field-group">
          <label class="field-label">Participation Interests</label>
          <div class="interests-chips">
            <button
              v-for="opt in participationInterestOptions"
              :key="opt.value"
              type="button"
              class="interest-chip"
              :class="{ 'interest-chip--selected': selectedParticipationValues.has(opt.value) }"
              @click="toggleParticipationInterest(opt.value)"
            >
              {{ opt.label }}
            </button>
          </div>
        </div>

        <div class="field-group">
          <label class="field-label">Additional Interests</label>
          <textarea
            class="field-input"
            v-model="sharedForm.customInterests"
            placeholder="Other interests"
            rows="3"
          ></textarea>
        </div>

        <div class="field-group">
          <label class="field-label">Skills</label>
          <input
            type="text"
            class="field-input"
            v-model="sharedForm.skills"
            placeholder="e.g. Design, Development, Writing"
          />
          <span class="field-helper">Separate with commas</span>
        </div>

        <div class="field-group">
          <label class="field-label">Languages</label>
          <input
            type="text"
            class="field-input"
            v-model="sharedForm.languages"
            placeholder="e.g. English, Te Reo Māori"
          />
          <span class="field-helper">Separate with commas</span>
        </div>
      </section>

      <!-- Section 4: Social & Contact -->
      <section class="settings-card">
        <div class="card-header">
          <h3 class="card-title"><Link2 :size="18" /> Social &amp; Contact</h3>
        </div>

        <div class="field-group">
          <label class="field-label">Public Links</label>
          <input
            type="text"
            class="field-input"
            v-model="sharedForm.publicLinks"
            placeholder="e.g. https://example.com, https://blog.example.com"
          />
          <span class="field-helper">Separate with commas</span>
        </div>

        <div class="field-group">
          <label class="field-label">Social Links</label>
          
          <!-- Existing social links as chips -->
          <div v-if="existingSocialLinks.length > 0" class="social-links-list">
            <div
              v-for="link in existingSocialLinks"
              :key="link.type"
              class="social-link-chip"
            >
              <span class="social-link-label">{{ link.label }}</span>
              <a :href="link.url" target="_blank" rel="noopener noreferrer" class="social-link-url">
                {{ link.url }}
              </a>
              <button
                type="button"
                class="social-link-remove"
                @click="removeSocialLink(link.type)"
                :title="`Remove ${link.label}`"
              >
                <X :size="14" />
              </button>
            </div>
          </div>

          <!-- Add new social link -->
          <div class="social-link-add">
            <select
              v-model="newSocialLinkType"
              class="social-link-select"
              :disabled="availableSocialLinkTypes.length === 0"
              @change="socialLinkError = ''"
            >
              <option value="">Select platform...</option>
              <option
                v-for="option in availableSocialLinkTypes"
                :key="option.value"
                :value="option.value"
              >
                {{ option.label }}
              </option>
            </select>
            <input
              type="url"
              v-model="newSocialLinkUrl"
              class="social-link-input"
              :class="{ 'field-input-error': socialLinkError }"
              placeholder="Enter URL"
              :disabled="!newSocialLinkType"
              @keyup.enter="addSocialLink"
              @input="socialLinkError = ''"
            />
            <button
              type="button"
              class="social-link-add-btn"
              @click="addSocialLink"
              :disabled="!newSocialLinkType || !newSocialLinkUrl || !newSocialLinkUrl.trim()"
            >
              Add
            </button>
          </div>
          <span v-if="socialLinkError" class="field-error">{{ socialLinkError }}</span>
          <span v-else-if="availableSocialLinkTypes.length === 0" class="field-helper">
            All available social links have been added
          </span>
        </div>
      </section>

      <!-- Section 4b: Additional Information (schema-driven custom fields) -->
      <section v-if="customFieldNames.length > 0" class="settings-card" data-test="custom-fields-section">
        <div class="card-header">
          <h3 class="card-title"><FileText :size="18" /> Additional Information</h3>
        </div>
        <TypedForm
          ref="typedFormRef"
          embedded
          type-name="SharedProfile"
          :fields="customFieldNames"
          v-model="customFieldData"
        />
      </section>

      <!-- Section 5: Membership (CommunityProfile - read-only) -->
      <!-- <section class="settings-card" v-if="communityProfileData">
        <div class="card-header">
          <h3 class="card-title"><Shield :size="18" /> Membership</h3>
        </div>

        <div class="field-group">
          <label class="field-label">Role</label>
          <div class="field-box">
            <span class="role-badge">{{ communityProfileData.role || '—' }}</span>
          </div>
        </div>

        <div class="field-group">
          <label class="field-label">Member Since</label>
          <div class="field-box">{{ formatDate(communityProfileData.memberSince as string) }}</div>
        </div>

        <div class="field-group" v-if="asArray(communityProfileData.credentials).length">
          <label class="field-label">Credentials</label>
          <div class="field-box chips-box">
            <span
              v-for="cred in asArray(communityProfileData.credentials)"
              :key="cred"
              class="chip"
            >{{ cred }}</span>
          </div>
        </div>

        <div class="field-group" v-if="asArray(communityProfileData.permissions).length">
          <label class="field-label">Permissions</label>
          <div class="field-box chips-box">
            <span
              v-for="perm in asArray(communityProfileData.permissions)"
              :key="perm"
              class="chip"
            >{{ perm }}</span>
          </div>
        </div>
      </section> -->

      <!-- Section 6: Preferences (PrivateProfile) -->
      <!-- <section class="settings-card">
        <div class="card-header">
          <h3 class="card-title"><Settings :size="18" /> Preferences</h3>
        </div>

        <div class="field-group">
          <label class="field-label">Privacy Settings</label>
          <textarea
            class="field-input"
            v-model="privateForm.privacySettings"
            rows="3"
            placeholder="{}"
          ></textarea>
        </div>

        <div class="field-group">
          <label class="field-label">App Preferences</label>
          <textarea
            class="field-input"
            v-model="privateForm.appPreferences"
            rows="3"
            placeholder="{}"
          ></textarea>
        </div>
      </section> -->

      <!-- Section 6b: Notifications — push preferences (Android). The global
           toggle drives register/deregister; per-channel mute suppresses the
           visible notification (docs/architecture/08-push-notifications.md §7). -->
      <section class="settings-card" data-test="push-settings">
        <div class="card-header">
          <h3 class="card-title"><Bell :size="18" /> Notifications</h3>
        </div>

        <div class="field-group push-toggle-row">
          <div>
            <label class="field-label">Push notifications</label>
            <span class="field-helper">
              Get notified about new chat messages when the app is closed.
            </span>
          </div>
          <label class="switch">
            <input
              type="checkbox"
              data-test="push-enabled-toggle"
              :checked="pushEnabled"
              @change="onPushEnabledChange"
            />
            <span class="switch-slider"></span>
          </label>
        </div>

        <div v-if="pushEnabled && pushChannels.length > 0" class="field-group">
          <label class="field-label">Muted channels</label>
          <span class="field-helper">Turn off notifications for specific channels.</span>
          <div class="push-channel-list">
            <div
              v-for="channel in pushChannels"
              :key="channel.id"
              class="push-channel-row"
              :data-test="`push-channel-${channel.id}`"
            >
              <span class="push-channel-name">#{{ channel.name }}</span>
              <label class="switch">
                <input
                  type="checkbox"
                  :data-test="`push-mute-${channel.id}`"
                  :checked="!isChannelMuted(channel.id)"
                  @change="toggleChannelMute(channel.id)"
                />
                <span class="switch-slider"></span>
              </label>
            </div>
          </div>
        </div>
      </section>

      <!-- Community Settings (mobile only) — the sidebar gear is hidden on
           mobile, so surface the same entry here for holders of
           open_community_settings, mirroring "Report an issue"'s placement
           rule (#318). -->
      <section
        v-if="isMobile && rolePolicyStore.can('open_community_settings')"
        class="settings-card"
      >
        <div class="card-header">
          <h3 class="card-title"><Settings :size="18" /> Community</h3>
        </div>
        <button
          type="button"
          class="report-issue-btn"
          @click="router.push({ name: 'community-settings' })"
        >
          <Settings :size="16" />
          <span>Community Settings</span>
        </button>
      </section>

      <!-- Section: Devices — linked-device sign-in (#466 S7 / #474). Shown on
           every platform: the desktop (Electron) shows a QR and approves, the
           phone (Capacitor) scans and approves. -->
      <section class="settings-card" data-test="devices-section">
        <div class="card-header">
          <h3 class="card-title"><MonitorSmartphone :size="18" /> Devices</h3>
        </div>
        <p class="device-copy">
          Use your {{ KIT.brand.name }} identity on more than one device. The device that
          already has your identity shows a code (on your computer) or scans one
          (on your phone); once you approve, both devices share the same
          identity, spaces and profile.
        </p>
        <button type="button" class="device-action-btn" @click="showLinkDialog = true" data-test="link-device-btn">
          <Smartphone :size="16" />
          <span>Link another device</span>
        </button>

        <!-- Accepted limitation (spec §"Accepted limitation"): unlinking is a
             local sign-out, never a revocation. -->
        <p class="device-note">
          Signing out only removes your identity from this device — it does not
          revoke it. Any device that still has your recovery phrase keeps the
          identity, so sign out only on devices you no longer use.
        </p>
        <button type="button" class="device-signout-btn" @click="showSignOutDialog = true" data-test="signout-btn">
          <LogOut :size="16" />
          <span>Sign out of this device</span>
        </button>
      </section>

      <!-- Section: Sign-in sites — the known-doors management screen (#535,
           WS-A3). Every platform: the wallet can sign in to a website on any of
           them. -->
      <section class="settings-card" data-test="signin-sites-section">
        <div class="card-header">
          <h3 class="card-title"><KeyRound :size="18" /> Sign-in sites</h3>
        </div>
        <p class="device-copy">
          The sign-in sites you trust to prove your membership. Your community's
          own site is trusted from the start; you meet any other the first time
          you sign in there.
        </p>
        <button
          type="button"
          class="device-action-btn"
          data-test="signin-sites-btn"
          @click="router.push({ name: 'signin-sites' })"
        >
          <KeyRound :size="16" />
          <span>Sign-in sites you trust</span>
        </button>
      </section>

      <!-- Section: Sign out of the control panel everywhere — the steward's
           take-back (#665, idss #1935, ADR 0282 d.4). Beside "Sign-in sites you
           trust"; stewards only (a member has no control panel to sign out of). -->
      <SignOutEverywhereSection v-if="isSteward" />

      <!-- Section 7: Support (mobile only) — the sidebar's "Report an issue"
           and "Suggest an improvement" buttons are hidden on mobile, so
           surface the same two doors here. -->
      <section v-if="isMobile" class="settings-card">
        <div class="card-header">
          <h3 class="card-title"><Bug :size="18" /> Support</h3>
        </div>
        <div class="report-issue-actions">
          <button type="button" class="report-issue-btn" @click="openReport('bug')">
            <Bug :size="16" />
            <span>Report an issue</span>
          </button>
          <button type="button" class="report-issue-btn" @click="openReport('improvement')">
            <Lightbulb :size="16" />
            <span>Suggest an improvement</span>
          </button>
        </div>
      </section>

      <!-- Which build am I on? The one place a member can read the version
           back to support without catching the splash screen. -->
      <p class="app-version" data-test="app-version">{{ appVersionLine }}</p>

      <!-- Unsaved changes bar -->
      <Transition name="bar">
        <div v-if="hasUnsavedChanges" class="unsaved-bar">
          <span class="unsaved-bar-text">You have unsaved changes</span>
          <div class="unsaved-bar-actions">
            <button type="button" class="btn-discard" @click="discardChanges" :disabled="saving">
              Discard
            </button>
            <button type="button" class="btn-save" @click="saveChanges" :disabled="saving">
              {{ saving ? 'Saving...' : 'Save changes' }}
            </button>
          </div>
        </div>
      </Transition>
    </div>

    <ReportIssueDialog
      v-model="showReportDialog"
      :type="reportType"
      :reporter-name="sharedForm.displayName || 'Member'"
    />

    <!-- Link another device: the same onboarding screen, shown as a maximized
         dialog. Desktop (and the browser/e2e) shows the QR and approves; a
         phone (Capacitor) scans and approves. Mounted only while open, so the
         pairing session is created on open and torn down on close. -->
    <q-dialog v-model="showLinkDialog" maximized>
      <div v-if="showLinkDialog" class="link-device-host">
        <component :is="linkScreenComponent" @back="showLinkDialog = false" @continue="showLinkDialog = false" />
      </div>
    </q-dialog>

    <!-- Sign out of this device. Signing out (identityStore.disconnect) is the
         only way to change the identity on a device (spec §3.3). -->
    <q-dialog v-model="showSignOutDialog">
      <q-card class="signout-dialog">
        <q-card-section class="row items-center q-pb-none">
          <LogOut :size="24" />
          <div class="text-h6 q-ml-sm">Sign out of this device?</div>
        </q-card-section>
        <q-card-section class="signout-body">
          <p>
            To use a different identity on this device, sign out first. Your
            identity stays on your other devices.
          </p>
          <p>
            Signing out removes your identity and cached data from this device
            only. You can sign back in with your recovery phrase, or by linking
            from another device that still has it.
          </p>
          <!-- There is no "show my recovery phrase" screen, and signing out
               wipes this device's copy. If this is the user's only device and
               they never wrote the phrase down, the identity is gone. -->
          <p class="signout-warn">
            Make sure you have your recovery phrase written down first. If this
            is your only device and you do not have the phrase, you will not be
            able to get this identity back.
          </p>
          <p v-if="signOutError" class="signout-error" data-test="signout-error">
            {{ signOutError }}
          </p>
        </q-card-section>
        <q-card-actions align="right">
          <q-btn flat no-caps label="Cancel" :disable="signingOut" v-close-popup />
          <q-btn
            unelevated
            no-caps
            color="negative"
            label="Sign out"
            :loading="signingOut"
            data-test="signout-confirm"
            @click="confirmSignOut"
          />
        </q-card-actions>
      </q-card>
    </q-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, onMounted, nextTick } from 'vue';
import {
  ArrowLeft,
  User,
  FileText,
  Sparkles,
  Link2,
  Shield,
  Settings,
  Copy,
  Check,
  Camera,
  X,
  Loader2,
  Bug,
  Lightbulb,
  Bell,
  MonitorSmartphone,
  Smartphone,
  KeyRound,
  LogOut,
} from 'lucide-vue-next';
import { useRouter } from 'vue-router';
import { useProfilesStore } from 'stores/profiles';
import { useTypesStore, emptyFieldValue } from 'stores/types';
import { useIdentityStore } from 'stores/identity';
import { useNotificationsStore } from 'stores/notifications';
import { useChatStore } from 'stores/chat';
import { useRolePolicyStore } from 'src/stores/rolePolicy';
import { useParticipationInterests } from 'src/composables/useParticipationInterests';
import { getFileUrl, uploadFile, clearBackendIdentity } from 'src/lib/api/client';
import { useIsMobile } from 'src/composables/useIsMobile';
import { applyPushEnabled } from 'src/composables/usePush';
import ReportIssueDialog from 'src/components/common/ReportIssueDialog.vue';
import type { IssueType } from 'src/lib/issueReport';
import SignOutEverywhereSection from 'src/components/settings/SignOutEverywhereSection.vue';
import TypedForm from 'src/components/profiles/TypedForm.vue';
import LinkDeviceQrScreen from 'src/components/onboarding/LinkDeviceQrScreen.vue';
import LinkDeviceScanScreen from 'src/components/onboarding/LinkDeviceScanScreen.vue';
import { isCapacitor } from 'src/lib/platform';
import { describeAppVersion } from 'src/lib/appVersion';
// Kit builds must not hard-code this community's brand name (#452) — the
// Devices copy names the app, so it reads it from the kit.
import { KIT } from 'src/generated/kit';

const router = useRouter();

// The version line at the bottom of the page. Resolved once; on a phone this
// asks the native shell for the build number, elsewhere it is the package version.
const appVersionLine = ref('');
void describeAppVersion().then((line) => {
  appVersionLine.value = line;
});
const profilesStore = useProfilesStore();
const typesStore = useTypesStore();
const identityStore = useIdentityStore();
const notificationsStore = useNotificationsStore();
const chatStore = useChatStore();
const rolePolicyStore = useRolePolicyStore();

const isMobile = useIsMobile();

// Participation-interest options come from the org's SharedProfile schema enum
// (issue #301), falling back to the kit vocabulary when unconstrained.
const { options: participationInterestOptions } = useParticipationInterests();

// --- Push notification preferences (§7) ---
const pushEnabled = computed(() => notificationsStore.pushEnabled);
const pushChannels = computed(() =>
  chatStore.sortedChannels.filter(c => !c.isArchived),
);
function isChannelMuted(channelId: string): boolean {
  return notificationsStore.isChannelMuted(channelId);
}
function toggleChannelMute(channelId: string) {
  notificationsStore.toggleChannelMute(channelId);
}
function onPushEnabledChange(event: Event) {
  const enabled = (event.target as HTMLInputElement).checked;
  notificationsStore.setPushEnabled(enabled);
  void applyPushEnabled(enabled);
}
const showReportDialog = ref(false);
const reportType = ref<IssueType>('bug');

function openReport(type: IssueType) {
  reportType.value = type;
  showReportDialog.value = true;
}

// --- Devices: link another device + sign out (#474) ---
const showLinkDialog = ref(false);
const showSignOutDialog = ref(false);
const signingOut = ref(false);
const signOutError = ref('');

// A phone (Capacitor) scans the code shown on the holding device; everywhere
// else (desktop Electron, and the browser/e2e) the holding device shows the QR
// and approves. Matches spec §1: the QR is always on the desktop.
const linkScreenComponent = computed(() =>
  isCapacitor() ? LinkDeviceScanScreen : LinkDeviceQrScreen,
);

async function confirmSignOut() {
  signingOut.value = true;
  signOutError.value = '';
  const aid = identityStore.aidPrefix;
  try {
    // Backend half first, while the session and X-User-AID are still valid.
    // identityStore.disconnect() only clears *frontend* state; the backend
    // keeps the identity (recovery phrase included) in identity.json and will
    // go on refusing every different identity — pairing with 409
    // identity-present / outcome `conflict`, identity/set with 403 — so a
    // frontend-only sign-out makes this dialog's own promise ("to use a
    // different identity on this device, sign out first") impossible to keep.
    if (aid) {
      const cleared = await clearBackendIdentity(aid);
      if (!cleared.success) {
        // Stop rather than leave the device half signed out: nothing has been
        // wiped yet, so the user can simply try again.
        signOutError.value = `Could not sign out: ${cleared.error ?? 'the backend did not respond'}. Your identity is unchanged — please try again.`;
        return;
      }
    }
    await identityStore.disconnect();
    showSignOutDialog.value = false;
    // Return to a clean onboarding state. A full reload drops all in-memory
    // store state; boot finds no saved passcode and lands on the splash.
    window.location.hash = '#/';
    window.location.reload();
  } finally {
    signingOut.value = false;
  }
}

const loading = ref(true);
const saveError = ref('');
const saveSuccess = ref(false);
const copied = ref(false);
const saving = ref(false);
const avatarFileInput = ref<HTMLInputElement | null>(null);
const uploadingAvatar = ref(false);

// Social links state
const newSocialLinkType = ref('');
const newSocialLinkUrl = ref('');
const socialLinkError = ref('');

const SOCIAL_LINK_TYPES = [
  { value: 'facebookUrl', label: 'Facebook' },
  { value: 'linkedinUrl', label: 'LinkedIn' },
  { value: 'twitterUrl', label: 'Twitter / X' },
  { value: 'instagramUrl', label: 'Instagram' },
  { value: 'githubUrl', label: 'GitHub' },
  { value: 'gitlabUrl', label: 'GitLab' },
] as const;

const existingSocialLinks = computed(() => {
  return SOCIAL_LINK_TYPES
    .filter(option => {
      const url = getSocialLinkUrl(option.value);
      return url && url.trim() !== '';
    })
    .map(option => ({
      type: option.value,
      label: option.label,
      url: getSocialLinkUrl(option.value),
    }));
});

const availableSocialLinkTypes = computed(() => {
  return SOCIAL_LINK_TYPES.filter(option => {
    const url = getSocialLinkUrl(option.value);
    return !url || url.trim() === '';
  });
});

function getSocialLinkUrl(type: string): string {
  switch (type) {
    case 'facebookUrl':
      return sharedForm.facebookUrl;
    case 'linkedinUrl':
      return sharedForm.linkedinUrl;
    case 'twitterUrl':
      return sharedForm.twitterUrl;
    case 'instagramUrl':
      return sharedForm.instagramUrl;
    case 'githubUrl':
      return sharedForm.githubUrl;
    case 'gitlabUrl':
      return sharedForm.gitlabUrl;
    default:
      return '';
  }
}

function setSocialLinkUrl(type: string, url: string) {
  switch (type) {
    case 'facebookUrl':
      sharedForm.facebookUrl = url;
      break;
    case 'linkedinUrl':
      sharedForm.linkedinUrl = url;
      break;
    case 'twitterUrl':
      sharedForm.twitterUrl = url;
      break;
    case 'instagramUrl':
      sharedForm.instagramUrl = url;
      break;
    case 'githubUrl':
      sharedForm.githubUrl = url;
      break;
    case 'gitlabUrl':
      sharedForm.gitlabUrl = url;
      break;
  }
}

function addSocialLink() {
  if (!newSocialLinkType.value || !newSocialLinkUrl.value.trim()) return;
  
  const url = newSocialLinkUrl.value.trim();
  // Basic URL validation
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    socialLinkError.value = 'Please enter a valid URL starting with http:// or https://';
    return;
  }
  
  setSocialLinkUrl(newSocialLinkType.value, url);
  newSocialLinkType.value = '';
  newSocialLinkUrl.value = '';
  socialLinkError.value = '';
}

function removeSocialLink(type: string) {
  setSocialLinkUrl(type, '');
}

const aidPrefix = computed(() => identityStore.aidPrefix);

// Stewards can take back their control-panel access on every computer they've
// unlocked (#665). Members with no steward role have no control panel to sign
// out of, so the row is theirs alone.
const isSteward = computed(() => identityStore.isSteward);

// --- Local form state ---

const sharedForm = reactive({
  displayName: '',
  publicEmail: '',
  bio: '',
  location: '',
  indigenousCommunity: '',
  joinReason: '',
  participationInterests: '',
  customInterests: '',
  skills: '',
  languages: '',
  publicLinks: '',
  facebookUrl: '',
  linkedinUrl: '',
  twitterUrl: '',
  instagramUrl: '',
  githubUrl: '',
  gitlabUrl: '',
});

const privateForm = reactive({
  privacySettings: '',
  appPreferences: '',
});

const SHARED_FORM_KEYS = [
  'displayName', 'publicEmail', 'bio', 'location', 'indigenousCommunity', 'joinReason',
  'participationInterests', 'customInterests', 'skills', 'languages', 'publicLinks',
  'facebookUrl', 'linkedinUrl', 'twitterUrl', 'instagramUrl', 'githubUrl', 'gitlabUrl',
] as const;

const PRIVATE_FORM_KEYS = ['privacySettings', 'appPreferences'] as const;

// Schema-driven custom (admin-added) SharedProfile fields: everything the type
// definition declares that this bespoke form doesn't already render itself.
// `avatar` is handled separately (image upload), the rest are the SHARED_FORM_KEYS.
const BUILTIN_SHARED_FIELDS = [...SHARED_FORM_KEYS, 'avatar'];
const customFieldNames = computed(() =>
  typesStore.customFieldNames('SharedProfile', BUILTIN_SHARED_FIELDS)
);
const customFieldData = ref<Record<string, unknown>>({});
const initialCustomSnapshot = ref<string>('');
// Template ref on the embedded TypedForm so the save can run its client-side
// validation (required / min / max length) and surface inline errors.
const typedFormRef = ref<InstanceType<typeof TypedForm>>();

const initialSharedSnapshot = ref<Record<string, string>>({});
const initialPrivateSnapshot = ref<Record<string, string>>({});

function getSharedSnapshot() {
  return SHARED_FORM_KEYS.reduce((acc, k) => {
    acc[k] = sharedForm[k];
    return acc;
  }, {} as Record<string, string>);
}

function getPrivateSnapshot() {
  return PRIVATE_FORM_KEYS.reduce((acc, k) => {
    acc[k] = privateForm[k];
    return acc;
  }, {} as Record<string, string>);
}

const isCustomDirty = computed(() =>
  initialCustomSnapshot.value !== '' &&
  JSON.stringify(customFieldData.value) !== initialCustomSnapshot.value
);

const isSharedDirty = computed(() => {
  const init = initialSharedSnapshot.value;
  if (Object.keys(init).length === 0) return false;
  const hasChanges = SHARED_FORM_KEYS.some((k) => {
    const current = String(sharedForm[k] ?? '');
    const initial = String(init[k] ?? '');
    return current !== initial;
  });
  return hasChanges || isCustomDirty.value;
});

const isPrivateDirty = computed(() => {
  const init = initialPrivateSnapshot.value;
  if (Object.keys(init).length === 0) return false;
  const hasChanges = PRIVATE_FORM_KEYS.some((k) => {
    const current = String(privateForm[k] ?? '');
    const initial = String(init[k] ?? '');
    return current !== initial;
  });
  return hasChanges;
});

const hasUnsavedChanges = computed(() => isSharedDirty.value || isPrivateDirty.value);

const snapshotKeyCount = computed(() => Object.keys(initialSharedSnapshot.value).length);

// --- Store computeds (read-only) ---

const sharedProfileData = computed(() => {
  const p = profilesStore.getMyProfile('SharedProfile');
  return (p?.data as Record<string, unknown>) || {};
});

const communityProfileData = computed(() => {
  const p = profilesStore.getMyProfile('CommunityProfile');
  return p ? (p.data as Record<string, unknown>) : null;
});

const privateProfileData = computed(() => {
  const p = profilesStore.getMyProfile('PrivateProfile');
  return (p?.data as Record<string, unknown>) || {};
});

const avatarUrl = computed(() => {
  const avatar = sharedProfileData.value.avatar as string;
  return avatar ? getFileUrl(avatar) : null;
});

const userInitials = computed(() => {
  const name = sharedForm.displayName || 'M';
  const parts = name.split(' ');
  if (parts.length >= 2) {
    return `${parts[0].charAt(0)}${parts[1].charAt(0)}`.toUpperCase();
  }
  return name.substring(0, 2).toUpperCase();
});

const memberSinceDate = computed(() => {
  if (communityProfileData.value?.memberSince) {
    return communityProfileData.value.memberSince as string;
  }
  return sharedProfileData.value.createdAt as string || '';
});

// --- Init helpers ---

const arrayFields = ['participationInterests', 'skills', 'languages', 'publicLinks'] as const;

const selectedParticipationValues = computed(() => {
  const raw = sharedForm.participationInterests;
  const arr = raw ? raw.split(',').map((s: string) => s.trim()).filter(Boolean) : [];
  return new Set(arr);
});

function toggleParticipationInterest(value: string) {
  const arr = sharedForm.participationInterests
    ? sharedForm.participationInterests.split(',').map((s: string) => s.trim()).filter(Boolean)
    : [];
  const set = new Set(arr);
  if (set.has(value)) {
    set.delete(value);
  } else {
    set.add(value);
  }
  sharedForm.participationInterests = [...set].join(', ');
}

function initSharedForm() {
  const d = sharedProfileData.value;
  sharedForm.displayName = (d.displayName as string) || '';
  sharedForm.publicEmail = (d.publicEmail as string) || '';
  sharedForm.bio = (d.bio as string) || '';
  sharedForm.location = (d.location as string) || '';
  sharedForm.indigenousCommunity = (d.indigenousCommunity as string) || '';
  sharedForm.joinReason = (d.joinReason as string) || '';
  sharedForm.customInterests = (d.customInterests as string) || '';
  sharedForm.facebookUrl = (d.facebookUrl as string) || '';
  sharedForm.linkedinUrl = (d.linkedinUrl as string) || '';
  sharedForm.twitterUrl = (d.twitterUrl as string) || '';
  sharedForm.instagramUrl = (d.instagramUrl as string) || '';
  sharedForm.githubUrl = (d.githubUrl as string) || '';
  sharedForm.gitlabUrl = (d.gitlabUrl as string) || '';
  // Arrays → comma-separated strings
  for (const field of arrayFields) {
    sharedForm[field] = asArray(d[field]).join(', ');
  }
  // Seed schema-driven custom fields from the stored data map. An unset field
  // takes the same empty value TypedForm seeds it with, so the form's initial
  // v-model emission matches the snapshot and the page is not dirty on load.
  const def = typesStore.getDefinition('SharedProfile');
  const cd: Record<string, unknown> = {};
  for (const name of customFieldNames.value) {
    const field = def?.fields.find((f) => f.name === name);
    cd[name] = d[name] !== undefined ? d[name] : field ? emptyFieldValue(field) : '';
  }
  customFieldData.value = cd;
  initialCustomSnapshot.value = JSON.stringify(cd);
  // Set snapshot after form is initialized
  initialSharedSnapshot.value = getSharedSnapshot();
}

function initPrivateForm() {
  const d = privateProfileData.value;
  privateForm.privacySettings = formatObject(d.privacySettings);
  privateForm.appPreferences = formatObject(d.appPreferences);
  // Set snapshot after form is initialized
  initialPrivateSnapshot.value = getPrivateSnapshot();
}

// --- Save helpers ---

function buildSharedData(): Record<string, unknown> {
  // Start with existing store data to preserve fields we don't edit (e.g. avatar)
  const data: Record<string, unknown> = { ...sharedProfileData.value };
  // Ensure required status field is always present (may be missing from synced data)
  if (!data.status) {
    data.status = 'approved';
  }
  // Overlay editable text fields
  data.displayName = sharedForm.displayName;
  data.publicEmail = sharedForm.publicEmail;
  data.bio = sharedForm.bio;
  data.location = sharedForm.location;
  data.indigenousCommunity = sharedForm.indigenousCommunity;
  data.joinReason = sharedForm.joinReason;
  data.customInterests = sharedForm.customInterests;
  data.facebookUrl = sharedForm.facebookUrl;
  data.linkedinUrl = sharedForm.linkedinUrl;
  data.twitterUrl = sharedForm.twitterUrl;
  data.instagramUrl = sharedForm.instagramUrl;
  data.githubUrl = sharedForm.githubUrl;
  data.gitlabUrl = sharedForm.gitlabUrl;
  // Convert comma-separated strings back to arrays
  for (const field of arrayFields) {
    const val = sharedForm[field];
    data[field] = val ? val.split(',').map((s: string) => s.trim()).filter(Boolean) : [];
  }
  // Overlay schema-driven custom fields.
  for (const name of customFieldNames.value) {
    data[name] = customFieldData.value[name];
  }
  return data;
}

function buildPrivateData(): Record<string, unknown> {
  const data: Record<string, unknown> = { ...privateProfileData.value };
  try {
    data.privacySettings = privateForm.privacySettings ? JSON.parse(privateForm.privacySettings) : {};
  } catch { /* keep existing */ }
  try {
    data.appPreferences = privateForm.appPreferences ? JSON.parse(privateForm.appPreferences) : {};
  } catch { /* keep existing */ }
  return data;
}

async function saveSharedProfile() {
  saveError.value = '';
  // Client-side validation of the schema-driven custom fields: an invalid one
  // shows its inline error and the save is not attempted.
  if (typedFormRef.value && !typedFormRef.value.validate()) {
    saveError.value = 'Please fix the highlighted fields in Additional Information';
    return;
  }
  const data = buildSharedData();
  const existing = profilesStore.getMyProfile('SharedProfile');
  const result = await profilesStore.saveProfile('SharedProfile', data, {
    id: existing?.id,
  });
  if (result.success) {
    saveSuccess.value = true;
    setTimeout(() => { saveSuccess.value = false; }, 2000);
    // Update snapshot to reflect saved state
    initialSharedSnapshot.value = getSharedSnapshot();
    initialCustomSnapshot.value = JSON.stringify(customFieldData.value);
  } else {
    saveError.value = result.error || 'Failed to save profile';
  }
}

async function savePrivateProfile() {
  saveError.value = '';
  const data = buildPrivateData();
  const existing = profilesStore.getMyProfile('PrivateProfile');
  const result = await profilesStore.saveProfile('PrivateProfile', data, {
    id: existing?.id,
  });
  if (result.success) {
    saveSuccess.value = true;
    setTimeout(() => { saveSuccess.value = false; }, 2000);
    // Update snapshot to reflect saved state
    initialPrivateSnapshot.value = getPrivateSnapshot();
  } else {
    saveError.value = result.error || 'Failed to save profile';
  }
}

async function saveChanges() {
  try {
    if (isSharedDirty.value) {
      await saveSharedProfile();
    }
    if (isPrivateDirty.value) {
      await savePrivateProfile();
    }
  } catch (error) {
    console.error('Error saving changes:', error);
    saveError.value = 'Failed to save changes. Please try again.';
  }
}

function discardChanges() {
  const s = initialSharedSnapshot.value;
  const p = initialPrivateSnapshot.value;
  // Restore shared form from snapshot
  if (Object.keys(s).length > 0) {
    SHARED_FORM_KEYS.forEach((k) => {
      sharedForm[k] = s[k] ?? '';
    });
  }
  // Restore custom fields from their snapshot
  if (initialCustomSnapshot.value !== '') {
    customFieldData.value = JSON.parse(initialCustomSnapshot.value);
  }
  // Restore private form from snapshot
  if (Object.keys(p).length > 0) {
    PRIVATE_FORM_KEYS.forEach((k) => {
      privateForm[k] = p[k] ?? '';
    });
  }
}

function triggerAvatarFileInput() {
  avatarFileInput.value?.click();
}

async function handleAvatarUpload(event: Event) {
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];

  if (!file) return;

  // Validate file type
  if (!file.type.startsWith('image/')) {
    saveError.value = 'Please select an image file';
    return;
  }

  // Validate file size (max 5MB)
  if (file.size > 5 * 1024 * 1024) {
    saveError.value = 'Image must be less than 5MB';
    return;
  }

  uploadingAvatar.value = true;
  saveError.value = '';

  try {
    // Upload the file
    const result = await uploadFile(file);
    
    if (result.error || !result.fileRef) {
      saveError.value = result.error || 'Failed to upload avatar';
      return;
    }

    // Update the profile with the new avatar fileRef
    const existing = profilesStore.getMyProfile('SharedProfile');
    const data = { ...sharedProfileData.value, avatar: result.fileRef };
    
    const saveResult = await profilesStore.saveProfile('SharedProfile', data, {
      id: existing?.id,
    });

    if (saveResult.success) {
      saveSuccess.value = true;
      setTimeout(() => { saveSuccess.value = false; }, 2000);
      // Update snapshot to reflect saved state
      initialSharedSnapshot.value = getSharedSnapshot();
    } else {
      saveError.value = saveResult.error || 'Failed to save avatar';
    }
  } catch (error) {
    console.error('Error uploading avatar:', error);
    saveError.value = 'Failed to upload avatar. Please try again.';
  } finally {
    uploadingAvatar.value = false;
    // Reset the input so the same file can be selected again if needed
    if (avatarFileInput.value) {
      avatarFileInput.value.value = '';
    }
  }
}

function goBack() {
  router.push({ name: 'dashboard' });
}

// --- Utilities ---

function formatDate(dateStr: string | undefined): string {
  if (!dateStr) return '—';
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) return '—';
  return date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

function asArray(val: unknown): string[] {
  if (Array.isArray(val)) return val as string[];
  return [];
}

function formatObject(val: unknown): string {
  if (!val || (typeof val === 'object' && Object.keys(val as object).length === 0)) return '';
  if (typeof val === 'string') return val;
  return JSON.stringify(val, null, 2);
}

async function copyAid() {
  if (!aidPrefix.value) return;
  try {
    await navigator.clipboard.writeText(aidPrefix.value);
    copied.value = true;
    setTimeout(() => { copied.value = false; }, 2000);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = aidPrefix.value;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    copied.value = true;
    setTimeout(() => { copied.value = false; }, 2000);
  }
}

// --- Lifecycle ---

onMounted(async () => {
  if (!typesStore.loaded) {
    await typesStore.loadDefinitions();
  }
  await profilesStore.loadMyProfiles();
  // Load channels so the per-channel push-mute list has something to render.
  if (chatStore.channels.length === 0) {
    await chatStore.loadChannels();
  }
  initSharedForm();
  initPrivateForm();
  // Ensure snapshots are set after reactive updates
  await nextTick();
  initialSharedSnapshot.value = getSharedSnapshot();
  initialPrivateSnapshot.value = getPrivateSnapshot();
  loading.value = false;

  const shared = profilesStore.getMyProfile('SharedProfile');
  console.log('[AccountSettings] SharedProfile:', {
    id: shared?.id, data: shared?.data, space: 'community',
  });
  const community = profilesStore.getMyProfile('CommunityProfile');
  console.log('[AccountSettings] CommunityProfile:', {
    id: community?.id, data: community?.data, space: 'community-readonly',
  });
  const priv = profilesStore.getMyProfile('PrivateProfile');
  console.log('[AccountSettings] PrivateProfile:', {
    id: priv?.id, data: priv?.data, space: 'private',
  });
});
</script>

<style scoped>
.account-settings {
  flex: 1;
  background: var(--matou-background, #f4f4f5);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}

.settings-header {
  background: var(--matou-brand-gradient);
  color: white;
  padding: 1.5rem 2rem;
  display: flex;
  align-items: center;
  gap: 1rem;
}

.back-btn {
  background: none;
  border: none;
  color: white;
  cursor: pointer;
  padding: 0.5rem;
  border-radius: 0.375rem;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background 0.15s ease;
}

.back-btn:hover {
  background: rgba(255, 255, 255, 0.15);
}

.header-title {
  font-size: 1.5rem;
  font-weight: 600;
  margin: 0;
  line-height: 1.3;
}

.header-subtitle {
  font-size: 0.875rem;
  margin: 0.25rem 0 0;
  opacity: 0.85;
}

.loading {
  text-align: center;
  color: var(--matou-text-secondary, #6b7280);
  padding: 3rem 0;
}

.settings-content {
  width: 720px;
  max-width: 100%;
  margin: 0 auto;
  padding: 1.5rem;
  padding-bottom: 5rem;
}

/* Version line — quiet, last, below everything the unsaved bar can cover */
.app-version {
  margin: 0.5rem 0 4.5rem;
  text-align: center;
  font-size: 0.75rem;
  color: var(--matou-muted-foreground, #6b7280);
  user-select: text;
}

.unsaved-bar {
  position: fixed;
  bottom: 0;
  left: 0;
  right: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.75rem 1.5rem;
  background: var(--matou-card, white);
  border-top: 1px solid var(--matou-border, #e5e7eb);
  box-shadow: 0 -4px 12px rgba(0, 0, 0, 0.06);
  z-index: 1000;
  max-width: 100vw;
}

.unsaved-bar-text {
  font-size: 0.875rem;
  color: var(--matou-muted-foreground, #6b7280);
}

.unsaved-bar-actions {
  display: flex;
  gap: 0.75rem;
}

.btn-discard {
  padding: 0.5rem 1rem;
  font-size: 0.875rem;
  font-weight: 500;
  border-radius: 0.5rem;
  border: 1px solid var(--matou-border);
  background: var(--matou-card, white);
  color: var(--matou-muted-foreground, #6b7280);
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}

.btn-discard:hover:not(:disabled) {
  background: var(--matou-surface-alt);
  color: var(--matou-foreground, #1f2937);
}

.btn-discard:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.btn-save {
  padding: 0.5rem 1rem;
  font-size: 0.875rem;
  font-weight: 500;
  border-radius: 0.5rem;
  border: none;
  background: var(--matou-primary);
  color: white;
  cursor: pointer;
  transition: background 0.15s ease, opacity 0.15s ease;
}

.btn-save:hover:not(:disabled) {
  background: color-mix(in srgb, var(--matou-primary) 85%, black);
}

.btn-save:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.bar-enter-active,
.bar-leave-active {
  transition: transform 0.2s ease, opacity 0.2s ease;
}

.bar-enter-from,
.bar-leave-to {
  transform: translateY(100%);
  opacity: 0;
}

.section-title {
  font-size: 1.25rem;
  font-weight: 600;
  color: var(--matou-foreground, #1f2937);
  margin: 0 0 1rem 0;
}

.settings-card {
  background: var(--matou-card, white);
  border: 1px solid var(--matou-border, #e5e7eb);
  border-radius: 0.75rem;
  padding: 1.5rem;
  margin-bottom: 1.5rem;
}

.card-header {
  margin-bottom: 1.25rem;
}

.card-title {
  font-size: 1rem;
  font-weight: 600;
  color: var(--matou-foreground, #1f2937);
  margin: 0;
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

/* Avatar row */
.avatar-row {
  display: flex;
  align-items: flex-start;
  gap: 1.25rem;
  margin-bottom: 1.25rem;
}

.avatar-container {
  position: relative;
  width: 130px;
  height: 130px;
  flex-shrink: 0;
}

.avatar-img {
  width: 130px;
  height: 130px;
  border-radius: 50%;
  object-fit: cover;
}

.avatar-placeholder {
  width: 130px;
  height: 130px;
  border-radius: 50%;
  background: linear-gradient(135deg, var(--matou-primary), var(--matou-accent));
  display: flex;
  align-items: center;
  justify-content: center;
  color: white;
  font-size: 1.5rem;
  font-weight: 600;
}

.avatar-camera {
  position: absolute;
  bottom: 0;
  right: 0;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background: var(--matou-primary);
  color: white;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 2px solid white;
  cursor: pointer;
  transition: background-color 0.2s ease, opacity 0.2s ease;
}

.avatar-camera:hover:not(:disabled) {
  background: color-mix(in srgb, var(--matou-primary) 85%, black);
}

.avatar-camera:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.avatar-info-column {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  flex: 1;
  min-width: 0;
}

.avatar-info {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
}

.avatar-name {
  font-size: 1.5rem;
  font-weight: 600;
  color: var(--matou-foreground, #1f2937);
}

.avatar-since {
  font-size: 0.8rem;
  color: var(--matou-muted-foreground, #6b7280);
  white-space: nowrap;
}

/* Field display */
.field-group {
  margin-bottom: 1rem;
}

.field-group:last-child {
  margin-bottom: 0;
}

/* Push notification preferences */
.push-toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}

.push-channel-list {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  margin-top: 0.5rem;
}

.push-channel-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}

.push-channel-name {
  font-size: 0.875rem;
  color: var(--matou-foreground, #111827);
}

/* Toggle switch */
.switch {
  position: relative;
  display: inline-block;
  width: 40px;
  height: 22px;
  flex-shrink: 0;
}

.switch input {
  opacity: 0;
  width: 0;
  height: 0;
}

.switch-slider {
  position: absolute;
  cursor: pointer;
  inset: 0;
  background-color: var(--matou-muted, #d1d5db);
  border-radius: 22px;
  transition: background-color 0.2s;
}

.switch-slider::before {
  content: '';
  position: absolute;
  height: 16px;
  width: 16px;
  left: 3px;
  bottom: 3px;
  background-color: var(--matou-switch-thumb, #fff);
  border-radius: 50%;
  transition: transform 0.2s;
}

.switch input:checked + .switch-slider {
  background-color: var(--matou-primary);
}

.switch input:checked + .switch-slider::before {
  transform: translateX(18px);
}

.field-label {
  display: block;
  font-size: 0.75rem;
  font-weight: 500;
  color: var(--matou-muted-foreground, #6b7280);
  margin-bottom: 0.375rem;
  text-transform: uppercase;
  letter-spacing: 0.025em;
}

/* Read-only field display */
.field-box {
  background: var(--matou-field-tint-bg);
  border: 1px solid var(--matou-field-tint-border);
  border-radius: 0.5rem;
  padding: 0.75rem 1rem;
  font-size: 0.875rem;
  color: var(--matou-foreground, #1f2937);
  word-break: break-word;
  white-space: pre-wrap;
}

/* Editable field input — looks like field-box but interactive */
.field-input {
  background: var(--matou-field-tint-bg);
  border: 1px solid var(--matou-field-tint-border);
  border-radius: 0.5rem;
  padding: 0.75rem 1rem;
  font-size: 0.875rem;
  color: var(--matou-foreground, #1f2937);
  width: 100%;
  font-family: inherit;
  outline: none;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
  box-sizing: border-box;
}

.field-input:hover {
  border-color: var(--matou-field-tint-hover-border);
}

.field-input:focus {
  border-color: var(--matou-field-tint-focus-border);
  box-shadow: 0 0 0 2px var(--matou-field-tint-focus-shadow);
}

.field-input::placeholder {
  color: var(--matou-field-tint-placeholder, #9ca3af);
}

textarea.field-input {
  resize: vertical;
  min-height: 60px;
}

.field-helper {
  display: block;
  font-size: 0.7rem;
  color: var(--matou-muted-foreground, #9ca3af);
  margin-top: 0.25rem;
}

.field-error {
  display: block;
  font-size: 0.7rem;
  color: var(--matou-destructive);
  margin-top: 0.25rem;
}

.field-input-error {
  border-color: var(--matou-destructive) !important;
}

.field-input-error:focus {
  border-color: var(--matou-destructive) !important;
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--matou-destructive) 10%, transparent) !important;
}

/* Participation interests — same look as registration list */
.interests-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.interest-chip {
  display: inline-flex;
  align-items: center;
  padding: 0.5rem 1rem;
  font-size: 0.875rem;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  border-radius: 9999px;
  border: 1px solid var(--matou-border);
  background: var(--matou-card, white);
  color: var(--matou-muted-foreground, #6b7280);
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}

.interest-chip:hover {
  border-color: var(--matou-primary);
  color: var(--matou-primary);
}

.interest-chip--selected {
  background-color: var(--matou-primary);
  color: white;
  border-color: var(--matou-primary);
  opacity: 0.9;
}

.interest-chip--selected:hover {
  opacity: 1;
}

/* Social links */
.social-links-list {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  margin-bottom: 0.75rem;
}

.social-link-chip {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem 0.75rem;
  background: var(--matou-field-tint-bg);
  border: 1px solid var(--matou-field-tint-border);
  border-radius: 0.5rem;
  font-size: 0.875rem;
}

.social-link-label {
  font-weight: 500;
  color: var(--matou-foreground, #1f2937);
  min-width: 100px;
}

@media (max-width: 767px) {
  .social-link-label {
    min-width: 0;
  }
}

.social-link-url {
  flex: 1;
  color: var(--matou-primary);
  text-decoration: none;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.social-link-url:hover {
  text-decoration: underline;
}

.social-link-remove {
  background: none;
  border: none;
  color: var(--matou-muted-foreground, #6b7280);
  cursor: pointer;
  padding: 0.25rem;
  border-radius: 0.25rem;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background 0.15s ease, color 0.15s ease;
  flex-shrink: 0;
}

.social-link-remove:hover {
  background: color-mix(in srgb, var(--matou-destructive) 10%, transparent);
  color: var(--matou-destructive);
}

.social-link-add {
  display: flex;
  gap: 0.5rem;
  align-items: stretch;
}

.social-link-select {
  flex: 0 0 160px;
  padding: 0.5rem 0.75rem;
  font-size: 0.875rem;
  border: 1px solid var(--matou-field-tint-border);
  border-radius: 0.5rem;
  background: var(--matou-card, white);
  color: var(--matou-foreground, #1f2937);
  cursor: pointer;
  outline: none;
  transition: border-color 0.15s ease;
}

.social-link-select:hover:not(:disabled) {
  border-color: var(--matou-field-tint-hover-border);
}

.social-link-select:focus {
  border-color: var(--matou-field-tint-focus-border);
  box-shadow: 0 0 0 2px var(--matou-field-tint-focus-shadow);
}

.social-link-select:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.social-link-input {
  flex: 1;
  padding: 0.5rem 0.75rem;
  font-size: 0.875rem;
  border: 1px solid var(--matou-field-tint-border);
  border-radius: 0.5rem;
  background: var(--matou-card, white);
  color: var(--matou-foreground, #1f2937);
  outline: none;
  transition: border-color 0.15s ease;
}

.social-link-input:hover:not(:disabled) {
  border-color: var(--matou-field-tint-hover-border);
}

.social-link-input:focus {
  border-color: var(--matou-field-tint-focus-border);
  box-shadow: 0 0 0 2px var(--matou-field-tint-focus-shadow);
}

.social-link-input:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.social-link-input.field-input-error {
  border-color: var(--matou-destructive);
}

.social-link-input.field-input-error:focus {
  border-color: var(--matou-destructive);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--matou-destructive) 10%, transparent);
}

.social-link-add-btn {
  flex: 0 0 auto;
  padding: 0.5rem 1rem;
  font-size: 0.875rem;
  font-weight: 500;
  border-radius: 0.5rem;
  border: none;
  background: var(--matou-primary);
  color: white;
  cursor: pointer;
  transition: background 0.15s ease;
}

.social-link-add-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--matou-primary) 85%, black);
}

.social-link-add-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* AID field — compact, next to avatar column */
.aid-field-group {
  margin-bottom: 0;
}

.aid-field-group .field-label {
  margin-bottom: 0.25rem;
}

.aid-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.375rem;
  padding: 0.375rem 0.5rem;
  font-size: 0.7rem;
  max-width: 100%;
}

.aid-text {
  font-family: monospace;
  font-size: 0.7rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.copy-btn {
  background: none;
  border: none;
  cursor: pointer;
  color: var(--matou-primary);
  padding: 0.25rem;
  border-radius: 0.25rem;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: background 0.15s ease;
}

.copy-btn:hover {
  background: color-mix(in srgb, var(--matou-primary) 10%, transparent);
}

/* Chips (read-only sections) */
.chips-box {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.chip {
  display: inline-block;
  padding: 0.25rem 0.75rem;
  background: color-mix(in srgb, var(--matou-primary) 12%, transparent);
  color: var(--matou-primary);
  border-radius: 999px;
  font-size: 0.8rem;
  font-weight: 500;
}

/* Role badge */
.role-badge {
  display: inline-block;
  padding: 0.25rem 0.75rem;
  background: linear-gradient(135deg, var(--matou-primary), var(--matou-accent));
  color: white;
  border-radius: 999px;
  font-size: 0.8rem;
  font-weight: 600;
}

/* Report an issue / Suggest an improvement (mobile support card) */
.report-issue-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.report-issue-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.625rem 1rem;
  font-size: 0.875rem;
  font-weight: 500;
  border-radius: 0.5rem;
  border: 1px solid var(--matou-border);
  background: var(--matou-card, white);
  color: var(--matou-foreground, #1f2937);
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.report-issue-btn:hover {
  background: var(--matou-field-tint-bg);
  border-color: var(--matou-field-tint-hover-border);
}

/* Devices card (#474) */
.device-copy {
  font-size: 0.875rem;
  color: var(--matou-muted-foreground, #6b7280);
  margin: 0 0 1rem;
  line-height: 1.5;
}

.device-note {
  font-size: 0.8125rem;
  color: var(--matou-muted-foreground, #6b7280);
  margin: 1.25rem 0 0.75rem;
  line-height: 1.5;
}

.device-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.625rem 1rem;
  font-size: 0.875rem;
  font-weight: 500;
  border-radius: 0.5rem;
  border: 1px solid var(--matou-border);
  background: var(--matou-card, white);
  color: var(--matou-foreground, #1f2937);
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.device-action-btn:hover {
  background: var(--matou-field-tint-bg);
  border-color: var(--matou-field-tint-hover-border);
}

.device-signout-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.625rem 1rem;
  font-size: 0.875rem;
  font-weight: 500;
  border-radius: 0.5rem;
  border: 1px solid color-mix(in srgb, var(--matou-destructive) 40%, transparent);
  background: transparent;
  color: var(--matou-destructive);
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.device-signout-btn:hover {
  background: color-mix(in srgb, var(--matou-destructive) 8%, transparent);
  border-color: var(--matou-destructive);
}

/* Maximized dialog host for the link-device onboarding screen. */
.link-device-host {
  height: 100%;
  background: var(--matou-background, white);
}

.signout-dialog {
  width: 100%;
  max-width: 420px;
  background: var(--matou-card, white);
}

.signout-body p {
  font-size: 0.875rem;
  color: var(--matou-foreground, #1f2937);
  line-height: 1.5;
  margin: 0 0 0.75rem;
}

.signout-body p:last-child {
  margin-bottom: 0;
}

.signout-body .signout-warn {
  font-weight: 600;
}

.signout-body .signout-error {
  color: var(--matou-destructive);
}

/* Save feedback */
.save-error {
  color: var(--matou-destructive);
  font-size: 0.875rem;
  margin: 0 0 1rem;
  padding: 0.75rem 1rem;
  background: color-mix(in srgb, var(--matou-destructive) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--matou-destructive) 30%, transparent);
  border-radius: 0.5rem;
}

.save-success {
  color: #059669;
  font-size: 0.875rem;
  margin: 0 0 1rem;
  padding: 0.75rem 1rem;
  background: #ecfdf5;
  border: 1px solid #a7f3d0;
  border-radius: 0.5rem;
}
</style>
