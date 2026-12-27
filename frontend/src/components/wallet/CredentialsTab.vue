<template>
  <div class="credentials-tab">
    <!-- View toggle & filter -->
    <div class="view-toolbar" :class="{ 'no-toggle': isCoa }">
      <!-- Coa builds render credentials as cards only — no Cards/Graph toggle. -->
      <div v-if="!isCoa" class="view-toggle">
        <button
          class="toggle-btn"
          :class="{ active: viewMode === 'cards' }"
          @click="viewMode = 'cards'"
        >
          <LayoutGrid :size="16" />
          Cards
        </button>
        <button
          class="toggle-btn"
          :class="{ active: viewMode === 'graph' }"
          @click="viewMode = 'graph'"
        >
          <Network :size="16" />
          Graph
        </button>
      </div>
      <label v-if="walletStore.credentials.length > 0" class="revoked-toggle">
        <input type="checkbox" v-model="showRevoked" />
        <span>Show revoked</span>
      </label>
    </div>

    <!-- Loading -->
    <div v-if="walletStore.credentialsLoading" class="loading-state">
      <Loader2 :size="24" class="spinner" />
      <span>Loading credentials...</span>
    </div>

    <!-- Error -->
    <div v-else-if="walletStore.credentialsError" class="error-state">
      <AlertCircle :size="20" />
      <span>{{ walletStore.credentialsError }}</span>
    </div>

    <!-- Empty state -->
    <div v-else-if="walletStore.credentials.length === 0" class="empty-state">
      <ShieldOff :size="40" />
      <h3>No credentials yet</h3>
      <p>Credentials issued to your wallet will appear here.</p>
    </div>

    <!-- All-revoked state -->
    <div v-else-if="filteredCredentials.length === 0" class="empty-state">
      <ShieldOff :size="40" />
      <h3>All credentials are revoked</h3>
      <p>Toggle "Show revoked" to view revoked credentials.</p>
    </div>

    <!-- Card list view (the only view in a Coa build) -->
    <div v-else-if="!showGraph" class="cards-grid">
      <CredentialCard
        v-for="cred in filteredCredentials"
        :key="cred.said"
        :credential="cred"
        :name="credentialTitle(cred)"
        :tag="isIssuedByMe(cred) ? 'Issued' : 'Received'"
        :status-label="statusLabel(cred.status)"
        :status-tone="isRevoked(cred.status) ? 'warning' : 'healthy'"
        :subtitle="credentialSubtitle(cred)"
        :service-name="credentialServiceName(cred)"
        :description="credentialDescription(cred)"
        :footer="formatDate(cred.issuedAt)"
        :recipient="isIssuedByMe(cred) ? `To: ${issuerDisplayName(cred.issueeAid)}` : ''"
        @open="selectedCredential = cred"
      />
    </div>

    <!-- Relationship graph view (never rendered in a Coa build) -->
    <div v-else class="graph-view" ref="graphContainer">
      <svg :width="graphWidth" :height="graphHeight" class="graph-svg">
        <defs>
          <marker id="arrowhead" markerWidth="10" markerHeight="8" refX="10" refY="4" orient="auto">
            <polygon points="0 0, 10 4, 0 8" fill="var(--matou-muted-foreground)" />
          </marker>
          <marker id="arrowhead-issued" markerWidth="10" markerHeight="8" refX="10" refY="4" orient="auto">
            <polygon points="0 0, 10 4, 0 8" fill="var(--matou-accent-warm)" />
          </marker>
        </defs>
        <!-- Connection lines — one per unique counterparty -->
        <line
          v-for="(cp, idx) in filteredCounterparties"
          :key="'line-' + cp.aid"
          :x1="lineStartX(cp.credentials[0], idx)"
          :y1="lineStartY(cp.credentials[0], idx)"
          :x2="lineEndX(cp.credentials[0], idx)"
          :y2="lineEndY(cp.credentials[0], idx)"
          :stroke="isIssuedByMe(cp.credentials[0]) ? 'var(--matou-accent-warm)' : 'var(--matou-muted-foreground)'"
          stroke-width="1.5"
          stroke-dasharray="6,4"
          :marker-end="isIssuedByMe(cp.credentials[0]) ? 'url(#arrowhead-issued)' : 'url(#arrowhead)'"
        />
      </svg>

      <!-- Center node (You) -->
      <div
        class="graph-node center-node"
        :style="{ left: centerX + 'px', top: centerY + 'px' }"
      >
        <div class="node-circle you">
          <img v-if="myAvatarUrl" :src="myAvatarUrl" alt="You" class="node-avatar" />
          <span v-else>You</span>
        </div>
        <div class="node-tooltip">
          <span class="tooltip-name">{{ myDisplayName }}</span>
          <span class="tooltip-aid">{{ truncateAid(identityStore.aidPrefix || '') }}</span>
        </div>
      </div>

      <!-- Counterparty nodes (one per unique person) -->
      <div
        v-for="(cp, idx) in filteredCounterparties"
        :key="'node-' + cp.aid"
        class="graph-node issuer-node"
        :style="{ left: outerNodeX(idx) + 'px', top: outerNodeY(idx) + 'px' }"
      >
        <div class="node-circle issuer" :class="isOrgIssuer(cp.aid) ? '' : issuerAvatarColor(cp.aid)">
          <img v-if="isOrgIssuer(cp.aid)" :src="kitLogo" :alt="KIT.brand.name" class="node-logo" />
          <img v-else-if="issuerAvatarUrl(cp.aid)" :src="issuerAvatarUrl(cp.aid)" alt="Counterparty" class="node-avatar" />
          <span v-else class="node-initials">{{ issuerInitials(cp.aid) }}</span>
        </div>
        <span class="node-label">{{ issuerDisplayName(cp.aid) }}</span>
        <div class="node-tooltip">
          <span class="tooltip-name">{{ issuerDisplayName(cp.aid) }}</span>
          <span class="tooltip-aid">{{ truncateAid(cp.aid) }}</span>
        </div>
      </div>

      <!-- Credential icons on edges (spread along edge, clickable) -->
      <template v-for="(cp, nodeIdx) in filteredCounterparties" :key="'cp-icons-' + cp.aid">
        <div
          v-for="(cred, credIdx) in cp.credentials"
          :key="'cred-icon-' + cred.said"
          class="edge-cred-icon"
          :style="credIconStyle(nodeIdx, credIdx, cp.credentials.length)"
          @click="selectedCredential = cred"
        >
          <div class="edge-icon-circle">
            <q-icon :name="credentialIconName(cred)" size="22px" />
          </div>
          <div class="edge-tooltip">
            <span class="tooltip-name">{{ credentialTitle(cred) }}</span>
            <span class="tooltip-aid">{{ cred.said }}</span>
          </div>
        </div>
      </template>
    </div>

    <!-- Detail dialog -->
    <CredentialDetailDialog
      v-if="selectedCredential"
      :credential="selectedCredential"
      @close="selectedCredential = null"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import {
  LayoutGrid,
  Network,
  Loader2,
  AlertCircle,
  ShieldOff,
} from 'lucide-vue-next';
import { useWalletStore } from 'stores/wallet';
import type { WalletCredential } from 'stores/wallet';
import {
  ENDORSEMENT_SCHEMA_SAID,
  EVENT_ATTENDANCE_SCHEMA_SAID,
} from 'src/composables/useAdminActions';
import { useProfilesStore } from 'stores/profiles';
import { useIdentityStore } from 'stores/identity';
import { useAppStore } from 'stores/app';
import { getFileUrl } from 'src/lib/api/client';
import {
  credentialTitle as resolveCredentialTitle,
  legacyCredentialName,
} from 'src/lib/credentialAppearance';
import {
  credentialCardServiceName as credentialServiceName,
  credentialStatusLabel as statusLabel,
  isRevokedStatus as isRevoked,
  isIssuedByMe as isIssuedByMeHelper,
} from 'src/lib/walletCredential';
import { isCoaBuild } from 'src/kit/build';
import { KIT } from 'src/generated/kit';
import kitLogo from 'src/assets/kit/logo.png';
import CredentialDetailDialog from './CredentialDetailDialog.vue';
import CredentialCard from 'components/credential/CredentialCard.vue';
import { useCatalogueLook } from 'src/composables/useCatalogueLook';

