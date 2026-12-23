/**
 * KERI Boot File
 * Checks org config and initiates identity session restoration on app startup
 */
import { boot } from 'quasar/wrappers';
import { useIdentityStore } from 'stores/identity';
import { useOnboardingStore } from 'stores/onboarding';
import { useAppStore } from 'stores/app';
import { useKERIClient, initKeriConfig } from 'src/lib/keri/client';
import { getBackendIdentity, setBackendIdentity, initBackendUrl, initApiToken, installBackendAuth } from 'src/lib/api/client';
import { secureStorage } from 'src/lib/secureStorage';
import { getRecordedSpaces } from 'src/lib/clientConfig';
import { backendNeedsRecordedSpaces } from 'src/lib/spaces/recordedSpaceFill';

/**
 * Ensure the backend has identity configured. If the backend was restarted,
 * re-send the identity (AID + mnemonic) so it can derive peer keys and restart the SDK.
 */
async function ensureBackendIdentity(
  identityStore: ReturnType<typeof useIdentityStore>,
) {
  const aid = identityStore.currentAID;
  if (!aid) return;

  const backendIdentity = await getBackendIdentity();
  // A backend identity saved without the community's spaces (a recovery before
  // #645) is re-set so it picks up the IDs the IDSS descriptor records.
  let recorded: Awaited<ReturnType<typeof getRecordedSpaces>> = null;
  try {
    recorded = await getRecordedSpaces();
  } catch {
    recorded = null;
  }
  const missingSpaces = backendNeedsRecordedSpaces(backendIdentity, recorded);
  if (backendIdentity.configured && backendIdentity.aid === aid.prefix && !missingSpaces) {
    console.log('[KERI Boot] Backend identity already configured');
    return;
  }
  if (missingSpaces) console.log('[KERI Boot] Backend identity has no community space — re-setting with the recorded spaces');

  // Backend identity is missing or stale — re-set it
  const savedMnemonic = await secureStorage.getItem('matou_mnemonic');
  if (!savedMnemonic) {
    console.warn('[KERI Boot] No mnemonic in storage, cannot re-set backend identity');
    return;
  }

  const appStore = useAppStore();
  console.log('[KERI Boot] Re-setting backend identity...');
  const result = await setBackendIdentity({
    aid: aid.prefix,
    mnemonic: savedMnemonic,
    orgAid: appStore.orgAid ?? undefined,
    communitySpaceId: identityStore.communitySpaceId ?? undefined,
    readOnlySpaceId: appStore.orgConfig?.readOnlySpaceId ?? undefined,
    adminSpaceId: identityStore.adminSpaceId ?? undefined,
  });

  if (result.success) {
    console.log('[KERI Boot] Backend identity re-set, peer:', result.peerId);
  } else {
    console.warn('[KERI Boot] Backend identity re-set failed:', result.error);
  }
}

/**
 * The first steward's space-creation fallback (issue #534). Lazily imported so
 * its any-sync/present-as-holder dependencies never weigh on the boot import
 * graph, and awaited by the caller only inside a `.catch` — a fallback failure
 * must never break session restore.
 */
async function runFirstStewardFallback(): Promise<void> {
  const { useSpaceFallback } = await import('src/composables/useSpaceFallback');
  const action = await useSpaceFallback().run();
  if (action.action === 'fallback') {
    console.log('[KERI Boot] Space-creation fallback:', action.result.outcome);
  }
}

/**
 * Backfill a blank SharedProfile name/email from the held Membership credential
 * (issue #903). Communities founded through the IDSS operator app before the
 * space-creation fallback carried the founder's name/email hold a SharedProfile
 * with an empty `displayName`, so the founder shows as "Unknown"; this fills it
 * from the credential they already hold. A name the member has set is left
 * alone. Lazily imported and best-effort — it never throws into boot.
 */
async function runProfileBackfill(): Promise<void> {
  const { useProfileBackfill } = await import('src/composables/useProfileBackfill');
  const action = await useProfileBackfill().run();
  if (action.action === 'filled') {
    console.log('[KERI Boot] SharedProfile name backfilled from Membership credential');
  } else if (action.action === 'none' && action.reason === 'write-failed') {
    console.warn('[KERI Boot] SharedProfile name backfill write was rejected — left for a later boot');
  }
}