const walletStore = useWalletStore();
const profilesStore = useProfilesStore();
const identityStore = useIdentityStore();
const appStore = useAppStore();

// Coa builds hide the credentials graph: no Cards/Graph toggle, cards only.
const isCoa = isCoaBuild();
const viewMode = ref<'cards' | 'graph'>('cards');
const showGraph = computed(() => !isCoa && viewMode.value === 'graph');
const selectedCredential = ref<WalletCredential | null>(null);
const showRevoked = ref(false);

// Each credential wears its community's current catalogue name and look, so the
// wallet shows what the Credentials catalogue shows.
const { dress } = useCatalogueLook();
const dressedCredentials = computed(() => walletStore.credentials.map(dress));

const filteredCredentials = computed(() => {
  if (showRevoked.value) return dressedCredentials.value;
  return dressedCredentials.value.filter((c) => !isRevoked(c.status));
});

// Graph layout — responsive to container size
const graphContainer = ref<HTMLElement | null>(null);
const graphWidth = ref(600);
const graphHeight = ref(400);
const centerX = computed(() => graphWidth.value / 2);
const centerY = computed(() => graphHeight.value / 2);
const graphRadius = computed(() => Math.min(graphWidth.value, graphHeight.value) * 0.32);
const nodeRadius = 42; // half of center node size (84px)

let resizeObserver: ResizeObserver | null = null;

function updateGraphSize() {
  if (graphContainer.value) {
    graphWidth.value = graphContainer.value.clientWidth;
    graphHeight.value = graphContainer.value.clientHeight;
  }
}

onMounted(() => {
  resizeObserver = new ResizeObserver(updateGraphSize);
  if (graphContainer.value) resizeObserver.observe(graphContainer.value);
});

watch(graphContainer, (el) => {
  if (el && resizeObserver) {
    resizeObserver.observe(el);
    updateGraphSize();
  }
});

onUnmounted(() => {
  resizeObserver?.disconnect();
});

// Group credentials by counterparty AID so each person gets one node
interface CounterpartyNode {
  aid: string;
  credentials: WalletCredential[];
}

const uniqueCounterparties = computed<CounterpartyNode[]>(() => {
  const map = new Map<string, WalletCredential[]>();
  for (const cred of walletStore.credentials) {
    const aid = counterpartyAid(cred);
    if (!map.has(aid)) map.set(aid, []);
    map.get(aid)!.push(cred);
  }
  return Array.from(map.entries()).map(([aid, credentials]) => ({ aid, credentials }));
});

const filteredCounterparties = computed<CounterpartyNode[]>(() => {
  const map = new Map<string, WalletCredential[]>();
  for (const cred of filteredCredentials.value) {
    const aid = counterpartyAid(cred);
    if (!map.has(aid)) map.set(aid, []);
    map.get(aid)!.push(cred);
  }
  return Array.from(map.entries()).map(([aid, credentials]) => ({ aid, credentials }));
});

function outerNodeX(idx: number): number {
  const count = filteredCounterparties.value.length;
  const angle = (2 * Math.PI * idx) / Math.max(count, 1) - Math.PI / 2;
  return centerX.value + graphRadius.value * Math.cos(angle);
}

function outerNodeY(idx: number): number {
  const count = filteredCounterparties.value.length;
  const angle = (2 * Math.PI * idx) / Math.max(count, 1) - Math.PI / 2;
  return centerY.value + graphRadius.value * Math.sin(angle);
}

// Spread credential icons along edge so they don't overlap
function credIconStyle(nodeIdx: number, credIdx: number, credCount: number): Record<string, string> {
  const fraction = credCount === 1
    ? 0.5
    : 0.3 + (0.4 * credIdx) / (credCount - 1);
  const nx = outerNodeX(nodeIdx);
  const ny = outerNodeY(nodeIdx);
  return {
    left: centerX.value + (nx - centerX.value) * fraction + 'px',
    top: centerY.value + (ny - centerY.value) * fraction + 'px',
  };
}

// Map credential schema to the same icons used in ProfileCard
function credentialIconName(cred: WalletCredential): string {
  if (cred.schemaSaid === ENDORSEMENT_SCHEMA_SAID) return 'person_add';
  if (cred.schemaSaid === EVENT_ATTENDANCE_SCHEMA_SAID) return 'event_available';
  return 'groups'; // membership
}