async function restoreIdentity(
  identityStore: ReturnType<typeof useIdentityStore>,
  onboardingStore: ReturnType<typeof useOnboardingStore>
) {
  try {
    console.log('[KERI Boot] Attempting to restore identity session...');
    const result = await identityStore.restore();

    if (result.success && result.hasAID) {
      console.log('[KERI Boot] Session restored with AID, staying on splash for routing decision');
      // Stay on splash - SplashScreen will check credential and route appropriately

      // Re-sync backend identity if backend was restarted (non-blocking)
      ensureBackendIdentity(identityStore).catch((err) => {
        console.warn('[KERI Boot] Backend identity sync deferred:', err);
      });

      // Fetch user spaces and verify access in background (don't block navigation)
      // Guard: only call verifyCommunityAccess if joinCommunitySpace hasn't already set it true
      identityStore.fetchUserSpaces().then(() => {
        if (!identityStore.communityAccessVerified) {
          identityStore.verifyCommunityAccess();
        }
      });

      // The first steward's space-creation fallback (issue #534). On a gateway
      // whose descriptor carries any-sync but names no space IDs, a wallet that
      // holds a steward credential creates the three spaces and records them at
      // the community's steward API; every other posture (no content layer, IDs
      // already recorded, or no steward credential) is a no-op. Best-effort and
      // non-blocking — it never throws into boot.
      runFirstStewardFallback()
        .catch((err) => {
          console.warn('[KERI Boot] Space-creation fallback deferred:', err);
        })
        .finally(() => {
          // After the fallback settles (part 1 seeds a named profile for new
          // communities), backfill any still-blank SharedProfile name from the
          // held Membership credential — the retroactive fix for communities
          // founded before part 1 (#903). Best-effort; never breaks boot.
          runProfileBackfill().catch((err) => {
            console.warn('[KERI Boot] Profile backfill deferred:', err);
          });
        });
    } else if (result.success) {
      console.log('[KERI Boot] Session restored but no AID found');
    } else if (result.error) {
      console.warn('[KERI Boot] Failed to restore session:', result.error);
      onboardingStore.setInitializationError(result.error);
      // Only clear passcode for auth failures — not transient network errors
      const isAuthError = result.error.includes('401') || result.error.includes('Unauthorized')
        || result.error.includes('404') || result.error.includes('agent not found');
      if (isAuthError) {
        await secureStorage.removeItem('matou_passcode');
      }
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error during restore';
    console.warn('[KERI Boot] Error restoring session:', err);
    onboardingStore.setInitializationError(errorMessage);
    // Only clear passcode for auth failures — not transient errors (e.g. KERIA not yet ready)
    const isAuthError = errorMessage.includes('401') || errorMessage.includes('Unauthorized')
      || errorMessage.includes('404') || errorMessage.includes('agent not found');
    if (isAuthError) {
      await secureStorage.removeItem('matou_passcode');
    }
  } finally {
    onboardingStore.setAppState('ready');
    identityStore.setInitialized();
  }
}

/**
 * Run the full app initialization sequence: resolve the backend URL/token
 * (which on mobile boots the embedded Go backend), load client + org config,
 * and kick off session restore. Extracted from the boot handler so the splash
 * "Try Again" action can re-run it after a failed attempt.
 *
 * A backend-start failure is caught and surfaced as an initialization error
 * (the same "Connection Error — Try Again" splash the config-server failure
 * uses) instead of throwing out of boot and leaving a blank WebView.
 */
export async function initializeApp(): Promise<void> {
  const identityStore = useIdentityStore();
  const onboardingStore = useOnboardingStore();
  const appStore = useAppStore();
  const keriClient = useKERIClient();

  // Clear any error left over from a previous attempt (retry re-enters here).
  onboardingStore.setInitializationError(null);

  // Step 0a: Resolve backend URL (Electron dynamic port via IPC) and the
  // per-launch API token, then install the fetch wrapper that attaches the
  // token to all backend requests (backend TokenGuard rejects unauthenticated
  // mutations). Must run before any API call.
  //
  // On mobile the first backend call boots the embedded Go backend
  // (Mobile.start); if that fails (e.g. no network path to the any-sync
  // coordinator) surface the retry splash rather than throwing out of boot
  // and leaving a blank screen. The native token stays null and the JS memo
  // does not cache failures, so a later retry genuinely re-attempts the start.
  try {
    await initBackendUrl();
    await initApiToken();
    installBackendAuth();
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : 'Backend failed to start';
    console.error('[KERI Boot] Backend start failed:', err);
    onboardingStore.setInitializationError(errorMessage);
    onboardingStore.setAppState('ready');
    identityStore.setInitialized();
    return;
  }

  // Step 0b: Initialize client config from config server
  // This fetches KERIA URLs, witness OOBIs, and anysync config
  console.log('[KERI Boot] Initializing client config...');
  try {
    const clientCfg = await initKeriConfig();
    console.log(`[KERI Boot] Client config loaded (mode: ${clientCfg.mode})`);
  } catch (err) {
    console.warn('[KERI Boot] Failed to fetch client config, using defaults:', err);
  }

  // Step 1: Fetch org config from server (with localStorage fallback)
  console.log('[KERI Boot] Fetching organization config...');
  await appStore.loadOrgConfig();

  // Handle different config states
  if (appStore.hasConfigError) {
    // Server unreachable AND no cached config - show error
    console.error('[KERI Boot] Cannot reach config server and no cached config');
    onboardingStore.setInitializationError(appStore.configError || 'Cannot connect to config server');
    onboardingStore.setAppState('ready');
    identityStore.setInitialized();
    return;
  }

  if (appStore.isBackendProvisioning) {
    // IDSS backend whose org identity is not yet published (roster still being
    // written, or /api/config momentarily 404'd). An IDSS-backed app never
    // founds — it can only join (ADR 0226 decision 3) — so surface a "being set
    // up by its stewards" message and land on welcome/join, never /setup.
    console.log('[KERI Boot] IDSS backend still provisioning; org identity not yet available');
    onboardingStore.setInitializationError(
      'This community is being set up by its stewards — try again shortly.',
    );
    onboardingStore.setAppState('ready');
    identityStore.setInitialized();
    return;
  }

  if (appStore.needsSetup) {
    // Server reachable but not configured - navigation guard will redirect
    console.log('[KERI Boot] Org not configured, navigation guard will redirect to setup');
    onboardingStore.setAppState('ready');
    identityStore.setInitialized();
    return;
  }

  // Config is available (from server or cache)
  console.log('[KERI Boot] Org config loaded:', appStore.orgName);

  // Update KERI client with org AID from config
  if (appStore.orgAid) {
    keriClient.setOrgAID(appStore.orgAid);
  }

  // Step 2: Check for saved user session
  const savedPasscode = await secureStorage.getItem('matou_passcode');

  if (!savedPasscode) {
    console.log('[KERI Boot] No saved session found');
    onboardingStore.setAppState('ready');
    identityStore.setInitialized();
    return;
  }

  // Set checking state and start restore WITHOUT awaiting
  // This allows Vue to mount and show loading state while restore runs
  onboardingStore.setAppState('checking');

  // Start restore asynchronously - Vue will mount and observe state changes
  restoreIdentity(identityStore, onboardingStore);
}

export default boot(async ({ router }) => {
  const identityStore = useIdentityStore();
  const appStore = useAppStore();

  // Add navigation guard to handle setup redirect and dashboard access.
  // Registered once here (not inside initializeApp) so the splash retry can
  // re-run initialization without stacking duplicate guards.
  router.beforeEach(async (to, _from, next) => {
    // An IDSS-backed app never founds — it can only join (ADR 0226 decision 3).
    // The first-admin setup flow must never render on an IDSS backend, even if
    // reached directly; send it home (welcome/join).
    if (appStore.isIdssBackend && to.path === '/setup') {
      console.log('[KERI Boot] IDSS backend never founds; refusing /setup');
      next('/');
      return;
    }

    // If org needs setup and we're not already on setup page, redirect
    if (appStore.needsSetup && to.path !== '/setup') {
      console.log('[KERI Boot] Redirecting to setup (org not configured)');
      next('/setup');
      return;
    }

    // If org is configured and we're on setup page, redirect to home
    if (appStore.isConfigured && to.path === '/setup') {
      console.log('[KERI Boot] Org already configured, redirecting to home');
      next('/');
      return;
    }

    // Block dashboard access without verified community space access
    if (to.path.startsWith('/dashboard')) {
      if (!identityStore.hasIdentity) {
        next('/');
        return;
      }

      if (identityStore.communityAccessVerified) {
        next();
        return;
      }

      // Try to verify — fetchUserSpaces may take time, and joinCommunitySpace
      // may have set communityAccessVerified=true while we were fetching
      if (!identityStore.spacesLoaded) {
        await identityStore.fetchUserSpaces();
      }

      // Re-check: joinCommunitySpace may have set it true while we were fetching
      if (identityStore.communityAccessVerified) {
        next();
        return;
      }

      if (!identityStore.communitySpaceId) {
        next('/');
        return;
      }

      const hasAccess = await identityStore.verifyCommunityAccess();
      if (!hasAccess) {
        next('/');
        return;
      }
    }

    next();
  });

  // Run the initialization sequence (backend start, config load, session
  // restore). A backend-start failure inside is caught and surfaced as the
  // retry splash rather than escaping boot.
  await initializeApp();
});