// Credential-type-specific card text. A styled (a.display) or committee
// credential overrides the legacy title via resolveCredentialTitle.
function credentialTitle(cred: WalletCredential): string {
  let legacy: string;
  if (cred.schemaSaid === ENDORSEMENT_SCHEMA_SAID) legacy = 'Membership Endorsement';
  else if (cred.schemaSaid === EVENT_ATTENDANCE_SCHEMA_SAID) legacy = cred.eventName || 'Event Attendance';
  else legacy = legacyCredentialName(isCommitteeSchema(cred), cred.schemaTitle || cred.role);
  return resolveCredentialTitle(cred, legacy);
}

// A komiti credential is issued under the community's shared committee schema,
// whose title ("IDSS Komiti Membership") names none of them (#901). Such a
// credential normally carries a `committee` slug the resolver shows; this
// catches one that somehow carries none so its name never falls back to the
// shared schema title.
function isCommitteeSchema(cred: WalletCredential): boolean {
  return !!walletStore.committeeSchemaSaid && cred.schemaSaid === walletStore.committeeSchemaSaid;
}

function credentialSubtitle(cred: WalletCredential): string {
  if (cred.schemaSaid === ENDORSEMENT_SCHEMA_SAID) {
    return cred.claim || 'Endorsement of membership application';
  }
  if (cred.schemaSaid === EVENT_ATTENDANCE_SCHEMA_SAID) {
    return 'Community onboarding session';
  }
  // Membership: show role if both title and role exist
  if (cred.schemaTitle && cred.role) return cred.role;
  return '';
}

function credentialDescription(cred: WalletCredential): string {
  if (cred.schemaSaid === ENDORSEMENT_SCHEMA_SAID) {
    const name = isIssuedByMe(cred)
      ? issuerDisplayName(cred.issueeAid)
      : issuerDisplayName(cred.issuerAid);
    return isIssuedByMe(cred) ? `Endorsed ${name}` : `From ${name}`;
  }
  if (cred.schemaSaid === EVENT_ATTENDANCE_SCHEMA_SAID) {
    const name = isIssuedByMe(cred)
      ? issuerDisplayName(cred.issueeAid)
      : issuerDisplayName(cred.issuerAid);
    return isIssuedByMe(cred) ? `Issued to ${name}` : `Confirmed by ${name}`;
  }
  if (credentialServiceName(cred) && cred.schemaDescription) return cred.schemaDescription;
  return cred.communityName || `${KIT.brand.name} community`;
}

const outerNodeRadius = 36; // half of outer node size (72px)

/** Arrow stop offset: shorten line so arrowhead doesn't overlap the target circle */
function shortenToward(fromX: number, fromY: number, toX: number, toY: number, margin: number) {
  const dx = toX - fromX;
  const dy = toY - fromY;
  const dist = Math.sqrt(dx * dx + dy * dy);
  if (dist === 0) return { x: toX, y: toY };
  return { x: toX - (dx / dist) * margin, y: toY - (dy / dist) * margin };
}

// Line direction: received → outer-to-center, issued → center-to-outer
function lineStartX(cred: WalletCredential, idx: number): number {
  return isIssuedByMe(cred) ? centerX.value : outerNodeX(idx);
}
function lineStartY(cred: WalletCredential, idx: number): number {
  return isIssuedByMe(cred) ? centerY.value : outerNodeY(idx);
}
function lineEndX(cred: WalletCredential, idx: number): number {
  if (isIssuedByMe(cred)) {
    return shortenToward(centerX.value, centerY.value, outerNodeX(idx), outerNodeY(idx), outerNodeRadius).x;
  }
  return shortenToward(outerNodeX(idx), outerNodeY(idx), centerX.value, centerY.value, nodeRadius).x;
}
function lineEndY(cred: WalletCredential, idx: number): number {
  if (isIssuedByMe(cred)) {
    return shortenToward(centerX.value, centerY.value, outerNodeX(idx), outerNodeY(idx), outerNodeRadius).y;
  }
  return shortenToward(outerNodeX(idx), outerNodeY(idx), centerX.value, centerY.value, nodeRadius).y;
}

// --- Profile lookups ---

function findProfileByAid(aid: string): Record<string, unknown> | null {
  const profile = profilesStore.communityProfiles.find(
    p => p.ownerKey === aid || (p.data as Record<string, unknown>)?.aid === aid
  );
  return profile ? (profile.data as Record<string, unknown>) : null;
}

function issuerAvatarUrl(aid: string): string {
  const profile = findProfileByAid(aid);
  const avatar = profile?.avatar as string;
  if (!avatar) return '';
  if (avatar.startsWith('http') || avatar.startsWith('data:')) return avatar;
  return getFileUrl(avatar);
}

function issuerDisplayName(aid: string): string {
  if (isOrgIssuer(aid)) return 'MĀTOU';
  const profile = findProfileByAid(aid);
  return (profile?.displayName as string) || truncateAid(aid);
}

function issuerInitials(aid: string): string {
  const name = issuerDisplayName(aid);
  const parts = name.split(' ');
  if (parts.length >= 2) {
    return `${parts[0].charAt(0)}${parts[1].charAt(0)}`.toUpperCase();
  }
  return name.substring(0, 2).toUpperCase();
}

const avatarColors = ['gradient-1', 'gradient-2', 'gradient-3', 'gradient-4'];
function issuerAvatarColor(aid: string): string {
  const name = issuerDisplayName(aid);
  const hash = name.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0);
  return avatarColors[hash % avatarColors.length];
}

// Current user avatar
const mySharedProfile = computed(() => {
  const sp = profilesStore.getMyProfile('SharedProfile');
  return sp ? (sp.data as Record<string, unknown>) : null;
});

const myAvatarUrl = computed(() => {
  const avatar = mySharedProfile.value?.avatar as string;
  if (!avatar) return '';
  if (avatar.startsWith('http') || avatar.startsWith('data:')) return avatar;
  return getFileUrl(avatar);
});

const myDisplayName = computed(() => {
  return (mySharedProfile.value?.displayName as string) || 'You';
});

const myInitials = computed(() => {
  const name = myDisplayName.value;
  const parts = name.split(' ');
  if (parts.length >= 2) {
    return `${parts[0].charAt(0)}${parts[1].charAt(0)}`.toUpperCase();
  }
  return name.substring(0, 2).toUpperCase();
});

function truncateAid(aid: string): string {
  if (!aid || aid.length < 16) return aid || '';
  return aid.substring(0, 8) + '...' + aid.substring(aid.length - 4);
}

function isOrgIssuer(aid: string): boolean {
  return !!appStore.orgAid && aid === appStore.orgAid;
}

function isIssuedByMe(cred: WalletCredential): boolean {
  const myAid = identityStore.currentAID?.prefix || identityStore.aidPrefix;
  return isIssuedByMeHelper(cred, myAid || '');
}

/** For graph: the "other party" AID — issuee for issued creds, issuer for received */
function counterpartyAid(cred: WalletCredential): string {
  return isIssuedByMe(cred) ? cred.issueeAid : cred.issuerAid;
}

function formatDate(dateStr: string): string {
  if (!dateStr) return '';
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) return dateStr;
  return date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}
</script>

<style scoped>
.credentials-tab {
  display: flex;
  flex-direction: column;
  gap: 1.25rem;
}

.view-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

/* With the toggle hidden (Coa build) the revoked filter stays right-aligned. */
.view-toolbar.no-toggle {
  justify-content: flex-end;
}

.view-toggle {
  display: flex;
  gap: 0.5rem;
}

.revoked-toggle {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  font-size: 0.8125rem;
  color: var(--matou-muted-foreground);
  cursor: pointer;
  user-select: none;
}

.revoked-toggle input[type="checkbox"] {
  accent-color: var(--matou-primary);
  cursor: pointer;
}

.toggle-btn {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  padding: 0.5rem 1rem;
  background: var(--matou-card, white);
  border: 1px solid var(--matou-border);
  border-radius: var(--matou-radius, 0.75rem);
  color: var(--matou-muted-foreground);
  font-size: 0.8125rem;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.15s ease;
}

.toggle-btn:hover {
  border-color: var(--matou-primary);
  color: var(--matou-foreground);
}

.toggle-btn.active {
  background: var(--matou-primary);
  border-color: var(--matou-primary);
  color: var(--matou-primary-foreground, white);
}

/* Loading / Error / Empty states */
.loading-state,
.error-state,
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.75rem;
  padding: 3rem 1rem;
  color: var(--matou-muted-foreground);
  text-align: center;
}

.loading-state {
  flex-direction: row;
}

.spinner {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

.error-state {
  color: var(--matou-destructive);
}

.empty-state h3 {
  margin: 0;
  font-size: 1rem;
  font-weight: 600;
  color: var(--matou-foreground);
}

.empty-state p {
  margin: 0;
  font-size: 0.875rem;
}

/* Card grid — a ROW of cards at the IDSS panel card's width (credentialCard.scss
   .oc-cred-cards: ~220px columns, 12px gap, cards stretch to the row's height),
   wrapping onto further rows. One column only on a phone. */
.cards-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 220px));
  gap: 12px;
  align-items: stretch;
}

@media (max-width: 480px) {
  .cards-grid {
    grid-template-columns: 1fr;
  }
}

/* Graph view */
.graph-view {
  position: relative;
  background: var(--matou-card, white);
  border: 1px solid var(--matou-border);
  border-radius: var(--matou-radius, 0.75rem);
  overflow: hidden;
  min-height: 800px;
}

.graph-svg {
  position: absolute;
  top: 0;
  left: 0;
  pointer-events: none;
}

.graph-node {
  position: absolute;
  transform: translate(-50%, -50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.375rem;
  z-index: 1;
}

.node-circle {
  width: 72px;
  height: 72px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 1rem;
  font-weight: 600;
  color: white;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
  overflow: hidden;
}

.node-circle.you {
  background: linear-gradient(135deg, var(--matou-primary), var(--matou-accent));
  width: 84px;
  height: 84px;
  font-size: 1.0625rem;
}

.node-circle.issuer {
  background: var(--matou-secondary);
  color: var(--matou-primary);
  cursor: default;
  transition: transform 0.15s ease;
}

.node-circle.issuer.gradient-1 { background: linear-gradient(135deg, #6366f1, #8b5cf6); }
.node-circle.issuer.gradient-2 { background: linear-gradient(135deg, #ec4899, #f43f5e); }
.node-circle.issuer.gradient-3 { background: linear-gradient(135deg, #14b8a6, #06b6d4); }
.node-circle.issuer.gradient-4 { background: linear-gradient(135deg, color-mix(in srgb, var(--matou-primary) 80%, transparent), color-mix(in srgb, var(--matou-accent) 80%, transparent)); }

.node-avatar {
  width: 100%;
  height: 100%;
  object-fit: cover;
  border-radius: 50%;
}

.node-initials {
  font-size: 1.0625rem;
  font-weight: 600;
  color: white;
}

.node-logo {
  width: 38px;
  height: 38px;
}

.node-label {
  font-size: 0.8125rem;
  font-weight: 500;
  color: var(--matou-foreground);
  white-space: nowrap;
  max-width: 130px;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Hover tooltip — appears to the right of the node */
.node-tooltip {
  display: none;
  position: absolute;
  top: 50%;
  left: calc(100% + 0.5rem);
  transform: translateY(-50%);
  background: var(--matou-foreground);
  color: white;
  padding: 0.5rem 0.75rem;
  border-radius: 0.375rem;
  white-space: nowrap;
  z-index: 100;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.125rem;
  pointer-events: none;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
}

.graph-node:hover .node-tooltip {
  display: flex;
}

.tooltip-name {
  font-size: 0.75rem;
  font-weight: 600;
}

.tooltip-aid {
  font-size: 0.625rem;
  font-family: monospace;
  opacity: 0.7;
}

/* Credential icon on edge */
.edge-cred-icon {
  position: absolute;
  transform: translate(-50%, -50%);
  z-index: 2;
  cursor: pointer;
}

.edge-icon-circle {
  width: 40px;
  height: 40px;
  border-radius: 50%;
  background: var(--matou-secondary);
  border: 1px solid var(--matou-border);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--matou-primary);
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.08);
  transition: transform 0.15s ease;
}

.edge-cred-icon:hover .edge-icon-circle {
  transform: scale(1.15);
}

.edge-tooltip {
  display: none;
  position: absolute;
  top: 50%;
  left: calc(100% + 0.5rem);
  transform: translateY(-50%);
  background: var(--matou-foreground);
  color: white;
  padding: 0.5rem 0.75rem;
  border-radius: 0.375rem;
  white-space: nowrap;
  z-index: 100;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.125rem;
  pointer-events: none;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
}

.edge-cred-icon:hover .edge-tooltip {
  display: flex;
}
</style>
