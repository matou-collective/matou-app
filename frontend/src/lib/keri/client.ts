/**
 * Real KERI Client using signify-ts
 * Connects to KERIA agent for AID management
 */
import { SignifyClient, Tier, randomPasscode, ready, Salter } from 'signify-ts';
import { mnemonicToSeedSync, mnemonicToEntropy, entropyToMnemonic, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { fetchClientConfig, type ClientConfig } from '../clientConfig';
import { waitForEvent } from 'src/composables/useBackendEvents';
import { BACKEND_URL, authHeaders } from 'src/lib/api/client';
import { secureStorage } from 'src/lib/secureStorage';
import {
  AGENT_AID_STORAGE_KEY,
  AGENT_REBOOT_MARKER_KEY,
  classifyAgentConnect,
  parseAgentRebootMarker,
  type AgentRebootRecord,
} from 'src/lib/agentLifecycle';
import { extractWitnessAids, witnessOobiBases } from 'src/lib/keri/witnessAssignment';
import { parseCesrStream, filterKelMessages, mergeKelMessages } from 'src/lib/keri/cesr';
import { selectGroupKelPushTargets } from 'src/lib/keri/groupKelPush';
import { syncGroup, type GroupSyncDeps } from 'src/lib/keri/steward/groupSync';
import { ensureOrgRegistry, type AdoptionDeps } from 'src/lib/keri/steward/registryAdoption';
import { NotJoined, RotationCancelled } from 'src/lib/keri/steward/errors';
import type { SentLedger } from 'src/lib/keri/steward/replicate';

export interface AIDInfo {
  prefix: string; // The AID string (e.g., "EAbcd...")
  name: string;
  state: unknown;
}

export interface CredentialInfo {
  said: string;
  schema: string;
  issuer: string;
  issuee: string;
  status: string;
}

// Cached client config (fetched once at startup)
let clientConfig: ClientConfig | null = null;

/**
 * Initialize client configuration from config server
 * Should be called early in app startup (e.g., in boot/keri.ts)
 */
export async function initKeriConfig(): Promise<ClientConfig> {
  if (!clientConfig) {
    clientConfig = await fetchClientConfig();
  }
  return clientConfig;
}

/**
 * Get KERIA URLs from cached config or defaults
 */
function getKeriaUrls() {
  // Bases are joined with `/path` everywhere downstream (signify-ts does
  // `url + path`), so a trailing slash — likelier now that bases can carry a
  // reverse-proxy prefix like https://host/keria/admin/ — is stripped once here.
  const base = (u: string | undefined, fallback: string) => (u || fallback).replace(/\/+$/, '');
  // A 1.1 IDSS descriptor carries no `keri` block (ADR 0226), so guard it and
  // fall back to the localhost defaults rather than dereferencing undefined.
  const cesrFetchUrl = base(clientConfig?.keri?.cesr_url, 'http://localhost:3902');
  return {
    adminUrl: base(clientConfig?.keri?.admin_url, 'http://localhost:3901'),
    bootUrl: base(clientConfig?.keri?.boot_url, 'http://localhost:3903'),
    // OOBI base: URLs built from this are resolved by KERIA server-side, so
    // when the backend loopback-proxies the KERI endpoints for the WebView
    // (#368) this must stay the public base, not the phone-local proxy.
    cesrUrl: base(clientConfig?.keri?.cesr_public_url, cesrFetchUrl),
    // Direct-fetch base (KEL-push streams): the proxied URL on Capacitor.
    cesrFetchUrl,
  };
}

/**
 * KERI client wrapper using signify-ts
 * Keys never leave device - this is a core security principle
 */
export class KERIClient {
  private client: SignifyClient | null = null;
  private connected = false;
  private identifierCache = new Map<string, string>();
  // Set when this device detects its agent was re-created (agent AID changed
  // since last connect) — consumers surface it and repair via
  // republishAgentEndRole(); persisted so a restart can't lose it.
  private pendingAgentReboot: AgentRebootRecord | null = null;

  // KERIA endpoints - fetched from config server
  private get keriaUrl(): string {
    return getKeriaUrls().adminUrl;
  }
  private get keriaBootUrl(): string {
    return getKeriaUrls().bootUrl;
  }
  private get cesrUrl(): string {
    return getKeriaUrls().cesrUrl;
  }
  // CESR base for fetches made by the WebView itself (not OOBI building).
  private get cesrFetchUrl(): string {
    return getKeriaUrls().cesrFetchUrl;
  }
  // Docker internal CESR URL — KERIA resolves OOBIs from inside Docker,
  // so localhost URLs must be converted to the container hostname.
  // Only applies when cesrUrl targets localhost (local Docker setup).
  private readonly dockerCesrUrl = 'http://keria:3902';

  /**
   * Create a standalone SignifyClient for a separate KERIA agent.
   * Does NOT touch the singleton useKERIClient() instance.
   * Used by admin to operate on an invitee's agent while staying connected to their own.
   * @param bran - The passcode (21-character base64 string) for the new agent
   * @returns A connected SignifyClient instance
   */
  static async createEphemeralClient(bran: string): Promise<SignifyClient> {
    const urls = getKeriaUrls();
    const keriaUrl = urls.adminUrl;
    const bootUrl = urls.bootUrl;

    await ready();
    const client = new SignifyClient(keriaUrl, bran, Tier.low, bootUrl);

    try {
      await client.connect();
      console.log('[KERIClient] Ephemeral client connected to existing agent');
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      if (errorMsg.includes('agent does not exist')) {
        // Booting creates a NEW agent AID for this bran — if this bran had an
        // agent before, its previously shared agent-form OOBIs are now dead.
        console.warn('[KERIClient] Ephemeral agent not found for this passcode — booting a NEW agent (new agent AID)...');
        await client.boot();
        await client.connect();
        console.log(`[KERIClient] Ephemeral agent booted and connected (agent AID: ${client.agent?.pre ?? 'unknown'})`);
      } else {
        throw err;
      }
    }

    // Resolve witness OOBIs from KERIA config
    try {
      const config = await client.config().get();
      if (config.iurls && Array.isArray(config.iurls) && config.iurls.length > 0) {
        console.log(`[KERIClient] Resolving ${config.iurls.length} witness OOBIs for ephemeral client...`);
        let resolved = 0;
        let failed = 0;
        for (let i = 0; i < config.iurls.length; i++) {
          let iurl = config.iurls[i];
          try {
            if (iurl.endsWith('/controller')) {
              iurl = iurl.replace('/controller', '');
            }
            const alias = `wit${i}`;
            console.log(`[KERIClient] Ephemeral: resolving witness OOBI ${alias}: ${iurl}`);
            const op = await client.oobis().resolve(iurl, alias);
            await client.operations().wait(op, { signal: AbortSignal.timeout(30000) });
            console.log(`[KERIClient] Ephemeral: resolved ${alias}`);
            resolved++;
          } catch (resolveErr) {
            failed++;
            console.warn(`[KERIClient] Ephemeral: FAILED to resolve witness OOBI ${iurl}:`, resolveErr);
          }
        }
        console.log(`[KERIClient] Ephemeral witness OOBI resolution: ${resolved} resolved, ${failed} failed`);
      }
    } catch (configErr) {
      console.warn('[KERIClient] Could not fetch KERIA config for ephemeral client:', configErr);
    }

    return client;
  }

  /**
   * Initialize and connect to KERIA agent
   * For new users, this will boot (create) the agent first
   * For returning users, it will connect to the existing agent
   * @param bran - The passcode (21-character base64 string)
   */
  async initialize(bran: string): Promise<void> {
    await ready();
    this.client = new SignifyClient(this.keriaUrl, bran, Tier.low, this.keriaBootUrl);

    let booted = false;
    try {
      // Try to connect to existing agent
      console.log('[KERIClient] Attempting to connect to existing agent...');
      await this.client.connect();
      console.log('[KERIClient] Connected to existing KERIA agent');
    } catch (err) {
      // If agent doesn't exist, boot (create) it first
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.log('[KERIClient] Connect error:', errorMsg);
      if (errorMsg.includes('agent does not exist')) {
        // Boot creates a NEW agent AID. For a first-ever connection that is
        // normal onboarding; for an existing identity it means every
        // previously shared agent-form OOBI just went stale (Andrew Weaver
        // incident) — recordAgentLifecycle() below tells the two apart.
        console.warn('[KERIClient] Agent not found for this passcode — booting a NEW agent (new agent AID)...');
        try {
          await this.client.boot();
          console.log('[KERIClient] Boot completed successfully');
        } catch (bootErr) {
          console.error('[KERIClient] Boot failed:', bootErr);
          throw bootErr;
        }
        booted = true;
        console.log('[KERIClient] Attempting to connect after boot...');
        await this.client.connect();
        console.log('[KERIClient] Booted and connected to new KERIA agent');
      } else {
        throw err;
      }
    }

    this.connected = true;
    this.patchClientFetch();
    console.log('[KERIClient] Connection established');

    // Detect agent re-creation (never let bookkeeping break the connection)
    try {
      await this.recordAgentLifecycle(booted);
    } catch (lifecycleErr) {
      console.warn('[KERIClient] Agent lifecycle bookkeeping failed:', lifecycleErr);
    }

    // Get KERIA config and resolve witness iurls if present
    try {
      const config = await this.client.config().get();
      console.log('[KERIClient] KERIA config:', JSON.stringify(config));

      // Resolve witness OOBIs from iurls (needed for witness-backed AIDs)
      // IMPORTANT: Remove /controller suffix to get full OOBI with endpoint data
      // The /controller suffix only returns key state, not the endpoint URLs that KERIA needs
      if (config.iurls && Array.isArray(config.iurls) && config.iurls.length > 0) {
        console.log(`[KERIClient] Resolving ${config.iurls.length} witness OOBIs from config...`);
        for (let i = 0; i < config.iurls.length; i++) {
          let iurl = config.iurls[i];
          try {
            // Remove /controller suffix if present - we need the full OOBI with endpoints
            // signify-ts tests use /oobi/{AID} without /controller to get endpoint data
            if (iurl.endsWith('/controller')) {
              iurl = iurl.replace('/controller', '');
              console.log(`[KERIClient] Stripped /controller suffix for endpoint resolution`);
            }
            // Extract witness AID from iurl for alias (e.g., "wit0", "wit1", etc.)
            const alias = `wit${i}`;
            console.log(`[KERIClient] Resolving witness OOBI: ${iurl} with alias: ${alias}`);
            const op = await this.client.oobis().resolve(iurl, alias);
            await this.client.operations().wait(op, { signal: AbortSignal.timeout(30000) });
            console.log(`[KERIClient] Resolved: ${iurl}`);
          } catch (resolveErr) {
            console.warn(`[KERIClient] Failed to resolve witness OOBI ${iurl}:`, resolveErr);
          }
        }
        console.log('[KERIClient] Witness OOBI resolution complete');
      }
    } catch (configErr) {
      console.warn('[KERIClient] Could not fetch KERIA config:', configErr);
    }
  }

  private async getWitnessAIDsFromConfig(): Promise<string[]> {
    if (!this.client) return [];
    try {
      const config = await this.client.config().get();
      if (config.iurls && Array.isArray(config.iurls)) {
        // iurls may also contain schema OOBIs — extractWitnessAids filters
        // to real (non-transferable) witness AIDs, otherwise inception fails
        // with "unknown witness <schema SAID>".
        return extractWitnessAids(config.iurls as string[]);
      }
    } catch (err) {
      console.warn('[KERIClient] Could not get witness AIDs from config:', err);
    }
    return [];
  }

  /**
   * Create a new AID (Autonomic Identifier)
   * @param name - Human-readable name for the AID
   * @param options - Optional configuration
   * @param options.useWitnesses - If true, create AID with witness backing (slower but enables message routing)
   * @returns The created AID info
   */
  async createAID(name: string, options?: { useWitnesses?: boolean }): Promise<AIDInfo> {
    if (!this.client) throw new Error('Not initialized');

    let result;
    if (options?.useWitnesses) {
      // Get witness AIDs dynamically from KERIA config iurls
      const wits = await this.getWitnessAIDsFromConfig();
      if (wits.length === 0) {
        throw new Error('[KERIClient] No witness AIDs found in KERIA config');
      }
      const toad = 1;
      console.log(`[KERIClient] Creating AID with witness backing (${wits.length} witness(es), toad=${toad})...`);
      result = await this.client.identifiers().create(name, { wits, toad });
    } else {
      // Create without witnesses (faster for development)
      console.log('[KERIClient] Creating AID (without witnesses for faster dev)...');
      result = await this.client.identifiers().create(name);
    }

    console.log('[KERIClient] Waiting for AID operation to complete...');
    const op = await result.op();
    console.log('[KERIClient] Operation:', JSON.stringify(op));
    // Witness-backed AIDs need longer timeout (3 minutes) for witness acknowledgments
    const timeout = 180000;
    try {
      await this.client.operations().wait(op, { signal: AbortSignal.timeout(timeout) });
      console.log('[KERIClient] AID operation completed');
    } catch (waitErr) {
      console.error('[KERIClient] AID operation wait failed:', waitErr);
      // Try to get operation status
      try {
        const opStatus = await this.client.operations().get(op.name);
        console.log('[KERIClient] Operation status:', JSON.stringify(opStatus));
      } catch (statusErr) {
        console.error('[KERIClient] Could not get operation status:', statusErr);
      }
      throw waitErr;
    }

    // CRITICAL FIX: Extract AID prefix from operation result, don't try get() with name
    // The operation result contains the prefix in response.i or metadata.pre
    const prefix = (result as any).response?.i || (op as any).metadata?.pre || (op as any).response?.i;

    if (!prefix) {
      console.warn('[KERIClient] No prefix in operation result, falling back to list()');
      // Fallback: list all AIDs and find by name
      const aids = await this.client.identifiers().list();
      const found = aids.aids.find((a: { name: string }) => a.name === name);
      if (!found) {
        throw new Error(`AID "${name}" not found after creation`);
      }
      console.log(`[KERIClient] Created AID: ${found.prefix} for name: ${name}`);

      // Cache the name→prefix mapping
      this.identifierCache.set(name, found.prefix);

      // Add end role using the prefix. Non-fatal here: the AID exists either
      // way, but without the end role it cannot receive messages.
      try {
        await this.addEndRoleForAID(found.prefix);
      } catch (endRoleErr) {
        console.warn(`[KERIClient] End role failed for new AID ${found.prefix} — it cannot receive messages until re-published:`, endRoleErr);
      }

      return {
        prefix: found.prefix,
        name: found.name,
        state: found.state,
      };
    }

    console.log(`[KERIClient] Created AID: ${prefix} for name: ${name}`);

    // Cache the name→prefix mapping
    this.identifierCache.set(name, prefix);

    // Get the full AID info using the prefix (not the name)
    let aid;
    try {
      aid = await this.client.identifiers().get(prefix);
    } catch (getErr) {
      console.warn(`[KERIClient] get(${prefix}) failed, trying list():`, getErr);
      const aids = await this.client.identifiers().list();
      const found = aids.aids.find((a: { prefix: string }) => a.prefix === prefix);
      if (!found) {
        throw new Error(`AID "${prefix}" not found after creation`);
      }
      aid = found;
    }

    // Add end role using the prefix, not the name. Non-fatal here: the AID
    // exists either way, but without the end role it cannot receive messages.
    try {
      await this.addEndRoleForAID(prefix);
    } catch (endRoleErr) {
      console.warn(`[KERIClient] End role failed for new AID ${prefix} — it cannot receive messages until re-published:`, endRoleErr);
    }

    return {
      prefix: aid.prefix,
      name: aid.name,
      state: aid.state,
    };
  }

  /**
   * Rotate a personal (non-group) AID by one step.
   *
   * Used during the multisig upgrade flow:
   *  - admin rotates between round 1 and round 2 so the next-key the
   *    group rotation commits to becomes the current signing key
   *  - member rotates after round 1 so admin can include member's new
   *    key state in the round-2 group rotation
   *
   * @param aidName - Local alias of the AID to rotate (NOT a group AID)
   * @returns The new sequence number after rotation
   */
  async rotatePersonalAid(aidName: string): Promise<string> {
    if (!this.client) throw new Error('Not initialized');
    await this.ensureConnected();
    const before = await this.client.identifiers().get(aidName);
    console.log(`[KERIClient] Rotating ${aidName} (sn=${before.state?.s})...`);

    const rot = await this.client.identifiers().rotate(aidName);
    const op = await rot.op();
    await this.client.operations().wait(op, { signal: AbortSignal.timeout(60000) });

    const after = await this.client.identifiers().get(aidName);
    const newSn = after.state?.s as string;
    console.log(`[KERIClient] Rotated ${aidName}: sn=${before.state?.s} -> sn=${newSn}`);
    return newSn;
  }

  /**
   * Poll until the given AID's KEL on this agent reaches a target sequence number.
   * Used by admin to wait for the promoted member's personal-hab rotation to
   * propagate before constructing round 2 of the multisig add.
   *
   * @param aidPrefix - Prefix of the AID to watch
   * @param targetSn - Sequence number to wait for (as a hex string, e.g. '1')
   * @param opts.timeoutMs - Total timeout (default 5 minutes)
   * @param opts.intervalMs - Poll interval (default 3 seconds)
   * @param opts.signal - Abort the wait (steward cancelled the rotation, #872).
   *   Throws RotationCancelled rather than timing out, so the caller can stop
   *   before round 2 commits and leave the group at its pre-round-2 key state.
   * @throws if timeout elapses before target sn is reached
   */
  async waitForMemberRotation(
    aidPrefix: string,
    targetSn: string,
    opts: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal } = {},
  ): Promise<void> {
    if (!this.client) throw new Error('Not initialized');
    const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
    const intervalMs = opts.intervalMs ?? 3000;
    const targetSnInt = parseInt(targetSn, 16);
    const deadline = Date.now() + timeoutMs;
    let lastSeen: string | undefined;
    const cancelled = () => {
      if (opts.signal?.aborted) {
        throw new RotationCancelled(
          `wait for ${aidPrefix.slice(0, 12)}... to reach sn=${targetSn} cancelled`,
        );
      }
    };

    while (Date.now() < deadline) {
      cancelled();
      try {
        await this.ensureConnected();
        const op = await this.client.keyStates().query(aidPrefix, targetSn, undefined);
        const res = await this.client.operations().wait(op, { signal: AbortSignal.timeout(intervalMs * 2) });
        const ks = res.response as { s?: string } | undefined;
        lastSeen = ks?.s;
        if (ks?.s !== undefined && parseInt(ks.s, 16) >= targetSnInt) {
          console.log(`[KERIClient] waitForMemberRotation: ${aidPrefix.slice(0, 12)}... reached sn=${ks.s}`);
          return;
        }
      } catch (err) {
        // keyStates().query throws while the KEL hasn't caught up yet — that's expected
        console.log(`[KERIClient] waitForMemberRotation: not yet (lastSeen=${lastSeen}, err=${err instanceof Error ? err.message : err})`);
      }
      cancelled();
      await new Promise(r => setTimeout(r, intervalMs));
    }
    cancelled();
    throw new Error(
      `Timed out waiting for ${aidPrefix.slice(0, 12)}... to reach sn=${targetSn} (last seen: ${lastSeen ?? 'none'})`,
    );
  }

  /**
   * Ask our agent to re-query an AID's key state from its witnesses.
   * De-escrow trigger: a credential issued from a (group) AID whose latest
   * anchoring event our agent hasn't seen sits in the Tevery/Verifier escrow
   * — pulling fresh, witness-receipted KEL unblocks it. Never throws.
   */
  async refreshKeyState(aidPrefix: string, timeoutMs = 15000): Promise<boolean> {
    if (!this.client) return false;
    try {
      const op = await this.client.keyStates().query(aidPrefix, undefined, undefined);
      await this.client.operations().wait(op, { signal: AbortSignal.timeout(timeoutMs) });
      console.log(`[KERIClient] Key state refreshed for ${aidPrefix.slice(0, 12)}...`);
      return true;
    } catch (err) {
      console.warn(`[KERIClient] Key state refresh failed for ${aidPrefix.slice(0, 12)}...:`, err instanceof Error ? err.message : err);
      return false;
    }
  }

  /**
   * Resolve an AID's KEL via each configured WITNESS's OOBI endpoint.
   * Two properties the agent-hosted bare OOBI can't guarantee: witnesses
   * always hold fully witness-receipted events (an unreceipted rot pushed
   * into our escrow stays stuck without them), and a witness URL is a NEW
   * OOBI record — KERIA's Oobiery dedupes re-resolution of an already-known
   * URL, so re-resolving the agent OOBI after the KEL advanced is a no-op.
   * Never throws; returns how many witnesses resolved.
   */
  async resolveViaWitnesses(aidPrefix: string, timeoutMs = 8000): Promise<number> {
    let resolved = 0;
    if (!this.client) return 0;
    try {
      // Witness URLs must come from KERIA's own config iurls: those are
      // docker-internal (http://witness-demo:5642/…) and reachable by KERIA,
      // which performs the fetch. The client-config witness URLs are
      // host-form (http://localhost:6642/…) — KERIA cannot reach those, so
      // resolving them fails with a connection error every time.
      const keriaConfig = await this.client.config().get();
      const iurls: string[] = Array.isArray(keriaConfig.iurls) ? keriaConfig.iurls : [];
      // Only the AID's own witnesses serve its KEL; the rest 404 and each
      // burns the full timeout. Use its backers when we already know its key
      // state (e.g. our own org group), else try every witness.
      let backers: string[] = [];
      try {
        const known = await this.client.keyStates().get(aidPrefix);
        const ks = Array.isArray(known) ? known[0] : known;
        backers = (ks as { b?: string[] } | undefined)?.b ?? [];
      } catch {
        // unknown AID — fall back to every witness
      }
      let bases = witnessOobiBases(iurls, backers);
      // Parallel: a serial pass at 15s/witness can take 90s — longer than
      // every caller's polling window. One witness serving the KEL is enough.
      const resolveAll = (list: string[]) => Promise.all(
        list.map((base) => this.resolveOOBIWithReason(`${base}/oobi/${aidPrefix}`, undefined, timeoutMs)),
      );
      let results = await resolveAll(bases);
      // If none of the known backers served it, our key state may predate a
      // witness rotation — try the remaining witnesses before giving up.
      if (!results.some((r) => r.ok)) {
        const rest = witnessOobiBases(iurls).filter((base) => !bases.includes(base));
        if (rest.length > 0) {
          results = [...results, ...(await resolveAll(rest))];
          bases = [...bases, ...rest];
        }
      }
      resolved = results.filter((r) => r.ok).length;
      // Report which base failed and why, plus the sn our local KEL reached
      // after the pull. Per-witness sn is not obtainable here: every witness
      // OOBI resolves into the SAME local key state, and KERIA merges to the
      // MAX sn seen, so a lagging witness can't lower the number a served one
      // already raised — the merged sn is the best signal available. The gate
      // that actually protects issuance, awaitGroupAnchorWitnessed(), waits on
      // KERIA's `group.<ixn SAID>` op, which completes only once every witness
      // has receipted the anchoring event.
      let mergedSn: string | undefined;
      try {
        const ksList = await this.client.keyStates().get(aidPrefix);
        const ks = Array.isArray(ksList) ? ksList[0] : ksList;
        mergedSn = (ks as { s?: string } | undefined)?.s;
      } catch {
        // best-effort diagnostic only
      }
      const perWitness = bases
        .map((base, i) => `${base}=${results[i]?.ok ? 'ok' : `fail(${results[i]?.reason ?? 'unknown'})`}`)
        .join(', ');
      console.log(
        `[KERIClient] Witness KEL resolve for ${aidPrefix.slice(0, 12)}...: ${resolved}/${bases.length} witnesses served it; ` +
        `local KEL now at sn=${mergedSn ?? 'unknown'} [${perWitness}]`,
      );
    } catch (err) {
      console.warn('[KERIClient] Witness KEL resolve failed:', err instanceof Error ? err.message : err);
    }
    return resolved;
  }

  /**
   * Wait until a GROUP AID's anchoring `ixn` has been receipted by every one
   * of its witnesses.
   *
   * For a multisig group hab, KERIA handles the ixn that anchors a registry
   * `vcp` or a credential `iss` as a SEPARATE long-running op named
   * `group.<ixn SAID>` (keria/app/aiding.py `interact`), completed by the
   * Counselor only after a receipt from EVERY witness has arrived
   * (keri/app/grouping.py, `len(wigs) == len(kever.wits)`). The `registry` and
   * `credential` ops the client normally waits on complete on the LOCAL anchor
   * (keria/app/credentialing.py — their `depends` link is never evaluated by
   * the Monitor), so "Credential issued" can be logged while no witness serves
   * the anchoring event yet. A recipient that pulls the issuer's KEL from those
   * witnesses then never sees the anchor and the credential sits in its
   * Tevery/Verifier escrow — issue #51's second-member join hang.
   *
   * NOTE: `keyStates().query(pre, sn)` is NOT a substitute — its op completes
   * when the querying agent's OWN kever reaches `sn` (keria/core/longrunning.py
   * `OpTypes.query`; keri/app/querying.py `SeqNoQuerier`), which for the
   * issuing agent is already true the moment the ixn is applied locally.
   *
   * @param ixnSaid - SAID of the anchoring interaction event
   * @param opts.timeoutMs - Total budget (default 2 minutes)
   * @param opts.pollMs - Poll interval (default 3s)
   * @param opts.label - Short context tag for logs/errors (e.g. 'issuance')
   * @throws if the witnesses have not all receipted the ixn within the budget
   */
  async awaitGroupAnchorWitnessed(
    ixnSaid: string,
    opts: { timeoutMs?: number; pollMs?: number; label?: string } = {},
  ): Promise<void> {
    if (!this.client) throw new Error('Not initialized');
    await this.ensureConnected();
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const pollMs = opts.pollMs ?? 3000;
    const tag = opts.label ? ` (${opts.label})` : '';
    const opName = `group.${ixnSaid}`;

    const deadline = Date.now() + timeoutMs;
    let attempt = 0;
    let lastError: string | undefined;
    while (Date.now() < deadline) {
      attempt++;
      try {
        const op = await this.client.operations().get(opName);
        if (op?.done) {
          const evt = op.response as { s?: string } | undefined;
          console.log(
            `[KERIClient] awaitGroupAnchorWitnessed${tag}: ${opName.slice(0, 18)}... receipted by all witnesses` +
            ` (sn=${evt?.s ?? '?'}) after ${attempt} poll(s)`,
          );
          return;
        }
        lastError = undefined;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      if (attempt === 1 || attempt % 5 === 0) {
        console.log(
          `[KERIClient] awaitGroupAnchorWitnessed${tag}: poll ${attempt} — ${opName.slice(0, 18)}... not yet receipted by all witnesses` +
          (lastError ? ` (${lastError})` : ''),
        );
      }
      await new Promise(r => setTimeout(r, pollMs));
    }
    throw new Error(
      `awaitGroupAnchorWitnessed${tag}: ${opName} not witness-receipted within ${Math.round(timeoutMs / 1000)}s` +
      (lastError ? ` (last error: ${lastError})` : '') +
      `. The group KEL anchoring event has not been receipted by every org witness, so a recipient could not validate a credential` +
      ` issued from it — refusing to grant. Retry once the org witnesses have caught up.`,
    );
  }

  /**
   * Recipient-side: pull another AID's KEL from ITS witnesses up to `sn`.
   *
   * `keyStates().query(pre, sn)` makes our agent send `qry logs` to the AID's
   * witnesses and completes once OUR local kever for that AID reaches `sn`
   * (keri/app/querying.py `SeqNoQuerier`). For an AID we do not control that
   * is a genuine "fetch from witnesses until I hold sn" — the right tool when a
   * grant references an anchoring event we have not seen yet. (The no-sn form
   * used by `refreshKeyState` is a `ksn` round-trip that needs the witness to
   * reach back to our agent, and is observed to time out env-wide.)
   *
   * @returns the local sn reached (hex), or null on timeout/error
   */
  async queryKeyStateToSn(aidPrefix: string, sn: string, timeoutMs = 20000): Promise<string | null> {
    if (!this.client) return null;
    try {
      const op = await this.client.keyStates().query(aidPrefix, sn, undefined);
      const res = await this.client.operations().wait(op, { signal: AbortSignal.timeout(timeoutMs) });
      const ks = res.response as { s?: string } | undefined;
      console.log(`[KERIClient] Key state of ${aidPrefix.slice(0, 12)}... pulled to sn=${ks?.s ?? '?'} (wanted ${sn})`);
      return ks?.s ?? null;
    } catch (err) {
      console.warn(`[KERIClient] Key state pull to sn=${sn} for ${aidPrefix.slice(0, 12)}... failed:`, err instanceof Error ? err.message : err);
      return null;
    }
  }

  /**
   * Push an AID's KEL directly into another agent's parser via the CESR
   * HTTP ingest, so the recipient never has to pull our OOBI to learn our
   * key state (the pull that never happened in the Andrew Weaver incident).
   *
   * Fetches the KEL as served by our own bare OOBI, splits it into
   * (event, attachment) pairs, and POSTs each KEL event to the CESR server
   * with `CESR-DESTINATION: <recipient member AID>` (the managed hab AID —
   * an agent AID 404s "unknown destination"). Best-effort: returns counts,
   * never throws.
   */
  async pushKelToAgent(
    aidPrefix: string,
    destinationAid: string,
  ): Promise<{ pushed: number; failed: number }> {
    // Fetched/POSTed directly from the WebView — use the fetchable base
    // (the loopback proxy on Capacitor), not the OOBI base (#368).
    const base = this.cesrFetchUrl.replace(/\/+$/, '');
    let pushed = 0;
    let failed = 0;
    try {
      // Two complementary sources, merged (dedup by event SAID):
      // - The bare-OOBI CESR stream: fully witness-RECEIPTED events, but for
      //   a group AID it may be served by another member's agent that lags
      //   the freshest events.
      // - Our own agent's /events endpoint (cloneEvtMsg): always current —
      //   includes an ixn anchored seconds ago — but its attachments can
      //   lack witness receipts for events another group member created,
      //   and a receipt-less rot sticks in the recipient's escrow.
      // KERI events serialize as compact JSON, so JSON.stringify(ked)
      // reproduces the exact raw bytes the 'v' size field promises.
      // Witness streams FIRST: for a group AID, the agent-served stream (and
      // /events) may both come from THIS member's DB, which lacks witness
      // receipts for events other members created — and a receipt-less rot
      // sticks in the recipient's partial-witness escrow for minutes. The
      // witnesses hold fully receipted copies and are browser-reachable
      // (CORS *). Non-witnessing witnesses just 404 and are skipped.
      const streamSources: string[] = [];
      try {
        const { fetchClientConfig } = await import('../clientConfig');
        const witnessUrls = (await fetchClientConfig()).witnesses?.urls ?? [];
        streamSources.push(...witnessUrls.map((u) => `${u.replace(/\/+$/, '')}/oobi/${aidPrefix}`));
      } catch {
        // No witness config — agent stream below still applies.
      }
      streamSources.push(`${base}/oobi/${aidPrefix}`);

      const streams = await Promise.all(streamSources.map(async (url) => {
        try {
          const resp = await fetch(url, { signal: AbortSignal.timeout(8000) });
          if (!resp.ok) return [];
          return filterKelMessages(parseCesrStream(await resp.text()));
        } catch {
          return [];
        }
      }));
      let streamMessages: Array<{ event: Record<string, any>; eventRaw: string; attachment: string }> = [];
      for (const s of streams) {
        streamMessages = mergeKelMessages(streamMessages, s);
      }

      let eventMessages: Array<{ event: Record<string, any>; eventRaw: string; attachment: string }> = [];
      if (this.client) {
        try {
          const events = await this.client.keyEvents().get(aidPrefix) as Array<{ ked: Record<string, any>; atc: string }>;
          eventMessages = events
            .filter(e => e?.ked)
            .map(e => ({ event: e.ked, eventRaw: JSON.stringify(e.ked), attachment: e.atc || '' }));
        } catch (evErr) {
          console.warn('[KERIClient] KEL push: /events fetch failed:', evErr instanceof Error ? evErr.message : evErr);
        }
      }

      const kelMessages = mergeKelMessages(streamMessages, eventMessages);

      if (kelMessages.length === 0) {
        console.warn(`[KERIClient] KEL push: no KEL events found for ${aidPrefix.slice(0, 12)}...`);
        return { pushed, failed };
      }

      for (const msg of kelMessages) {
        try {
          const postResp = await fetch(`${base}/`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/cesr+json',
              'CESR-ATTACHMENT': msg.attachment.replace(/[\r\n]+/g, ''),
              'CESR-DESTINATION': destinationAid,
            },
            body: msg.eventRaw,
            signal: AbortSignal.timeout(10000),
          });
          if (postResp.ok) {
            pushed++;
          } else {
            failed++;
            console.warn(`[KERIClient] KEL push: event ${msg.event.t}#${msg.event.s ?? '?'} rejected (${postResp.status})`);
          }
        } catch (postErr) {
          failed++;
          console.warn('[KERIClient] KEL push: event POST failed:', postErr instanceof Error ? postErr.message : postErr);
        }
      }
      console.log(`[KERIClient] KEL push ${aidPrefix.slice(0, 12)}... → ${destinationAid.slice(0, 12)}...: ${pushed} pushed, ${failed} failed`);
    } catch (err) {
      console.warn('[KERIClient] KEL push failed:', err instanceof Error ? err.message : err);
    }
    return { pushed, failed };
  }

  /** This steward's member AID (the group's local mhab). Throws NotJoined. */
  async groupMemberAid(groupPrefix: string): Promise<string> {
    if (!this.client) throw new Error('Not initialized');
    let mhab: string | undefined;
    try {
      const hab = await this.client.identifiers().get(groupPrefix) as { group?: { mhab?: { prefix?: string } } };
      mhab = hab.group?.mhab?.prefix;
    } catch { mhab = undefined; }
    if (!mhab) throw new NotJoined(`no local group identifier for ${groupPrefix.slice(0, 12)}`);
    return mhab;
  }

  /** Bring our agent to the witnesses' group sn, or throw GroupBehind / GroupDiverged. */
  async syncGroupFromWitnesses(groupPrefix: string): Promise<{ sn: number }> {
    if (!this.client) throw new Error('Not initialized');
    await this.ensureConnected();
    const client = this.client;
    const base = this.cesrFetchUrl.replace(/\/+$/, '');
    const memberAid = await this.groupMemberAid(groupPrefix);
    const localSn = async (g: string): Promise<number> => {
      const hab = await client.identifiers().get(g) as { state?: { s?: string } };
      return parseInt(hab.state?.s ?? '0', 16);
    };
    // A group with no witnesses has nothing to sync against (and can't have a
    // second steward) — skip rather than refuse.
    const own = await client.identifiers().get(groupPrefix) as { state?: { b?: string[] } };
    if (!own.state?.b?.length) {
      console.log(`[KERIClient] group ${groupPrefix.slice(0, 12)}... has no witnesses; skipping witness sync`);
      return { sn: await localSn(groupPrefix) };
    }
    const deps: GroupSyncDeps = {
      witnessUrls: async () => {
        const { fetchClientConfig } = await import('../clientConfig');
        return (await fetchClientConfig()).witnesses?.urls ?? [];
      },
      fetchText: async (url) => {
        try {
          const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
          return r.ok ? await r.text() : null;
        } catch { return null; }
      },
      pushEvent: async (msg, destination) => {
        const r = await fetch(`${base}/`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/cesr+json',
            'CESR-ATTACHMENT': msg.attachment.replace(/[\r\n]+/g, ''),
            'CESR-DESTINATION': destination,
          },
          body: msg.eventRaw,
          signal: AbortSignal.timeout(10000),
        });
        return r.ok; // 204 is not proof of acceptance — syncGroup re-reads sn
      },
      localGroupSn: localSn,
      localEventSaid: async (g, sn) => {
        try {
          const events = await client.keyEvents().get(g) as Array<{ ked?: { s?: string; d?: string } }>;
          const hit = events.find((e) => typeof e?.ked?.s === 'string' && parseInt(e.ked.s, 16) === sn);
          return hit?.ked?.d ?? null;
        } catch (err) {
          console.warn(`[KERIClient] group sync: could not read our event at sn=${sn}:`, err instanceof Error ? err.message : err);
          return null;
        }
      },
    };
    const res = await syncGroup(groupPrefix, memberAid, deps);
    console.log(`[KERIClient] group ${groupPrefix.slice(0, 12)}... synced to witnesses at sn=${res.sn}`);
    return res;
  }

  /** Make sure our agent can issue into the org registry (adopting it if needed). */
  async ensureOrgRegistryAdopted(groupPrefix: string, regk: string): Promise<'present' | 'adopted'> {
    // Single-flight per (group, regk): concurrent callers share one adoption.
    const key = `${groupPrefix}:${regk}`;
    const inflight = this.registryAdoptions.get(key);
    if (inflight) return inflight;
    const p = this.adoptOrgRegistry(groupPrefix, regk).finally(() => this.registryAdoptions.delete(key));
    this.registryAdoptions.set(key, p);
    return p;
  }

  private registryAdoptions = new Map<string, Promise<'present' | 'adopted'>>();

  private async adoptOrgRegistry(groupPrefix: string, regk: string): Promise<'present' | 'adopted'> {
    if (!this.client) throw new Error('Not initialized');
    const client = this.client;
    const deps: AdoptionDeps = {
      listRegistries: async (g) => ((await client.registries().list(g)) as Array<{ regk: string }>).map((r) => r.regk),
      heldCredentialSaids: async (r) => {
        type Held = Array<{ sad: { d: string; ri?: string } }>;
        let creds: Held;
        try {
          creds = await client.credentials().list({ filter: { '-ri': r }, limit: 100 }) as Held;
        } catch {
          // KERIA 0.4.0 may reject the -ri filter key: list everything instead.
          creds = await client.credentials().list({ limit: 100 }) as Held;
        }
        // Always filter here too: KERIA 0.4.0 may silently ignore an unknown
        // filter key and return unrelated credentials.
        return creds.filter((c) => c.sad.ri === r).map((c) => c.sad.d);
      },
      exportCredential: (said) => this.exportCredential(said),
      createFromEvents: async (vcp, anc, sigs, name) => {
        const hab = await client.identifiers().get(groupPrefix);
        const res = await client.registries().createFromEvents(hab, groupPrefix, name, vcp, anc, sigs) as unknown as Response;
        if (res && typeof res.ok === 'boolean' && !res.ok) throw new Error(`createFromEvents HTTP ${res.status}`);
      },
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    };
    const out = await ensureOrgRegistry(groupPrefix, regk, deps);
    if (out === 'adopted') console.log(`[KERIClient] adopted org registry ${regk.slice(0, 12)}...`);
    return out;
  }

  /** Personal AIDs of every OTHER current signer of the group. */
  async otherGroupSigners(groupPrefix: string): Promise<string[]> {
    const me = await this.groupMemberAid(groupPrefix);
    const signers = await this.currentGroupSigners(groupPrefix, [me]);
    return signers.map((s) => s.aid).filter((a) => a !== me);
  }

  /** CESR export of a held credential: its KELs, TEL and ACDC. */
  async exportCredential(said: string): Promise<string> {
    if (!this.client) throw new Error('Not initialized');
    return await this.client.credentials().get(said, true) as unknown as string;
  }

  /** Our group-member signature(s) over an event's exact raw text. */
  async signAsGroupMember(groupPrefix: string, raw: string): Promise<string[]> {
    if (!this.client) throw new Error('Not initialized');
    const signify = await import('signify-ts');
    const hab = await this.client.identifiers().get(groupPrefix);
    const keeper = this.client.manager!.get(hab);
    return (await keeper.sign(signify.b(raw))) as unknown as string[];
  }

  /**
   * Sign a door-bound UTF-8 message with the community GROUP AID's current
   * member key (steward door, #867). Resolves the FULL group HabState via
   * identifiers().get() — a identifiers().list() SUMMARY carries no `group`
   * keeper block, so manager.get() on it throws 'No algo specified' and can
   * never build the group keeper (that is why the personal-AID `getSigner`
   * cannot sign for a group AID). Signs NON-indexed (Cigar, code "0B") — the
   * same single-qb64 shape the sign-in and spaces doors post — so the gateway
   * verifies it against the group AID's current signing keys (the standing check
   * is key-state only: a current signer is a steward).
   */
  async signGroupMemberChallenge(groupPrefix: string, message: string): Promise<string> {
    if (!this.client) throw new Error('Not initialized');
    await this.ensureConnected();
    const signify = await import('signify-ts');
    const hab = await this.client.identifiers().get(groupPrefix);
    const keeper = this.client.manager!.get(hab);
    // indexed=false → Cigar[], mirroring signChallenge for a personal AID.
    const sigs = await keeper.sign(signify.b(message), false);
    const first = Array.isArray(sigs) ? sigs[0] : undefined;
    const qb64 =
      typeof first === 'string' ? first : (first as { qb64?: string } | undefined)?.qb64;
    if (!qb64) throw new Error('Failed to produce group-member door signature');
    return qb64;
  }

  /** Group signing keys, latest establishment sn, and our member's current key. */
  async groupKeyState(groupPrefix: string): Promise<{ k: string[]; latestEstSn: number; memberKey: string }> {
    if (!this.client) throw new Error('Not initialized');
    const hab = await this.client.identifiers().get(groupPrefix) as {
      state?: { k?: string[]; ee?: { s?: string } };
      group?: { mhab?: { state?: { k?: string[] } } };
    };
    // An empty memberKey would make cosignPolicy think we are not keys[0] and
    // let keys[0] post an unsigned replay into an escrow it never leaves.
    const memberKey = hab.group?.mhab?.state?.k?.[0];
    if (!memberKey) throw new NotJoined(`no member key for group ${groupPrefix.slice(0, 12)}`);
    return {
      k: hab.state?.k ?? [],
      latestEstSn: parseInt(hab.state?.ee?.s ?? '0', 16),
      memberKey,
    };
  }

  /**
   * Send our act on credSaid to the other signers over /multisig/iss|rev.
   * Best-effort per recipient; returns the recipients the exn was delivered to.
   */
  async sendOrgAct(groupPrefix: string, credSaid: string, kind: 'iss' | 'rev', recipients?: string[]): Promise<string[]> {
    if (!this.client) throw new Error('Not initialized');
    const { telBundle } = await import('src/lib/keri/steward/sigs');
    const { actEmbedParts } = await import('src/lib/keri/steward/replicate');
    const signify = await import('signify-ts');
    const targets = recipients ?? await this.otherGroupSigners(groupPrefix);
    if (targets.length === 0) return [];
    const parts = actEmbedParts(telBundle(await this.exportCredential(credSaid), credSaid), kind);
    const embeds: Record<string, [InstanceType<typeof signify.Serder>, string]> = {};
    for (const [k, p] of Object.entries(parts)) embeds[k] = [new signify.Serder(p.sad as never), p.atc];
    const hab = await this.client.identifiers().get(groupPrefix) as { group?: { mhab?: Record<string, unknown> } };
    const mhab = hab.group?.mhab;
    if (!mhab) {
      console.warn(`[KERIClient] /multisig/${kind}: no local member for group ${groupPrefix.slice(0, 12)}...; nothing sent`);
      return [];
    }
    const sent: string[] = [];
    for (const to of targets) {
      try {
        await this.client.exchanges().send(String(mhab.name ?? mhab.prefix), groupPrefix, mhab as never,
          `/multisig/${kind}`, { gid: groupPrefix }, embeds as never, [to]);
        sent.push(to);
      } catch (err) {
        console.warn(`[KERIClient] /multisig/${kind} for ${credSaid.slice(0, 12)}... to ${to.slice(0, 12)}... failed:`, err);
      }
    }
    console.log(`[KERIClient] /multisig/${kind} for ${credSaid.slice(0, 12)}... sent to ${sent.length}/${targets.length} steward(s)`);
    return sent;
  }

  /** Apply a peer's act to our agent (spec §3.4). */
  async replayOrgAct(input: import('src/lib/keri/steward/replay').ReplayInput, groupPrefix: string) {
    if (!this.client) throw new Error('Not initialized');
    const client = this.client;
    const { replayAct } = await import('src/lib/keri/steward/replay');
    const { statusOf } = await import('src/lib/keri/steward/replicate');
    const keeperParams = async () => {
      const hab = await client.identifiers().get(groupPrefix);
      const k = client.manager!.get(hab);
      return { [k.algo]: k.params() };
    };
    return replayAct(input, {
      credentialState: async (ri, said) => {
        try {
          const st = await client.credentials().state(ri, said) as { et?: string };
          return st.et === 'rev' || st.et === 'brv' ? 'rev' : st.et ? 'iss' : null;
        } catch { return null; }
      },
      ownSigs: (raw) => this.signAsGroupMember(groupPrefix, raw),
      postIss: async (body) => statusOf(client.fetch(`/identifiers/${groupPrefix}/credentials`, 'POST', { ...body, ...(await keeperParams()) })),
      deleteRev: async (said, body) => statusOf(client.fetch(`/identifiers/${groupPrefix}/credentials/${said}`, 'DELETE', { ...body, ...(await keeperParams()) })),
      sync: async () => { await this.syncGroupFromWitnesses(groupPrefix); },
      keyState: () => this.groupKeyState(groupPrefix),
    });
  }

  /** Send the other signers any org-registry credential we hold they have not been sent (spec §3.5). */
  async pushOrgHistory(groupPrefix: string, registry: string): Promise<number> {
    if (!this.client) throw new Error('Not initialized');
    const { planHistoryPush } = await import('src/lib/keri/steward/replicate');
    const ledger = await this.readSentLedger(groupPrefix);
    // Generous limit (the default is 25); the filter below is authoritative.
    const creds = await this.client.credentials().list({ limit: 200 }) as Array<{ sad: { d: string; ri?: string; i?: string }; status?: { et?: string } }>;
    const held = creds
      .filter((c) => c.sad.ri === registry && c.sad.i === groupPrefix)
      .map((c) => ({ said: c.sad.d, revoked: c.status?.et === 'rev' || c.status?.et === 'brv' }));
    const plan = planHistoryPush(held, await this.otherGroupSigners(groupPrefix), ledger);
    let delivered = 0;
    for (const step of plan) {
      try {
        // Only a delivered act is recorded, so an unreachable peer is re-served next time.
        const sent = await this.sendOrgAct(groupPrefix, step.said, step.kind, [step.peer]);
        if (!sent.includes(step.peer)) continue;
        (ledger[step.peer] ??= {})[step.said] = step.kind;
        await this.writeSentLedger(groupPrefix, ledger);
        delivered++;
      } catch (err) {
        console.warn(`[KERIClient] org history: ${step.kind} ${step.said.slice(0, 12)}... to ${step.peer.slice(0, 12)}... failed:`, err);
      }
    }
    if (plan.length) console.log(`[KERIClient] org history: ${delivered}/${plan.length} act(s) pushed to peer stewards`);
    return delivered;
  }

  /** The per-group ledger of acts delivered to each peer; corrupt → empty. */
  private async readSentLedger(groupPrefix: string): Promise<SentLedger> {
    try {
      const parsed: unknown = JSON.parse((await secureStorage.getItem(`matou_org_acts_sent:${groupPrefix}`)) || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as SentLedger;
      console.warn('[KERIClient] org history ledger is not an object; starting afresh');
    } catch (err) {
      console.warn('[KERIClient] org history ledger unreadable; starting afresh:', err);
    }
    return {};
  }

  private async writeSentLedger(groupPrefix: string, ledger: SentLedger): Promise<void> {
    await secureStorage.setItem(`matou_org_acts_sent:${groupPrefix}`, JSON.stringify(ledger));
  }

  /**
   * Replicate our own org act to the other signers right after anchoring it,
   * recording ONLY the peers it was delivered to so pushOrgHistory neither
   * resends a delivered act nor skips an undelivered one. Never throws.
   */
  private async sendOrgActRecorded(groupPrefix: string, said: string, kind: 'iss' | 'rev'): Promise<void> {
    try {
      const peers = await this.otherGroupSigners(groupPrefix);
      const sent = await this.sendOrgAct(groupPrefix, said, kind, peers);
      if (sent.length === 0) return;
      const ledger = await this.readSentLedger(groupPrefix);
      for (const p of sent) (ledger[p] ??= {})[said] = kind;
      await this.writeSentLedger(groupPrefix, ledger);
    } catch (err) {
      console.warn('[KERIClient] org act replication failed (history push will retry):', err);
    }
  }

  /**
   * After a group-AID member anchors a group `ixn` (registry `vcp` or
   * credential `iss`), proactively push the freshly-advanced group KEL to
   * every OTHER signing member's agent (issue #63).
   *
   * With kt=1 no `/multisig/ixn` co-sign round runs, so a member's agent never
   * otherwise learns another member's group ixn. Without this push, the next
   * member to issue from the same group AID re-anchors at the sequence number
   * the first member already used → the group KEL forks, agents that saw the
   * first event treat the second as duplicitous, and the second issuance's
   * credential escrows forever ("Missing anchor" / "not in Tevers").
   *
   * Recipients are the group's other current signers (otherGroupSigners),
   * falling back to the org config `admins` minus the acting member (the
   * group's local `mhab`) and the group AID itself if the signer lookup fails. The push destination is each member's managed personal AID (an
   * agent AID 404s "unknown destination"). Best-effort and fire-and-forget:
   * a failed or partial push logs a warning but never blocks or fails the
   * issuing operation. Mirrors the pre-grant recipient push used above.
   */
  private async pushGroupKelToOtherMembers(
    groupAidPrefix: string,
    actingMemberAid?: string,
  ): Promise<void> {
    try {
      let targets: string[] = [];
      try {
        targets = await this.otherGroupSigners(groupAidPrefix);
      } catch (err) {
        console.warn('[KERIClient] Group KEL push: signer lookup failed, falling back to org-config admins:', err);
        const { fetchOrgConfig } = await import('../../api/config');
        const result = await fetchOrgConfig();
        const config = result.status === 'configured' ? result.config : result.status === 'server_unreachable' ? result.cached : null;
        targets = selectGroupKelPushTargets((config?.admins ?? []).map((a) => a.aid), groupAidPrefix, actingMemberAid);
      }
      if (targets.length === 0) {
        console.log(
          `[KERIClient] Group KEL push: no other members to notify for ${groupAidPrefix.slice(0, 12)}...`,
        );
        return;
      }
      for (const memberAid of targets) {
        try {
          const push = await this.pushKelToAgent(groupAidPrefix, memberAid);
          if (push.pushed === 0) {
            console.warn(
              `[KERIClient] Group KEL push to member ${memberAid.slice(0, 12)}... delivered nothing (${push.failed} failed)`,
            );
          }
        } catch (pushErr) {
          console.warn(
            `[KERIClient] Group KEL push to member ${memberAid.slice(0, 12)}... failed:`,
            pushErr instanceof Error ? pushErr.message : pushErr,
          );
        }
      }
    } catch (err) {
      console.warn(
        '[KERIClient] Group KEL push to other members skipped:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  /**
   * Best-effort push of a group AID's freshly-advanced KEL to an EXPLICIT set
   * of recipient member AIDs (issue #520, step 2).
   *
   * Unlike pushGroupKelToOtherMembers — which derives its targets from the org
   * config's `admins` — this pushes to exactly the AIDs given. The steward
   * promotion rounds need that: a round-1 recipient is the JOINING member, who
   * is not yet in the org config, and every co-signer recipient must get the
   * receipted rotation too. Pushing the witness-receipted group KEL here means
   * the recipient's agent already holds the rotation with its receipts, so the
   * `/multisig/rot` EXN's receipt-less embedded copy is a duplicate rather than
   * a fresh event parked in KERIA's partially-witnessed escrow (the "Failure
   * satisfying toad ... sigs=[]" line diagnosed on the recipient agent). Never
   * throws.
   */
  private async pushGroupKelToRecipients(
    groupAidPrefix: string,
    recipients: string[],
  ): Promise<void> {
    for (const memberAid of new Set(recipients.filter(Boolean))) {
      try {
        const push = await this.pushKelToAgent(groupAidPrefix, memberAid);
        if (push.pushed === 0) {
          console.warn(
            `[KERIClient] Group KEL push to recipient ${memberAid.slice(0, 12)}... delivered nothing (${push.failed} failed)`,
          );
        }
      } catch (pushErr) {
        console.warn(
          `[KERIClient] Group KEL push to recipient ${memberAid.slice(0, 12)}... failed:`,
          pushErr instanceof Error ? pushErr.message : pushErr,
        );
      }
    }
  }

  /**
   * Get an existing AID by name
   * @param name - The AID name to retrieve
   * @returns AID info or null if not found
   */
  async getAID(name: string): Promise<AIDInfo | null> {
    if (!this.client) return null;
    try {
      const aid = await this.client.identifiers().get(name);
      return { prefix: aid.prefix, name: aid.name, state: aid.state };
    } catch {
      return null;
    }
  }

  /**
   * List all AIDs for this client
   * @returns Array of AID info
   */
  async listAIDs(): Promise<AIDInfo[]> {
    if (!this.client) return [];
    const aids = await this.client.identifiers().list();
    return aids.aids.map((a: { prefix: string; name: string; state: unknown }) => ({
      prefix: a.prefix,
      name: a.name,
      state: a.state,
    }));
  }

  /**
   * Rotate the keys of an AID
   * Performs a key rotation event, which generates new signing keys and
   * promotes the pre-rotation keys. Witnesses must acknowledge the rotation.
   * @param name - The AID name to rotate
   * @returns Updated AID info with new key state
   */
  async rotateKeys(name: string): Promise<AIDInfo> {
    if (!this.client) throw new Error('Not initialized');

    console.log(`[KERIClient] Rotating keys for AID "${name}"...`);
    const result = await this.client.identifiers().rotate(name);
    const op = await result.op();
    await this.client.operations().wait(op, { signal: AbortSignal.timeout(180000) });
    console.log(`[KERIClient] Key rotation completed for "${name}"`);

    const aid = await this.client.identifiers().get(name);
    return {
      prefix: aid.prefix,
      name: aid.name,
      state: aid.state,
    };
  }

  /**
   * Rotate the agent passcode (bran) and reconnect.
   * After rotation the old SignifyClient connection is stale, so we
   * re-create and reconnect with the new passcode.
   *
   * Fetches all AID objects internally because signify-ts requires
   * full AID records (with salty/randy key management info) for re-encryption.
   *
   * @param newBran - The new passcode (21-character base64 string)
   */
  async rotateAgentPasscode(newBran: string): Promise<void> {
    if (!this.client) throw new Error('Not initialized');

    console.log('[KERIClient] Rotating agent passcode...');
    // Fetch full AID objects via get() — list() returns simplified records
    // that may lack `state` and `salty`/`randy` fields required by controller.rotate()
    const listResult = await this.client.identifiers().list();
    const aids = await Promise.all(
      listResult.aids.map((a: { prefix: string }) => this.client!.identifiers().get(a.prefix))
    );
    const res = await this.client.rotate(newBran, aids);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Agent passcode rotation failed (${res.status}): ${body}`);
    }
    // After client.rotate(), the controller state is updated in-place:
    // - controller.signer/nsigner use the new bran's keys
    // - authn is recreated with the new signer (via our signify-ts patch)
    // Do NOT create a new SignifyClient — a new bran would derive a different
    // controller prefix, which KERIA wouldn't recognize.
    console.log('[KERIClient] Agent passcode rotated successfully');
  }

  /**
   * Check if client is connected
   */
  isConnected(): boolean {
    return this.connected;
  }

  /**
   * Track which agent AID this device is connected as, and detect agent
   * re-creation. A re-boot of an existing identity (stored agent AID differs
   * from the connected one) stales every previously shared agent-form OOBI,
   * so it is logged loudly and persisted as a marker for the UI/repair flow
   * (see getPendingAgentReboot / republishAgentEndRole).
   */
  private async recordAgentLifecycle(booted: boolean): Promise<void> {
    const agentAid = this.client?.agent?.pre;
    if (!agentAid) {
      console.warn('[KERIClient] Connected but agent AID unavailable — skipping lifecycle bookkeeping');
      return;
    }

    const storedAgentAid = await secureStorage.getItem(AGENT_AID_STORAGE_KEY);
    const classification = classifyAgentConnect(storedAgentAid, agentAid);

    if (classification === 'changed') {
      const marker: AgentRebootRecord = {
        previousAgentAid: storedAgentAid!,
        newAgentAid: agentAid,
        occurredAt: new Date().toISOString(),
      };
      console.error(
        `[KERIClient] AGENT RE-CREATED (booted=${booted}): agent AID changed ` +
        `${marker.previousAgentAid} → ${marker.newAgentAid}. Previously shared ` +
        `agent-form OOBIs are now dead; contacts may need to re-resolve this identity.`
      );
      await secureStorage.setItem(AGENT_REBOOT_MARKER_KEY, JSON.stringify(marker));
      this.pendingAgentReboot = marker;
    } else if (classification === 'first') {
      console.log(`[KERIClient] First connection on this device with agent AID ${agentAid}`);
    }

    if (classification !== 'unchanged') {
      await secureStorage.setItem(AGENT_AID_STORAGE_KEY, agentAid);
    }

    // Pick up a marker from an earlier session whose repair/notice never ran
    // (e.g. app closed before the user saw it).
    if (!this.pendingAgentReboot) {
      this.pendingAgentReboot = parseAgentRebootMarker(
        await secureStorage.getItem(AGENT_REBOOT_MARKER_KEY)
      );
    }
  }

  /**
   * The unacknowledged agent re-boot, if any. Non-null means this identity's
   * agent was re-created at some point and the repair flow (end role
   * re-publish + user notice) hasn't completed yet.
   */
  getPendingAgentReboot(): AgentRebootRecord | null {
    return this.pendingAgentReboot;
  }

  /** Acknowledge the pending agent re-boot after the repair flow has run. */
  async clearAgentRebootMarker(): Promise<void> {
    this.pendingAgentReboot = null;
    await secureStorage.removeItem(AGENT_REBOOT_MARKER_KEY);
  }

  /**
   * Re-publish the agent end role for an AID after an agent re-boot, so the
   * new agent is authorized as this AID's endpoint provider and fresh OOBIs
   * resolve. Throws on failure — callers must surface it, not swallow it.
   */
  async republishAgentEndRole(aidPrefix: string): Promise<void> {
    await this.addEndRoleForAID(aidPrefix);
  }

  /**
   * Add agent end role for an AID (helper method)
   * @param aidPrefix - The AID prefix (NOT display name)
   * @throws when the end role cannot be published — without it the AID
   *   cannot receive messages, so callers decide whether that is fatal.
   * @private
   */
  private async addEndRoleForAID(aidPrefix: string): Promise<void> {
    if (!this.client) throw new Error('Not initialized');

    console.log(`[KERIClient] Adding agent end role for AID: ${aidPrefix}`);

    // Get the agent's identifier (eid) - this is the agent AID that serves as endpoint provider
    const agentId = this.client.agent?.pre;
    if (!agentId) {
      throw new Error('Agent identifier not available');
    }
    console.log(`[KERIClient] Agent EID: ${agentId}`);

    // CRITICAL: Use AID prefix, not display name
    const endRoleResult = await this.client.identifiers().addEndRole(aidPrefix, 'agent', agentId);
    const endRoleOp = await endRoleResult.op();
    await this.client.operations().wait(endRoleOp, { signal: AbortSignal.timeout(30000) });
    console.log(`[KERIClient] Agent end role added successfully`);
  }

  /**
   * Get the underlying SignifyClient (for advanced operations)
   */
  getSignifyClient(): SignifyClient | null {
    return this.client;
  }

  /**
   * Sign a backend login challenge with the user's AID signing key and return a
   * CESR-qualified non-indexed Ed25519 signature (Cigar qb64). Used by the
   * signed-challenge authentication flow (issue #18) so the backend can verify
   * the caller controls the AID's current key before minting a session token.
   *
   * The bytes signed are the domain-separated login message
   * "matou-auth:<aid>:<challenge>" (see loginMessage in src/lib/api/client.ts
   * and auth.SignedMessage on the backend), never the bare nonce.
   *
   * @param challenge the challenge string returned by POST /api/v1/auth/challenge
   * @param aidPrefix the AID to sign as; must be one of this agent's identifiers
   */
  async signChallenge(challenge: string, aidPrefix: string): Promise<string> {
    if (!this.client) {
      throw new Error('KERI client not initialized');
    }
    if (!aidPrefix) {
      throw new Error('signChallenge: aidPrefix is required');
    }
    await this.ensureConnected();

    const list = await this.client.identifiers().list();
    const habs = list.aids ?? [];
    // Never fall back to another identifier: signing as the wrong AID would at
    // best fail verification and at worst mint a session for an AID the user
    // did not intend to act as.
    const hab = habs.find((h: { prefix: string }) => h.prefix === aidPrefix);
    if (!hab) {
      throw new Error(`signChallenge: AID ${aidPrefix} is not managed by this agent`);
    }

    const keeper = await this.client.manager!.get(hab);
    const signify = await import('signify-ts');
    const message = `matou-auth:${aidPrefix}:${challenge}`;
    // Non-indexed signature (indexed=false) → Cigar[], code "0B". keeper.sign is
    // async in signify-ts 0.3.x; without await it serializes to {}.
    const sigs = await keeper.sign(signify.b(message), false);
    const first = Array.isArray(sigs) ? sigs[0] : undefined;
    const qb64 =
      typeof first === 'string'
        ? first
        : (first as { qb64?: string } | undefined)?.qb64;
    if (!qb64) {
      throw new Error('Failed to produce challenge signature');
    }
    return qb64;
  }

  /**
   * Ensure the client is connected, reconnect if necessary
   * @private
   */
  private async ensureConnected(): Promise<void> {
    if (!this.client) {
      throw new Error('Not initialized');
    }

    try {
      // Try to get client state to verify connection
      await this.client.state();
    } catch (err) {
      console.log('[KERIClient] Connection stale, reconnecting...');
      await this.reconnect();
    }
  }

  /**
   * Public session refresh — ensures the KERIA session is active.
   * Call before using getSignifyClient() for direct KERIA API calls.
   */
  async ensureSession(): Promise<void> {
    if (!this.client) return;
    await this.ensureConnected();
  }

  /**
   * Reconnect to KERIA agent
   * @private
   */
  private async reconnect(): Promise<void> {
    if (!this.client) {
      throw new Error('Not initialized');
    }

    console.log('[KERIClient] Reconnecting...');
    await this.client.connect();
    this.connected = true;
    console.log('[KERIClient] Reconnected successfully');
  }

  /**
   * Patch the signify client's fetch to URL-encode path segments.
   * signify-ts constructs paths like `/identifiers/${hab.name}/credentials`
   * without encoding, which breaks when AID names contain spaces.
   */
  private patchClientFetch(): void {
    if (!this.client) return;
    const c = this.client as unknown as { fetch: (...args: unknown[]) => unknown; _origFetch?: (...args: unknown[]) => unknown };
    if (c._origFetch) return; // already patched
    c._origFetch = c.fetch.bind(this.client);
    c.fetch = (path: unknown, ...rest: unknown[]) => {
      if (typeof path === 'string') {
        // Split off query string before encoding path segments
        const [pathPart, ...queryParts] = path.split('?');
        const encodedPath = pathPart.split('/').map(seg => encodeURIComponent(seg)).join('/');
        path = queryParts.length > 0 ? `${encodedPath}?${queryParts.join('?')}` : encodedPath;
      }
      return c._origFetch!(path, ...rest);
    };
  }

  /**
   * Resolve a display name or AID prefix to an AID prefix
   * Caches results to avoid repeated lookups
   * @param nameOrAid - Display name (e.g., "Not Gabriel") or AID prefix (e.g., "EABc123...")
   * @returns The AID prefix
   */
  private async resolveAID(nameOrAid: string): Promise<string> {
    // If it starts with 'E' or 'B' and is long enough, it's already an AID prefix
    if ((nameOrAid.startsWith('E') || nameOrAid.startsWith('B')) && nameOrAid.length > 40) {
      return nameOrAid;
    }

    // Check cache first
    if (this.identifierCache.has(nameOrAid)) {
      return this.identifierCache.get(nameOrAid)!;
    }

    // Look up the AID by name using list() - get() expects prefix, not name
    if (!this.client) {
      throw new Error('Not initialized');
    }

    console.log(`[KERIClient] Resolving AID for name: ${nameOrAid}`);
    const aids = await this.client.identifiers().list();
    const found = aids.aids.find((a: { name: string }) => a.name === nameOrAid);

    if (!found) {
      throw new Error(`No AID found for name: ${nameOrAid}`);
    }

    console.log(`[KERIClient] Resolved ${nameOrAid} → ${found.prefix}`);
    this.identifierCache.set(nameOrAid, found.prefix);
    return found.prefix;
  }

  // Organization AID (from backend/config/.keria-config.json)
  private readonly ORG_AID = 'EI7LkuTY607pTjtq2Wtxn6tHcb7--_279EKT5eNNnXU9';

  /**
   * Get the KERIA CESR endpoint URL (used for constructing OOBIs)
   */
  getCesrUrl(): string {
    return this.cesrUrl;
  }

  /**
   * The CESR base this app itself can fetch from — the loopback proxy on
   * Capacitor (#368). {@link getCesrUrl} is the base KERIA resolves OOBIs at.
   */
  getCesrFetchUrl(): string {
    return this.cesrFetchUrl;
  }

  /**
   * Get the organization's OOBI URL
   * This is a well-known endpoint that users can resolve to contact the org
   */
  getOrgOOBI(): string {
    return `${this.cesrUrl}/oobi/${this.ORG_AID}`;
  }

  /**
   * Convert a browser-facing OOBI URL to Docker-internal URL for KERIA resolution.
   * KERIA runs inside Docker and can't reach localhost:4902 — it needs keria:3902.
   * getOOBI() normalizes keria:3902 → localhost:4902 for browsers; this reverses it.
   */
  private toInternalOobiUrl(oobi: string): string {
    if (this.dockerCesrUrl && this.cesrUrl && this.cesrUrl.includes('localhost')) {
      return oobi.replace(this.cesrUrl, this.dockerCesrUrl);
    }
    return oobi;
  }

  /**
   * Resolve an OOBI to establish contact with another party
   * @param oobi - The OOBI URL to resolve
   * @param alias - Optional alias for the contact
   * @param timeout - Timeout in milliseconds (default: 10000)
   * @returns true if successful
   */
  async resolveOOBI(oobi: string, alias?: string, timeout = 30000): Promise<boolean> {
    const result = await this.resolveOOBIWithReason(oobi, alias, timeout);
    return result.ok;
  }

  /**
   * Like resolveOOBI, but reports why resolution failed so callers can
   * surface it instead of guessing. Never throws.
   */
  async resolveOOBIWithReason(
    oobi: string,
    alias?: string,
    timeout = 30000
  ): Promise<{ ok: boolean; reason?: string }> {
    if (!this.client) return { ok: false, reason: 'KERI client not initialized' };

    try {
      // Ensure connection is fresh before OOBI resolution
      await this.ensureConnected();

      const internalOobi = this.toInternalOobiUrl(oobi);
      console.log(`[KERIClient] Resolving OOBI: ${internalOobi}`);
      const op = await this.client.oobis().resolve(internalOobi, alias);
      await this.client.operations().wait(op, { signal: AbortSignal.timeout(timeout) });
      console.log(`[KERIClient] OOBI resolved successfully`);
      return { ok: true };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      if (errorMsg.includes('aborted') || errorMsg.includes('timeout')) {
        console.warn(`[KERIClient] OOBI resolution timed out after ${timeout}ms: ${oobi}`);
        return { ok: false, reason: `timed out after ${timeout}ms` };
      }
      console.error('[KERIClient] Failed to resolve OOBI:', err);
      return { ok: false, reason: errorMsg };
    }
  }

  /**
   * Send a registration EXN message to the organization
   * This establishes contact and shares the user's endpoint info
   * @param senderName - Name of the sender's AID
   * @param registrationData - Registration details to send
   * @returns Success status and message SAID
   */
  async sendRegistration(
    senderName: string,
    registrationData: {
      name: string;
      bio: string;
      interests: string[];
      customInterests?: string;
    }
  ): Promise<{ success: boolean; said?: string; error?: string }> {
    if (!this.client) {
      return { success: false, error: 'Not initialized' };
    }

    try {
      // Get the sender's AID state (with workaround for 401 issue)
      let sender;
      try {
        sender = await this.client.identifiers().get(senderName);
      } catch (getErr) {
        console.warn(`[KERIClient] get(${senderName}) failed, trying list():`, getErr);
        // Workaround: list all AIDs and find by name
        const aids = await this.client.identifiers().list();
        const found = aids.aids.find((a: { name: string; prefix: string }) => a.prefix === senderName || a.name === senderName);
        if (!found) {
          throw new Error(`AID "${senderName}" not found`);
        }
        sender = found;
      }

      // Create the registration payload
      const payload = {
        type: 'registration',
        name: registrationData.name,
        bio: registrationData.bio,
        interests: registrationData.interests,
        customInterests: registrationData.customInterests || '',
        submittedAt: new Date().toISOString(),
      };

      console.log('[KERIClient] Creating registration EXN message...');

      // Create the exchange message
      const [exn, sigs, atc] = await this.client.exchanges().createExchangeMessage(
        sender,
        '/matou/registration/apply',  // Custom route for registration
        payload,
        {},  // No embeds
        this.ORG_AID
      );

      console.log('[KERIClient] Sending registration to org...');

      // Send the message — use prefix to avoid URL signing issues with spaces
      await this.client.exchanges().sendFromEvents(
        sender.prefix,
        'registration',  // Topic
        exn,
        sigs,
        atc,
        [this.ORG_AID]
      );

      // Get the SAID from the exchange message
      const exnSaid = (exn as { ked?: { d?: string } })?.ked?.d || 'unknown';
      console.log('[KERIClient] Registration sent successfully, SAID:', exnSaid);

      return {
        success: true,
        said: exnSaid,
      };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error('[KERIClient] Failed to send registration:', err);
      return {
        success: false,
        error: errorMsg,
      };
    }
  }

  /**
   * Verify an invite code (stubbed - real implementation would check against KERIA)
   * @param code - The invite code to verify
   * @returns Inviter name if valid, throws if invalid
   */
  async verifyInviteCode(code: string): Promise<{ valid: boolean; inviterName: string }> {
    // Mock validation - in reality would check against KERIA credentials
    const validCodes: Record<string, string> = {
      'DEMO-CODE-2024': 'Whanau_Lead',
      'MATOU-2024': 'Kaitiaki_42',
      TESTCODE: 'Admin_1',
    };

    const normalizedCode = code.toUpperCase().trim();

    if (validCodes[normalizedCode]) {
      return {
        valid: true,
        inviterName: validCodes[normalizedCode],
      };
    }

    // Accept any code that's at least 8 characters for demo purposes
    if (normalizedCode.length >= 8) {
      return {
        valid: true,
        inviterName: 'Community_Member',
      };
    }

    throw new Error('Invalid invite code');
  }

  /**
   * Get pending approval status for a registration (stubbed)
   * @param aid - The AID to check
   * @returns Approval status
   */
  async getApprovalStatus(
    _aid: string,
  ): Promise<{ status: 'pending' | 'approved' | 'rejected'; message?: string }> {
    // Always returns pending for stub
    return {
      status: 'pending',
      message: 'Your application is under review by community admins.',
    };
  }

  /**
   * Create a group AID controlled by a master AID
   * Used for creating organizational identities that a single admin controls
   * @param name - Name for the group AID
   * @param masterAidName - Name of the master AID that will control the group
   * @returns The created group AID info
   */
  async createGroupAID(name: string, masterAidName: string): Promise<AIDInfo> {
    if (!this.client) throw new Error('Not initialized');

    console.log(`[KERIClient] Creating group AID "${name}" with master "${masterAidName}"...`);

    // Get the master AID (the admin's personal AID)
    let masterAid;
    try {
      masterAid = await this.client.identifiers().get(masterAidName);
    } catch (getErr) {
      console.warn(`[KERIClient] get(${masterAidName}) failed, trying list():`, getErr);
      const aids = await this.client.identifiers().list();
      const found = aids.aids.find((a: { name: string; prefix: string }) => a.prefix === masterAidName || a.name === masterAidName);
      if (!found) {
        throw new Error(`Master AID "${masterAidName}" not found`);
      }
      masterAid = found;
    }

    // Create the group AID with the master as the only member
    // mhab = master habery (the controlling AID)
    // states/rstates contain the key state of participating members
    // algo MUST be 'group' — otherwise signify-ts defaults to 'salty' and creates
    // a single-party identifier that ignores states/rstates during rotation.
    const { assignWitnesses } = await import('./witnessAssignment');
    const { org: orgWits, toad } = await assignWitnesses();
    console.log(
      `[KERIClient] Creating group AID "${name}" with ${orgWits.length} org witnesses (toad=${toad})`,
    );
    const result = await this.client.identifiers().create(name, {
      algo: 'group' as never,
      isith: '1',
      nsith: '1',
      toad,
      wits: orgWits,
      mhab: masterAid,
      states: [masterAid.state],
      rstates: [masterAid.state],
    });

    console.log('[KERIClient] Waiting for group AID operation...');
    const op = await result.op();
    await this.client.operations().wait(op, { signal: AbortSignal.timeout(60000) });
    console.log('[KERIClient] Group AID operation completed');

    // Get the created group AID — use name here since we just created it and
    // don't have the prefix yet. Group AID names are slugified (no spaces).
    let groupAid;
    try {
      groupAid = await this.client.identifiers().get(name);
    } catch (getErr) {
      console.warn(`[KERIClient] get(${name}) failed, trying list():`, getErr);
      const aids = await this.client.identifiers().list();
      const found = aids.aids.find((a: { name: string }) => a.name === name);
      if (!found) {
        throw new Error(`Group AID "${name}" not found after creation`);
      }
      groupAid = found;
    }

    console.log(`[KERIClient] Created group AID: ${groupAid.prefix}`);

    // Add agent end role so the group AID's OOBI can be served via KERIA.
    // Without this, oobis().get(prefix, 'agent') returns nothing, and other
    // agents can't resolve the org AID's key state for grant verification.
    const agentId = this.client.agent?.pre;
    if (agentId) {
      try {
        const endRoleResult = await this.client.identifiers().addEndRole(groupAid.prefix, 'agent', agentId);
        const endRoleOp = await endRoleResult.op();
        await this.client.operations().wait(endRoleOp, { signal: AbortSignal.timeout(30000) });
        console.log(`[KERIClient] Agent end role added to group AID "${groupAid.prefix}"`);
      } catch (err) {
        console.warn(`[KERIClient] Failed to add agent end role to group AID:`, err);
      }
    }

    return {
      prefix: groupAid.prefix,
      name: groupAid.name,
      state: groupAid.state,
    };
  }

  /**
   * Adopt witnesses on a pre-existing group AID that was created with
   * `toad: 0, wits: []` (pre-multisig-fix build). Executes a single
   * witness-only KERI rotation (no key changes) that adds the org-subset
   * of witnesses returned by `assignWitnesses()`.
   *
   * Idempotent: if the org already has any witnesses, returns
   * `'already-migrated'` without sending a rotation.
   *
   * @param orgName - Local alias of the group AID
   * @param masterAidName - Local alias of the admin's personal AID (sole signer)
   * @returns `'migrated'` on success, `'already-migrated'` if the org already has witnesses
   * @throws if the rotation completes but witnesses are not visible after re-query
   */
  async adoptOrgWitnesses(
    orgName: string,
    masterAidName: string,
  ): Promise<'migrated' | 'already-migrated'> {
    if (!this.client) throw new Error('Not initialized');
    await this.ensureConnected();

    const orgBefore = await this.client.identifiers().get(orgName);
    const witsBefore = (orgBefore.state as { b?: string[] })?.b ?? [];
    if (witsBefore.length > 0) {
      console.log(
        `[KERIClient] adoptOrgWitnesses: ${orgName} already has ${witsBefore.length} witnesses — no-op`,
      );
      return 'already-migrated';
    }

    const { assignWitnesses } = await import('./witnessAssignment');
    const { org: targetWits, toad } = await assignWitnesses();
    console.log(
      `[KERIClient] adoptOrgWitnesses: rotating ${orgName} to adopt ${targetWits.length} witnesses (toad=${toad})`,
    );

    // Pre-rotate master so the next-key it committed to at group inception
    // becomes the current signing key. Without this, the group rotation we
    // submit below has k=old-k which fails to satisfy the group's prior n
    // commitment ("MissingSignatureError: Failure satisfying prior nsith=1").
    // Same pattern as addMemberRound1/Round2.
    await this.rotatePersonalAid(masterAidName);

    // Refresh master state after the pre-rotation.
    const masterAid = await this.client.identifiers().get(masterAidName);
    const masterQ = await this.client.keyStates().query(masterAid.prefix, undefined, undefined);
    const masterRes = await this.client.operations().wait(masterQ, { signal: AbortSignal.timeout(30000) });
    const masterState = masterRes.response as Record<string, unknown>;

    const rot = await this.client.identifiers().rotate(orgName, {
      states: [masterState],
      rstates: [masterState],
      adds: targetWits,
      toad,
    });
    const rotOp = await rot.op();
    // The op completes only once the witness-receipt threshold is met. Local
    // key state shows the new witnesses as soon as the rotation event lands,
    // long before (or regardless of whether) witnesses ever receipt it — the
    // June 2026 issuance freeze was this exact silent failure. So: wait for
    // the real thing and fail loudly on timeout instead of "verifying" from
    // local state.
    let opDone = !!rotOp?.done;
    for (let i = 0; !opDone && i < 24; i++) {
      await new Promise(r => setTimeout(r, 5000));
      const s = await this.client.operations().get(rotOp.name);
      opDone = !!s?.done;
    }
    if (!opDone) {
      throw new Error(
        'adoptOrgWitnesses: rotation not receipted by witnesses within 2 minutes. ' +
        'The org KEL may not have reached the witnesses — check KERIA witness connectivity and retry adoption.',
      );
    }

    // Verify by re-querying — fail loudly if witnesses didn't actually land.
    const orgAfter = await this.client.identifiers().get(orgName);
    const witsAfter = (orgAfter.state as { b?: string[] })?.b ?? [];
    if (witsAfter.length !== targetWits.length) {
      throw new Error(
        `adoptOrgWitnesses: expected ${targetWits.length} witnesses after rotation, got ${witsAfter.length}. ` +
        `Org may be in an inconsistent state — check KERIA logs.`,
      );
    }

    // Independent end-to-end check: each witness must actually serve the org
    // KEL over HTTP. Resolving the witness's OOBI for the org prefix goes
    // through KERIA to the witness itself, so it only succeeds if the witness
    // holds the KEL — local state cannot fake this.
    const { fetchClientConfig } = await import('src/lib/clientConfig');
    const witnessOobis = (await fetchClientConfig()).witnesses?.oobis ?? [];
    for (const wit of witsAfter) {
      const witOobi = witnessOobis.find((u) => u.includes(wit));
      if (!witOobi) {
        console.warn(`[KERIClient] adoptOrgWitnesses: no OOBI URL configured for witness ${wit} — skipping KEL check`);
        continue;
      }
      const base = witOobi.split('/oobi/')[0];
      const served = await this.resolveOOBI(`${base}/oobi/${orgAfter.prefix}`, undefined, 15000);
      if (!served) {
        throw new Error(
          `adoptOrgWitnesses: witness ${wit} does not serve the org KEL. ` +
          'The rotation is not fully propagated — retry adoption before issuing credentials.',
        );
      }
    }

    console.log(`[KERIClient] adoptOrgWitnesses: complete and witness-verified, b=${JSON.stringify(witsAfter)}`);
    return 'migrated';
  }

  /**
   * Send a /multisig/rot EXN for the given rotation result.
   *
   * CRITICAL: re-fetches the master hab inside this method. The hab object
   * returned at the top of a longer flow is stale by the time the EXN is
   * sent (master may have rotated in between), and a stale hab signs the
   * EXN with the old key — KERIA then rejects with "Not enough signatures".
   *
   * @param masterAidName - Local alias of the admin's personal AID
   * @param groupName - Local alias of the group AID
   * @param groupPrefix - Prefix of the group AID
   * @param rot - Result of `identifiers().rotate(groupName, ...)`
   * Publish a MultisigRotationSignal to the community space and wait for
   * the target member's ack via SSE. Recreates the POC's
   * `memberQueryAdminAt` cross-client call (test-multisig.ts:402) over
   * any-sync — see MULTISIG-POC-FINDINGS.md item #4. The member's
   * useMultisigRotationSignal composable handles the signal and replies
   * with an ack once their KERIA has admin's new key state in its kevers.
   *
   * On timeout, returns false — caller proceeds anyway. The EXN can still
   * recover via the existing escrow→pending-notification fallback, but
   * the fast path is preferred.
   */
  private async publishRotationSignalAndWait(opts: {
    adminAid: string;
    adminSn: string;
    targetMemberAid: string;
    round: 'round-1' | 'round-2';
    groupAid: string;
    /**
     * What the target must do before acking: 'query' (default) pulls our new
     * KEL into their kevers; 'rotate' also rotates their own personal AID.
     * See rotateCoSigners for why existing co-signers must rotate.
     */
    action?: 'query' | 'rotate';
    timeoutMs?: number;
  }): Promise<boolean> {
    const timeoutMs = opts.timeoutMs ?? 30_000;

    // Arm the ack listener BEFORE posting the signal so we don't miss a
    // fast ack on the same event loop tick.
    const ackPromise = waitForEvent<{
      adminAid: string;
      adminSn: string;
      ackBy: string;
    }>(
      'multisig:rotation-ack',
      (d) =>
        d.adminAid === opts.adminAid
        && d.adminSn === opts.adminSn
        && d.ackBy === opts.targetMemberAid,
      timeoutMs,
    );

    try {
      const resp = await fetch(`${BACKEND_URL}/api/v1/multisig/rotation-signal`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          adminAid: opts.adminAid,
          adminSn: opts.adminSn,
          targetMemberAid: opts.targetMemberAid,
          round: opts.round,
          groupAid: opts.groupAid,
          action: opts.action ?? 'query',
        }),
      });
      if (!resp.ok) {
        console.warn(`[KERIClient] rotation-signal POST returned ${resp.status} — falling back`);
        return false;
      }
    } catch (err) {
      console.warn('[KERIClient] rotation-signal POST failed — falling back:', err);
      return false;
    }

    try {
      await ackPromise;
      console.log(
        `[KERIClient] rotation acked by ${opts.targetMemberAid.slice(0, 12)} at admin sn=${opts.adminSn}`,
      );
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[KERIClient] rotation ack ${msg} — falling back to escrow path`);
      return false;
    }
  }

  private async sendMultisigRotExn(
    masterAidName: string,
    groupName: string,
    groupPrefix: string,
    rot: { serder: unknown; sigs: string[] },
    smids: string[],
    rmids: string[],
    recipients: string[],
    round?: 'round-1' | 'round-2',
  ): Promise<void> {
    if (!this.client) throw new Error('Not initialized');
    await this.ensureConnected();
    const signify = await import('signify-ts');

    // Re-fetch master hab so signing uses the current key state, not a stale snapshot.
    const masterFresh = await this.client.identifiers().get(masterAidName);

    const serder = rot.serder as { raw: Uint8Array; size: number };
    const sigers = rot.sigs.map(s => new signify.Siger({ qb64: s }));
    const ims = signify.d(signify.messagize(serder as never, sigers));
    const atc = ims.substring(serder.size);

    // Stamp the rotation round explicitly so recipients don't have to infer it
    // from smids membership: an existing co-signer is present in BOTH rounds'
    // smids, so the inference misclassifies a round-1 event as round-2 (issue
    // #520). See classifyMultisigRot. Omit the field only when the round is
    // genuinely unknown (an older EXN re-broadcast by coSignGroupRotation).
    const payload: Record<string, unknown> = { gid: groupPrefix, smids, rmids };
    if (round) payload.round = round;

    console.log(
      `[KERIClient] sendMultisigRotExn: gid=${groupPrefix.slice(0, 12)}, round=${round ?? 'n/a'}, smids=${smids.length}, rmids=${rmids.length}, recipients=${recipients.length}`,
    );

    await this.client.exchanges().send(
      masterAidName,
      groupName,
      masterFresh,
      '/multisig/rot',
      payload,
      { rot: [serder, atc] },
      recipients,
    );
  }

  /** Query an AID's key state, optionally blocking until it reaches `sn`. */
  private async keyStateOf(aidPrefix: string, sn?: string): Promise<Record<string, unknown>> {
    if (!this.client) throw new Error('Not initialized');
    const op = await this.client.keyStates().query(aidPrefix, sn, undefined);
    const res = await this.client.operations().wait(op, { signal: AbortSignal.timeout(30000) });
    return res.response as Record<string, unknown>;
  }

  /**
   * The member AIDs that currently sign for a group AID, in the group's own
   * key order, each with its current key state.
   *
   * Callers use this to REBUILD a group rotation, and a rotation installs
   * exactly the keys it is given — so a signer missing from the result would
   * be silently rotated OUT of the group. That is precisely what used to
   * happen to the first steward when a second one was promoted (both rounds
   * hardcoded `[admin, newMember]`), so this throws rather than return a
   * partial list: the group's own key state says how many keys sign, and
   * every one of them has to be attributable to a member AID.
   */
  async currentGroupSigners(
    groupName: string,
    seedCandidates: string[] = [],
  ): Promise<{ aid: string; state: Record<string, unknown> }[]> {
    if (!this.client) throw new Error('Not initialized');
    const group = await this.client.identifiers().get(groupName);
    const groupKeys = ((group.state ?? {}) as { k?: string[] }).k ?? [];
    if (groupKeys.length === 0) {
      throw new Error(`Group "${groupName}" has no signing keys in its key state — refusing to rotate it`);
    }

    // Seeded with AIDs the caller already knows sign for the group (its own,
    // at least), so a group whose members endpoint comes back thin still
    // resolves instead of tripping the attribution check below.
    const candidates = new Set<string>(seedCandidates.filter(Boolean));
    try {
      const members = await this.client.identifiers().members(groupName) as {
        signing?: Array<{ aid?: string; i?: string } | string>;
      };
      for (const entry of members?.signing ?? []) {
        const aid = typeof entry === 'string' ? entry : (entry?.aid ?? entry?.i ?? '');
        if (aid) candidates.add(aid);
      }
    } catch (err) {
      console.warn('[KERIClient] currentGroupSigners: members() lookup failed:', err);
    }

    const found: { aid: string; state: Record<string, unknown>; idx: number }[] = [];
    for (const aid of candidates) {
      try {
        const state = await this.keyStateOf(aid);
        const key = ((state.k as string[]) ?? [])[0];
        const idx = key ? groupKeys.indexOf(key) : -1;
        if (idx >= 0) found.push({ aid, state, idx });
      } catch (err) {
        console.warn(`[KERIClient] currentGroupSigners: key state for ${aid.slice(0, 12)} failed:`, err);
      }
    }

    if (found.length !== groupKeys.length) {
      throw new Error(
        `Group "${groupName}" signs with ${groupKeys.length} key(s) but only ${found.length} could be ` +
        'attributed to a member AID. Refusing to rotate: any signer we cannot identify would be ' +
        'dropped from the group.',
      );
    }

    // Preserve the group's existing key order so positional signing indices
    // (and each member's committed next key) keep lining up across rotations.
    found.sort((a, b) => a.idx - b.idx);
    return found.map(({ aid, state }) => ({ aid, state }));
  }

  /**
   * Bring every EXISTING co-signer through the personal-AID rotation this
   * round needs, and return their refreshed key states in the same order.
   *
   * A KERI rotation may only install keys the previous establishment event
   * pre-committed as next keys, so each co-signer has to advance its own KEL
   * by one event per group rotation — otherwise the only way to produce a
   * valid group event is to leave them out of it. They are asked over the
   * same signal/ack channel the joining member uses, then we WAIT for their
   * KEL to actually reach the expected sn and read the state at that exact sn
   * (never "latest": a state read a moment too early commits the
   * pre-rotation key and every later group-signing op fails with
   * "Invalid signing index = -1").
   */
  private async rotateCoSigners(
    coSigners: { aid: string; state: Record<string, unknown> }[],
    opts: {
      adminAid: string;
      adminSn: string;
      groupAid: string;
      round: 'round-1' | 'round-2';
    },
  ): Promise<Record<string, unknown>[]> {
    const states: Record<string, unknown>[] = [];
    for (const signer of coSigners) {
      const sn0 = parseInt((signer.state.s as string) ?? '0', 16);
      const expected = (sn0 + 1).toString(16);
      console.log(
        `[KERIClient] ${opts.round}: asking co-signer ${signer.aid.slice(0, 12)} to rotate (sn=${sn0.toString(16)} -> ${expected})`,
      );
      await this.publishRotationSignalAndWait({
        adminAid: opts.adminAid,
        adminSn: opts.adminSn,
        targetMemberAid: signer.aid,
        round: opts.round,
        groupAid: opts.groupAid,
        action: 'rotate',
      });
      try {
        await this.waitForMemberRotation(signer.aid, expected, { timeoutMs: 5 * 60_000 });
      } catch (err) {
        throw new Error(
          `Steward ${signer.aid.slice(0, 12)}... did not rotate for ${opts.round} (needs sn=${expected}): ` +
          `${err instanceof Error ? err.message : String(err)}. Every current steward must be signed in ` +
          'while another steward is promoted — otherwise they would be rotated out of the org group.',
        );
      }
      states.push(await this.keyStateOf(signer.aid, expected));
    }
    return states;
  }

  /**
   * Wait for a group rotation operation to finish, and fail loudly if it does
   * not. KERIA completes a `group.<said>` op only once every witness has
   * receipted the event, so "not done" means the rotation is NOT in the
   * group's KEL — proceeding regardless used to let the caller report success
   * while the group silently stayed on its old key state.
   */
  private async awaitGroupRotationOp(
    op: { name: string; done?: boolean; error?: unknown },
    label: string,
  ): Promise<void> {
    if (!this.client) throw new Error('Not initialized');
    const check = (o: { done?: boolean; error?: unknown }): boolean => {
      if (!o?.done) return false;
      if (o.error) throw new Error(`${label}: group rotation failed: ${JSON.stringify(o.error)}`);
      return true;
    };
    if (check(op)) return;

    const deadline = Date.now() + 2 * 60_000;
    let lastErr: unknown;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 3000));
      try {
        const cur = await this.client.operations().get(op.name) as { done?: boolean; error?: unknown };
        if (check(cur)) return;
      } catch (err) {
        lastErr = err; // transient agent hiccup: keep polling until the deadline
      }
    }
    throw new Error(
      `${label}: group rotation did not complete within 2 minutes (op ${op.name} still pending` +
      `${lastErr ? `, last poll error: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}` : ''}) — ` +
      'the group KEL has NOT advanced, so the promotion cannot continue.',
    );
  }

  /**
   * Confirm a group rotation actually reached the group's key state before
   * anything is built on top of it.
   *
   * A completed operation is NOT proof of that: a `group.<said>` op has been
   * observed completing while the rotation still sat in KERIA's
   * partially-witnessed escrow with zero receipts ("Failure satisfying toad=N
   * on witness sigs=[]"), so the validated KEL never advanced. The next round
   * then rotates on top of a parent the witnesses never saw, and the first
   * thing that needs a witnessed group state — a credential issue or revoke
   * anchored in the group KEL — hangs with no error of its own. That is how a
   * promotion could report success while the group had not rotated at all.
   *
   * Reuses the key-state poller: KERIA only satisfies a query at `sn` once its
   * kevers hold that event, so failing here means the group KEL is genuinely
   * still behind.
   */
  private async awaitGroupKeyState(
    groupPrefix: string,
    expectedSn: string,
    label: string,
  ): Promise<void> {
    try {
      await this.waitForMemberRotation(groupPrefix, expectedSn, { timeoutMs: 3 * 60_000 });
    } catch (err) {
      throw new Error(
        `${label}: the group rotation to sn=${expectedSn} has not reached ` +
        `${groupPrefix.slice(0, 12)}...'s key state (${err instanceof Error ? err.message : String(err)}). ` +
        'It is most likely still waiting on witness receipts — check the KERIA log for ' +
        '"Failure satisfying toad". Continuing would build the next event on a rotation ' +
        'the witnesses never receipted.',
      );
    }
  }

  /** The sn a rotation result will occupy in its AID's KEL. */
  private rotationSn(rot: { serder: unknown }): string {
    return ((rot.serder as { sad?: { s?: string } })?.sad?.s) ?? '';
  }

  /**
   * Round 1 of the member-to-admin upgrade.
   *
   * Pre-rotates the master personal AID so the next-key already committed
   * in the prior group event becomes the *current* signing key, then
   * executes the group rotation that adds the new member to `rstates`
   * (next-key holders) only — NOT to `states` yet.
   *
   * @param groupName - Local alias of the group AID
   * @param newMemberAidPrefix - Prefix of the AID to add
   * @param masterAidName - Local alias of admin's personal AID (master controller)
   */
  async addMemberRound1(
    groupName: string,
    newMemberAidPrefix: string,
    masterAidName: string,
  ): Promise<void> {
    if (!this.client) throw new Error('Not initialized');
    await this.ensureConnected();
    console.log(`[KERIClient] addMemberRound1: ${newMemberAidPrefix.slice(0, 12)} -> ${groupName}`);

    // Guard: org must have witnesses, otherwise this protocol can't work.
    // (Pre-existing orgs with toad=0 / wits=[] are unrecoverable here.)
    const groupBefore = await this.client.identifiers().get(groupName);
    const groupWits = (groupBefore.state as { b?: string[] })?.b ?? [];
    if (groupWits.length === 0) {
      throw new Error(
        `Group "${groupName}" was created without witnesses (toad=0) and cannot be upgraded. ` +
        `Click the "Adopt witnesses" banner on the admin dashboard, or re-create the org.`,
      );
    }

    // (a) Identify everyone who signs for the group TODAY, before anybody
    //     rotates. This must happen first: once the admin pre-rotates, its own
    //     current key is no longer the one in the group's key state and cannot
    //     be attributed to it. Every one of these signers has to be carried
    //     into the rebuilt rotation or they are dropped from the group.
    const masterBefore = await this.client.identifiers().get(masterAidName);
    const signersBefore = await this.currentGroupSigners(groupName, [masterBefore.prefix]);
    if (signersBefore[0]?.aid !== masterBefore.prefix) {
      throw new Error(
        `Admin AID ${masterBefore.prefix.slice(0, 12)}... is not the first signer of "${groupName}" ` +
        `(found ${signersBefore[0]?.aid.slice(0, 12)}...). smids order carries the signing indices and ` +
        'smids[0] is the admin by convention, so rotating from here is not safe.',
      );
    }
    if (signersBefore.some(sig => sig.aid === newMemberAidPrefix)) {
      throw new Error(`${newMemberAidPrefix.slice(0, 12)}... already signs for "${groupName}"`);
    }
    const coSigners = signersBefore.slice(1);
    console.log(
      `[KERIClient] addMemberRound1: ${signersBefore.length} current signer(s), ` +
      `${coSigners.length} co-signer(s) to carry forward`,
    );

    // (b) Pre-rotate master so next-key becomes current.
    await this.rotatePersonalAid(masterAidName);

    // (c) Signal the joining member to query us at the new sn. Recreates the
    // POC's memberQueryAdminAt step (see MULTISIG-POC-FINDINGS.md item #4)
    // over any-sync SSE. Falls through on timeout — the EXN escrow path is
    // the backstop.
    const masterAid = await this.client.identifiers().get(masterAidName);
    await this.publishRotationSignalAndWait({
      adminAid: masterAid.prefix,
      adminSn: masterAid.state.s as string,
      targetMemberAid: newMemberAidPrefix,
      round: 'round-1',
      groupAid: groupBefore.prefix,
    });

    // (d) Existing co-signers install their next key too — a rotation can only
    //     carry keys the previous event pre-committed, so without this the
    //     only valid event is one that leaves them out (see rotateCoSigners).
    const coSignerStates = await this.rotateCoSigners(coSigners, {
      adminAid: masterAid.prefix,
      adminSn: masterAid.state.s as string,
      groupAid: groupBefore.prefix,
      round: 'round-1',
    });

    // (e) Query refreshed states for the admin and the joining member.
    const masterState = await this.keyStateOf(masterAid.prefix);
    const memberState = await this.keyStateOf(newMemberAidPrefix);

    // (f) Group rotation R1: all current signers keep signing; the new member
    //     joins rstates (next-key holders) only. Order follows the group's own
    //     key order so signing indices and committed next keys stay aligned.
    const rot1 = await this.client.identifiers().rotate(groupName, {
      states: [masterState, ...coSignerStates],
      rstates: [masterState, ...coSignerStates, memberState],
    });
    await this.awaitGroupRotationOp(await rot1.op(), 'addMemberRound1');
    const rot1Sn = this.rotationSn(rot1);
    if (rot1Sn) await this.awaitGroupKeyState(groupBefore.prefix, rot1Sn, 'addMemberRound1');

    const round1Recipients = [...coSigners.map(sig => sig.aid), newMemberAidPrefix];

    // (f2) Confirm the org witnesses actually serve this rotation before the
    //      EXN carries its receipt-less copy to the recipients (issue #520,
    //      step 3). The live diagnosis (issue comment, 2026-09-15) showed the
    //      org group is receipted within ~1.5s on a healthy stack, so this
    //      normally resolves immediately; it is a warm-up for the loaded-host
    //      case, and best-effort — it never fails the promotion.
    await this.resolveViaWitnesses(groupBefore.prefix);

    // (f3) Push the witness-receipted group KEL to every recipient so their
    //      agent holds the receipted round-1 rotation and never parks the
    //      EXN's receipt-less embedded copy in KERIA's partially-witnessed
    //      escrow (issue #520, step 2 — the escrow behind the "Failure
    //      satisfying toad" lines). Belt-and-braces with the recipient-side
    //      witness pull in useMultisigJoin (round-1 branch).
    await this.pushGroupKelToRecipients(groupBefore.prefix, round1Recipients);

    // (g) Send /multisig/rot EXN with FRESH master hab. Existing co-signers are
    //     recipients too: their agents need this event to keep a current view
    //     of the group (and they co-sign it, which is harmless at isith=1).
    const smids = [masterState.i as string, ...coSigners.map(sig => sig.aid)];
    const rmids = [...smids, memberState.i as string];
    await this.sendMultisigRotExn(
      masterAidName,
      groupName,
      groupBefore.prefix,
      { serder: rot1.serder, sigs: rot1.sigs },
      smids,
      rmids,
      round1Recipients,
      'round-1',
    );
    console.log('[KERIClient] addMemberRound1 complete');
  }

  /**
   * Round 2 of the member-to-admin upgrade.
   *
   * Called AFTER `waitForMemberRotation` confirms the member's personal hab
   * has advanced to sn=1 (their acceptance step). Pre-rotates master again
   * so admin signs round 2 with the key already committed in round 1's nks,
   * then rotates the group to promote the member into `states`.
   */
  async addMemberRound2(
    groupName: string,
    newMemberAidPrefix: string,
    masterAidName: string,
    expectedMemberSn?: string,
    opts: { preRotate?: boolean } = {},
  ): Promise<void> {
    if (!this.client) throw new Error('Not initialized');
    await this.ensureConnected();
    const preRotate = opts.preRotate ?? true;
    console.log(`[KERIClient] addMemberRound2: ${newMemberAidPrefix.slice(0, 12)} -> ${groupName} (expectedMemberSn=${expectedMemberSn ?? 'latest'}, preRotate=${preRotate})`);

    // (a) Identify the current signers before anybody rotates, exactly as in
    //     round 1 — they all have to be carried into the new rotation.
    //
    //     The re-align path (preRotate=false) is the exception: it runs
    //     precisely because the admin has rotated PAST the key the group
    //     committed, so the group's key state can no longer attribute the
    //     admin and currentGroupSigners would rightly refuse. That recovery is
    //     only defined for a two-party group; with more stewards it needs a
    //     rotation every one of them can still sign, which this does not build.
    let coSigners: { aid: string; state: Record<string, unknown> }[] = [];
    if (preRotate) {
      const masterBefore = await this.client.identifiers().get(masterAidName);
      const signersBefore = await this.currentGroupSigners(groupName, [masterBefore.prefix]);
      if (signersBefore[0]?.aid !== masterBefore.prefix) {
        throw new Error(
          `Admin AID ${masterBefore.prefix.slice(0, 12)}... is not the first signer of "${groupName}" ` +
          '— smids order carries the signing indices, so rotating from here is not safe.',
        );
      }
      coSigners = signersBefore.slice(1).filter(sig => sig.aid !== newMemberAidPrefix);
      console.log(
        `[KERIClient] addMemberRound2: ${signersBefore.length} current signer(s), ` +
        `${coSigners.length} co-signer(s) to carry forward`,
      );
    } else {
      const groupNow = await this.client.identifiers().get(groupName);
      const keyCount = (((groupNow.state ?? {}) as { k?: string[] }).k ?? []).length;
      if (keyCount > 2) {
        throw new Error(
          `Cannot re-align "${groupName}": it has ${keyCount} signers and the re-align path only handles a ` +
          'two-party group (admin + one steward). Manual KERI recovery needed.',
        );
      }
    }

    // (b) Pre-rotate master again — unless the caller is re-aligning after an
    //     interrupted run in which master ALREADY rotated to the key the group
    //     committed as next (see useAdminActions.upgradeMemberToSteward).
    //     Rotating once more there would move past the committed next key and
    //     the group rotation below would be rejected.
    if (preRotate) {
      await this.rotatePersonalAid(masterAidName);
    }

    // (c) Signal the member to query us at the new sn before we send the
    // EXN. Replaces the prior 8s fixed sleep — see MULTISIG-POC-FINDINGS.md
    // item #4 for why the cross-client coordination is required and
    // useMultisigRotationSignal.ts for the member-side handler.
    const masterAid = await this.client.identifiers().get(masterAidName);
    const groupAidPre = await this.client.identifiers().get(groupName);
    await this.publishRotationSignalAndWait({
      adminAid: masterAid.prefix,
      adminSn: masterAid.state.s as string,
      targetMemberAid: newMemberAidPrefix,
      round: 'round-2',
      groupAid: groupAidPre.prefix,
    });

    // (d) Existing co-signers rotate in lockstep for this round too.
    const coSignerStates = await this.rotateCoSigners(coSigners, {
      adminAid: masterAid.prefix,
      adminSn: masterAid.state.s as string,
      groupAid: groupAidPre.prefix,
      round: 'round-2',
    });

    // (e) Query the refreshed states.
    const masterState = await this.keyStateOf(masterAid.prefix);

    // Query the member at their EXPECTED post-round-1 sn, not "latest". The
    // member rotates their personal AID exactly once in round-1; round-2 must
    // commit that rotated key. Passing the sn makes KERIA block until the
    // member's KEL reaches it, so we never capture the stale pre-rotation key
    // (which would make the member's key absent from the group's k[] and every
    // later group-signing op fail with "Invalid signing index = -1"). Mirrors
    // the POC's queryMemberStateAt(member, '1') (test-multisig.ts:482).
    const memberState = await this.keyStateOf(newMemberAidPrefix, expectedMemberSn);
    console.log(`[KERIClient] addMemberRound2: committing member key state s=${memberState.s as string} (expected ${expectedMemberSn ?? 'latest'})`);

    // (f) Group rotation R2: every existing signer plus the new member, in the
    //     order round 1 committed their next keys in.
    const rot2 = await this.client.identifiers().rotate(groupName, {
      states: [masterState, ...coSignerStates, memberState],
      rstates: [masterState, ...coSignerStates, memberState],
    });
    await this.awaitGroupRotationOp(await rot2.op(), 'addMemberRound2');
    const rot2Sn = this.rotationSn(rot2);
    if (rot2Sn) await this.awaitGroupKeyState(groupAidPre.prefix, rot2Sn, 'addMemberRound2');

    const round2Recipients = [...coSigners.map(sig => sig.aid), newMemberAidPrefix];

    // (f2) Same witness warm-up + KEL push as round 1 (issue #520, steps 2/3):
    //      confirm the org witnesses serve the round-2 rotation, then push the
    //      receipted group KEL to every recipient so the EXN's receipt-less
    //      embedded copy never sticks in a recipient's partially-witnessed
    //      escrow. Best-effort; neither call fails the promotion.
    await this.resolveViaWitnesses(groupAidPre.prefix);
    await this.pushGroupKelToRecipients(groupAidPre.prefix, round2Recipients);

    // (g) Send /multisig/rot EXN with FRESH master hab.
    const groupAid = await this.client.identifiers().get(groupName);
    const smids = [masterState.i as string, ...coSigners.map(sig => sig.aid), memberState.i as string];
    const rmids = [...smids];
    await this.sendMultisigRotExn(
      masterAidName,
      groupName,
      groupAid.prefix,
      { serder: rot2.serder, sigs: rot2.sigs },
      smids,
      rmids,
      round2Recipients,
      'round-2',
    );

    // (h) Refresh agent end role (group prefix can roll forward).
    const agentId = this.client.agent?.pre;
    if (agentId) {
      try {
        const r = await this.client.identifiers().addEndRole(groupAid.prefix, 'agent', agentId);
        const op = await r.op();
        await this.client.operations().wait(op, { signal: AbortSignal.timeout(30000) });
      } catch (err) {
        console.warn('[KERIClient] addMemberRound2: end-role refresh failed:', err);
      }
    }

    // No witness gate needed here: the rotation above is a `group.<said>` op,
    // which KERIA completes only after EVERY witness has receipted it
    // (keri/app/grouping.py Counselor → cgms). Reaching this line already
    // implies the round-2 rotation is fully witnessed.
    console.log('[KERIClient] addMemberRound2 complete');
  }

  /**
   * Reverse rotation (idss ADR 0311 d.13, #872): remove a steward from the org
   * group AID. The inverse of the two-round add — but a single group rotation,
   * because the DEMOTED steward need not participate. The remaining signers
   * advance to their pre-committed next keys (exactly as a co-signer does for
   * an add) and the group rotates to a key set that simply omits the demoted
   * steward's key; dropping it from `states`/`rstates` rotates it out.
   *
   * Refuses to leave the group with no signer and refuses to touch smids[0]
   * (the founding admin, whose position carries the signing-index convention):
   * the caller never demotes itself (the UI gates self-action) and the last
   * steward is refused outright (the 1-of-1 floor lives one layer up).
   *
   * Scope (#872): the two-party demotion — the acting steward demotes the one
   * other steward, leaving itself the sole signer. A demotion that would leave
   * OTHER co-signers behind is refused: the remaining co-signers would each
   * have to rotate in lockstep (as in the add path), and a co-signer that
   * fails to rotate AFTER the acting steward has pre-rotated would strand the
   * group with no in-app re-align recovery. That multi-steward ceremony needs
   * the live multi-wallet validation the two-party acceptance does not cover.
   *
   * @param groupName - Local alias of the group AID
   * @param demotedAidPrefix - Prefix of the steward AID to drop from the signers
   * @param masterAidName - Local alias of the acting steward's personal AID
   */
  async removeMemberFromOrgMultisig(
    groupName: string,
    demotedAidPrefix: string,
    masterAidName: string,
  ): Promise<void> {
    if (!this.client) throw new Error('Not initialized');
    await this.ensureConnected();
    console.log(`[KERIClient] removeMemberFromOrgMultisig: drop ${demotedAidPrefix.slice(0, 12)} from ${groupName}`);

    // Guard: org must have witnesses, same as the add path.
    const groupBefore = await this.client.identifiers().get(groupName);
    const groupWits = (groupBefore.state as { b?: string[] })?.b ?? [];
    if (groupWits.length === 0) {
      throw new Error(
        `Group "${groupName}" was created without witnesses (toad=0) and cannot be rotated.`,
      );
    }

    // (a) Who signs today, in the group's key order, before anybody rotates.
    const masterBefore = await this.client.identifiers().get(masterAidName);
    const signersBefore = await this.currentGroupSigners(groupName, [masterBefore.prefix, demotedAidPrefix]);
    if (signersBefore[0]?.aid !== masterBefore.prefix) {
      throw new Error(
        `Acting steward ${masterBefore.prefix.slice(0, 12)}... is not the first signer of "${groupName}" ` +
        `(found ${signersBefore[0]?.aid.slice(0, 12)}...). smids order carries the signing indices and ` +
        'smids[0] is the founding admin by convention, so rotating from here is not safe.',
      );
    }
    // Is the target even a signer? Check this BEFORE the 1-of-1 floor so a
    // holder of a stale steward-role credential who never (or no longer) signs
    // can still be demoted: the reverse rotation is a no-op (idempotent — also
    // the resume path after an interrupted demotion whose rotation landed but
    // whose credential step did not), and the caller goes on to revert the
    // credential. Only an ACTUAL sole signer trips the floor.
    const demoted = signersBefore.find((s) => s.aid === demotedAidPrefix);
    if (!demoted) {
      console.log(`[KERIClient] removeMemberFromOrgMultisig: ${demotedAidPrefix.slice(0, 12)}... is not a signer of "${groupName}"; nothing to rotate`);
      return;
    }
    // The 1-of-1 floor BEFORE the self-check: a sole signer is necessarily the
    // acting steward (signersBefore[0] === master, enforced above), so a
    // single-signer group means "you are the last steward". Give that reason,
    // not the self-demotion one.
    if (signersBefore.length <= 1) {
      throw new Error(
        `Group "${groupName}" has a single steward — a demotion would leave it with no signer. ` +
        'Promote a second steward first (the solo-steward nudge).',
      );
    }
    if (demoted.aid === masterBefore.prefix) {
      throw new Error('A steward cannot demote themselves — ask another steward.');
    }

    // Everyone who stays, admin first; the demoted steward is simply absent.
    const remaining = signersBefore.filter((s) => s.aid !== demotedAidPrefix);
    const coSigners = remaining.slice(1);

    // Conservative multi-steward refusal (#872): if demoting would leave OTHER
    // co-signers behind, refuse. Those co-signers would each have to rotate in
    // lockstep after the acting steward pre-rotates (step b), and a co-signer
    // that fails to rotate would strand the group with no in-app re-align
    // recovery (addMemberRound2's re-align is two-party only). The two-party
    // demotion — acting steward + the one demoted steward, zero co-signers
    // remaining — is the acceptance scope and the only case allowed here; it
    // needs no co-signer rotation, so there is no strand-on-failure window.
    if (coSigners.length > 0) {
      throw new Error(
        `Demoting ${demotedAidPrefix.slice(0, 12)}... from "${groupName}" would leave ` +
        `${coSigners.length} other steward(s) as co-signer(s). Demotion from a group with three or ` +
        'more stewards is not yet supported from the app — it needs a multi-wallet rotation ceremony. ' +
        'Demote down to two stewards one at a time, or use manual KERI recovery.',
      );
    }
    console.log(
      `[KERIClient] removeMemberFromOrgMultisig: ${signersBefore.length} signer(s), ` +
      `keeping ${remaining.length} (acting steward becomes the sole signer)`,
    );

    // (b) Pre-rotate master so its pre-committed next key becomes current.
    await this.rotatePersonalAid(masterAidName);
    const masterAid = await this.client.identifiers().get(masterAidName);

    // (c) Group rotation: only the acting steward remains (two-party demotion),
    //     so there are no co-signers to rotate — the demoted steward is simply
    //     dropped from states/rstates. This is a single rotation with no
    //     between-wallet wait, so there is nothing to cancel partway.
    const masterState = await this.keyStateOf(masterAid.prefix);
    const rot = await this.client.identifiers().rotate(groupName, {
      states: [masterState],
      rstates: [masterState],
    });
    await this.awaitGroupRotationOp(await rot.op(), 'removeMemberFromOrgMultisig');
    const rotSn = this.rotationSn(rot);
    if (rotSn) await this.awaitGroupKeyState(groupBefore.prefix, rotSn, 'removeMemberFromOrgMultisig');

    // (e) In the two-party demotion there are no remaining co-signers to carry
    //     the rotation to (recipients is empty); the demoted steward learns its
    //     key was dropped on its next witness sync. The push stays guarded for
    //     when the multi-steward path is lifted.
    const recipients = coSigners.map((s) => s.aid);
    await this.resolveViaWitnesses(groupBefore.prefix);
    if (recipients.length > 0) {
      await this.pushGroupKelToRecipients(groupBefore.prefix, recipients);
      const smids = [masterState.i as string, ...coSigners.map((s) => s.aid)];
      await this.sendMultisigRotExn(
        masterAidName,
        groupName,
        groupBefore.prefix,
        { serder: rot.serder, sigs: rot.sigs },
        smids,
        smids,
        recipients,
        'round-1',
      );
    }
    console.log('[KERIClient] removeMemberFromOrgMultisig complete');
  }

  /**
   * Join an existing group AID after receiving a /multisig/rot notification.
   * Called by a new member being added to the group.
   *
   * @param groupName - Local alias for the group AID
   * @param notificationSaid - SAID from the /multisig/rot notification
   * @returns The group AID prefix
   */
  /**
   * Poll until this member is a usable signer of the group AID.
   *
   * After groups().join(), signify builds the group keeper from the freshly
   * fetched identifier record and computes the member's signing index as
   * `group.keys.indexOf(member.currentKey)` (see signify-ts keeping.js
   * GroupKeeper.sign). If our KERIA has not yet processed the round-2 group
   * rotation, the group's current keys do not include our key, the index is
   * -1, and signing throws "Invalid signing index = -1, not whole number".
   *
   * We force our KERIA to fetch the group's KEL up to the round-2 sn, then
   * confirm our current key is among the group's current keys, retrying until
   * ready or timeout. Best-effort: on timeout it returns false rather than
   * throwing, leaving behaviour no worse than before.
   */
  private async waitForGroupSignerReady(
    groupName: string,
    gid: string,
    personalAidName: string,
    expectedGroupSn?: string,
    timeoutMs = 30000,
  ): Promise<boolean> {
    if (!this.client) throw new Error('Not initialized');
    const deadline = Date.now() + timeoutMs;
    let attempt = 0;
    while (Date.now() < deadline) {
      attempt++;
      // Force KERIA to fetch/process the group KEL (up to the round-2 sn).
      try {
        const q = await this.client.keyStates().query(gid, expectedGroupSn, undefined);
        await this.client.operations().wait(q, { signal: AbortSignal.timeout(15000) });
      } catch {
        // KEL not caught up to expectedGroupSn yet — expected; retry.
      }
      try {
        const group = await this.client.identifiers().get(groupName);
        const personal = await this.client.identifiers().get(personalAidName);
        // signify's GroupKeeper.sign uses aid.group.keys; aid.state.k is the
        // live keystate. Either reflecting our key means signing will succeed.
        const keeperKeys = (group as { group?: { keys?: string[] } }).group?.keys ?? [];
        const stateKeys = (group.state as { k?: string[] } | undefined)?.k ?? [];
        const myKey = ((personal.state as { k?: string[] } | undefined)?.k ?? [])[0];
        if (myKey && (keeperKeys.includes(myKey) || stateKeys.includes(myKey))) {
          console.log(
            `[KERIClient] waitForGroupSignerReady: ready after ${attempt} attempt(s) — group signing index ${keeperKeys.indexOf(myKey)}`,
          );
          return true;
        }
        console.log(
          `[KERIClient] waitForGroupSignerReady: attempt ${attempt} — member key not yet among ${keeperKeys.length} group key(s); retrying`,
        );
      } catch (err) {
        console.warn(`[KERIClient] waitForGroupSignerReady: readiness check failed (attempt ${attempt}):`, err);
      }
      await new Promise(r => setTimeout(r, 2000));
    }
    console.warn(
      `[KERIClient] waitForGroupSignerReady: timed out after ${timeoutMs}ms — group signing may still fail with index -1`,
    );
    return false;
  }

  /**
   * Co-sign a group rotation proposed by another member when WE ARE ALREADY a
   * member of the group (our alias for `gid` exists locally).
   *
   * KERIA's /multisig/join endpoint 400s ("already used alias or prefix") for
   * an existing member, so `joinGroup` cannot be used here. The member path
   * is the group's own /events endpoint: rebuild the identical rotation from
   * the members' key states (signify's group rotate is deterministic given
   * the same states/rstates) and submit it with OUR signature. Our agent then
   * forwards the signed event to witnesses and the other members.
   *
   * Needed when the admin's personal key rotated past the key the group
   * commits (interrupted upgrade): only a member whose current key is still
   * pre-committed in the group's `n` can validly sign the next rotation.
   *
   * @returns the group prefix
   */
  async coSignGroupRotation(groupName: string, notificationSaid: string): Promise<string> {
    if (!this.client) throw new Error('Not initialized');
    await this.ensureConnected();

    const exchResp = await this.client.exchanges().get(notificationSaid);
    const exn = (exchResp?.exn ?? {}) as Record<string, unknown>;
    const attrs = (exn.a ?? {}) as { gid?: string; smids?: string[]; rmids?: string[]; round?: string };
    const embedded = ((exn.e ?? {}) as { rot?: { d?: string; k?: string[]; n?: string[]; s?: string } }).rot;
    const gid = attrs.gid;
    const smids = attrs.smids ?? [];
    const rmids = attrs.rmids ?? [];
    // Propagate the round we received so our re-broadcast to the other members
    // stays legible; omit it if the incoming EXN predates the explicit field.
    const round = attrs.round === 'round-1' || attrs.round === 'round-2' ? attrs.round : undefined;
    if (!gid || !embedded || smids.length === 0) {
      throw new Error('coSignGroupRotation: notification is not a /multisig/rot with an embedded rotation');
    }
    console.log(`[KERIClient] coSignGroupRotation: gid=${gid.slice(0, 12)} rot=${embedded.d?.slice(0, 12)} sn=${embedded.s}`);

    // Reconstructing the proposal needs a key state for every participant,
    // including ones this agent has never met — round 1 of an add already
    // names the incoming member in rmids. Resolve them first (best effort):
    // without this the key-state query throws and the notification is left
    // unread to be retried forever.
    const cesrUrl = this.getCesrUrl();
    // Resolve the group's own OOBI alongside the members' (issue #520): the
    // members' OOBIs were resolved but not the group's, so our agent only
    // learned the proposed rotation from the EXN's receipt-less embedded copy.
    for (const pre of new Set([gid, ...smids, ...rmids])) {
      try {
        await this.resolveOOBI(`${cesrUrl}/oobi/${pre}`, undefined, 30000);
      } catch (err) {
        console.warn(`[KERIClient] coSignGroupRotation: OOBI for ${pre.slice(0, 12)} failed:`, err);
      }
    }

    // Pull the group's WITNESS-RECEIPTED KEL up to the proposed rotation's sn
    // before we rebuild it (issue #520, step 1). Without this our agent holds
    // only the EXN's receipt-less embedded copy, which keripy parks in the
    // partially-witnessed escrow ("Failure satisfying toad ... sigs=[]") until
    // an incidental KEL push happens to arrive. queryKeyStateToSn makes our
    // agent fetch the receipted event from the group's witnesses instead.
    // Best-effort: a null return leaves the prior escrow-then-push behaviour.
    if (embedded.s) {
      await this.queryKeyStateToSn(gid, embedded.s);
    }

    const keyState = async (pre: string): Promise<Record<string, unknown>> => {
      const op = await this.client!.keyStates().query(pre, undefined, undefined);
      const res = await this.client!.operations().wait(op, { signal: AbortSignal.timeout(30000) });
      return res.response as Record<string, unknown>;
    };
    const states = await Promise.all(smids.map(keyState));
    const rstates = await Promise.all(rmids.map(keyState));

    // Only sign what the admin actually proposed: our reconstruction must
    // reproduce the same keys / next digests, otherwise a member rotated
    // again in between and this event can no longer be completed.
    const keys = states.map(st => (st.k as string[])[0]);
    const ndigs = rstates.map(st => (st.n as string[])[0]);
    if (JSON.stringify(keys) !== JSON.stringify(embedded.k) || JSON.stringify(ndigs) !== JSON.stringify(embedded.n)) {
      throw new Error(
        `coSignGroupRotation: member key states no longer match the proposed rotation ` +
        `(keys ${JSON.stringify(keys)} vs ${JSON.stringify(embedded.k)}) — cannot co-sign`,
      );
    }

    const result = await this.client.identifiers().rotate(groupName, { states, rstates });
    const said = (result.serder as unknown as { sad?: { d?: string } }).sad?.d;
    if (said !== embedded.d) {
      console.warn(`[KERIClient] coSignGroupRotation: rebuilt rotation ${said?.slice(0, 12)} differs from proposed ${embedded.d?.slice(0, 12)} — submitted anyway (valid on its own if our key is pre-committed)`);
    }
    const op = await result.op();

    // Hand our signature straight to the other members: their agents hold
    // this event in the partially-signed escrow and only complete it when
    // they see our indexed signature. Witness propagation alone can leave
    // the proposer stuck (2026-09-08: admin's escrow spun for an hour after
    // the member had co-signed).
    const aids = await this.client.identifiers().list();
    const personal = aids?.aids?.find((a: { prefix: string }) => smids.includes(a.prefix) || rmids.includes(a.prefix));
    const others = [...new Set([...smids, ...rmids])].filter(m => m !== personal?.prefix);
    if (personal && others.length > 0) {
      try {
        await this.sendMultisigRotExn(
          personal.name,
          groupName,
          gid,
          { serder: result.serder, sigs: result.sigs },
          smids,
          rmids,
          others,
          round,
        );
      } catch (err) {
        console.warn('[KERIClient] coSignGroupRotation: failed to send our signature to the other members:', err);
      }
    }

    try {
      await this.client.operations().wait(op, { signal: AbortSignal.timeout(120000) });
      console.log(`[KERIClient] coSignGroupRotation: group ${gid.slice(0, 12)} rotation ${said?.slice(0, 12)} complete`);
    } catch (err) {
      console.warn('[KERIClient] coSignGroupRotation: signature submitted but op did not complete in time (witnesses/peers may still be catching up):', err);
    }
    return gid;
  }

  async joinGroup(groupName: string, notificationSaid: string): Promise<string> {
    if (!this.client) throw new Error('Not initialized');

    // Ensure session is fresh — this may be called from a poller after a long wait
    await this.ensureConnected();

    console.log(`[KERIClient] Joining group via notification ${notificationSaid.slice(0, 12)}...`);

    // 1. Get the rotation event from the notification
    // Try groups().getRequest() first (for /multisig/request submissions),
    // then fall back to exchanges().get() (for exchanges().send() submissions).
    let exn: Record<string, unknown> | undefined;

    try {
      const groupResp = await this.client.groups().getRequest(notificationSaid);
      console.log('[KERIClient] joinGroup groups().getRequest() response length:', groupResp?.length);
      if (groupResp && groupResp.length > 0) {
        console.log('[KERIClient] joinGroup groups().getRequest() exn.e keys:', Object.keys(groupResp[0].exn?.e || {}));
        console.log('[KERIClient] joinGroup groups().getRequest() exn.a keys:', Object.keys(groupResp[0].exn?.a || {}));
        if (groupResp[0].exn?.e?.rot) {
          exn = groupResp[0].exn;
          console.log('[KERIClient] joinGroup: found rotation event via groups().getRequest()');
        }
      }
    } catch (grpErr) {
      console.log('[KERIClient] joinGroup groups().getRequest() error:', grpErr);
    }

    if (!exn) {
      try {
        const exchResp = await this.client.exchanges().get(notificationSaid);
        console.log('[KERIClient] joinGroup exchanges().get() raw response:', JSON.stringify(exchResp, null, 2));
        if (exchResp?.exn) {
          exn = exchResp.exn;
          console.log('[KERIClient] joinGroup: found via exchanges().get()');
        }
      } catch (exchErr) {
        console.log('[KERIClient] joinGroup exchanges().get() error:', exchErr);
      }
    }

    if (!exn) {
      throw new Error('No rotation request found for notification');
    }

    // Log the full EXN for debugging
    console.log('[KERIClient] joinGroup EXN keys:', Object.keys(exn));
    console.log('[KERIClient] joinGroup exn.a:', JSON.stringify(exn.a));
    console.log('[KERIClient] joinGroup exn.e:', JSON.stringify(exn.e));
    console.log('[KERIClient] joinGroup exn.r:', exn.r);

    const attrs = exn.a as Record<string, unknown>;
    const gid = attrs?.gid as string;
    const smids = attrs?.smids as string[];
    const rmids = attrs?.rmids as string[];
    // Check for rotation event in both embeds (exn.e.rot) and payload (exn.a.rot)
    const rotEvent = (exn.e as Record<string, unknown>)?.rot || attrs?.rot;
    const rotSigs = attrs?.sigs as string[] | undefined;

    console.log(`[KERIClient] joinGroup: gid=${gid?.slice(0, 12)}, rotEvent=${!!rotEvent}, smids=${smids?.length}, rmids=${rmids?.length}`);

    if (!rotEvent || !gid) {
      console.error(`[KERIClient] joinGroup INVALID: rotEvent=${!!rotEvent}, gid=${gid}`);
      console.error(`[KERIClient] exn.a keys: ${Object.keys(attrs || {}).join(', ')}`);
      console.error(`[KERIClient] exn.e keys: ${Object.keys((exn.e as Record<string, unknown>) || {}).join(', ')}`);
      throw new Error('Invalid /multisig/rot notification: missing rotation event or group ID');
    }

    console.log(`[KERIClient] Group ID: ${gid.slice(0, 12)}..., smids: ${smids?.length}, rmids: ${rmids?.length}`);

    // 2a. Resolve member OOBIs so KERIA knows all smids/rmids as kevers.
    //     Without this, KERIA returns 500 because it doesn't know the members.
    await this.ensureConnected();
    const cesrUrl = this.getCesrUrl();

    // Resolve all member OOBIs so KERIA knows them as kevers
    const allMembers = [...new Set([...(smids || []), ...(rmids || [])])];
    const aids = await this.client.identifiers().list();
    const myAid = aids?.aids?.[0]?.prefix;
    for (const mid of allMembers) {
      if (mid === myAid) continue; // Skip our own AID
      try {
        const memberOOBI = `${cesrUrl}/oobi/${mid}`;
        await this.resolveOOBI(memberOOBI, undefined, 15000);
        console.log(`[KERIClient] joinGroup: resolved member OOBI for ${mid.slice(0, 12)}...`);
      } catch (err) {
        console.warn(`[KERIClient] joinGroup: member OOBI resolution failed for ${mid.slice(0, 12)}:`, err);
      }
    }

    // 2b. Resolve the group AID's BARE KEL OOBI so member's KERIA has the
    //     group's prior history. Without this, groups().join() trips
    //     keri.kering.OutOfOrderError when processing the round-2 rotation
    //     because the prior group events aren't in the local kevers yet.
    //     POC reference: matou-infrastructure/keri/test-multisig.ts:569
    //     (memberResolveGroupOOBI). The /agent/{agentPre} suffix is stripped
    //     to expose the bare KEL OOBI; resolving that pulls the KEL without
    //     conflicting with groups().join() creating the local alias.
    try {
      const groupOOBI = `${cesrUrl}/oobi/${gid}`;
      await this.resolveOOBI(groupOOBI, groupName, 30000);
      console.log(`[KERIClient] joinGroup: resolved group OOBI for ${gid.slice(0, 12)} (alias=${groupName})`);
    } catch (err) {
      // Continue — groups().join() will surface a clearer error if the KEL
      // really is missing.  This step is best-effort because some KERIA
      // versions may reject re-resolution if the alias is already known.
      console.warn(`[KERIClient] joinGroup: group OOBI resolution failed:`, err);
    }

    // 2c. Gate: don't POST the join until our agent's copy of the group KEL
    //     has actually reached the event immediately prior to this rotation.
    //     A successful OOBI resolve does NOT guarantee arrival — the admin's
    //     freshest rotation may still be collecting witness receipts, and the
    //     serving agent won't stream an unreceipted event. Joining early makes
    //     KERIA's hab.make throw OutOfOrderError (500) and can leave this
    //     agent's group hab half-created (subsequent /identifiers calls 500).
    //     Throwing here instead is safe: the notification stays unread and the
    //     watcher retries on the next cycle.
    const rotKed = ((rotEvent as { ked?: Record<string, unknown> }).ked ?? rotEvent) as Record<string, unknown>;
    const rotSn = parseInt((rotKed.s as string) ?? '', 16);
    if (Number.isFinite(rotSn) && rotSn > 0) {
      const priorSn = rotSn - 1;
      const deadline = Date.now() + 60000;
      let localSn = -1;
      for (;;) {
        try {
          const states = await this.client.keyStates().get(gid);
          const st = (Array.isArray(states) ? states[0] : states) as { s?: string } | undefined;
          localSn = st?.s !== undefined ? parseInt(st.s, 16) : -1;
        } catch {
          localSn = -1;
        }
        if (localSn >= priorSn || Date.now() >= deadline) break;
        console.log(`[KERIClient] joinGroup: group KEL at sn=${localSn}, need sn>=${priorSn} — pulling KEL from witnesses and waiting...`);
        // Witness route: re-resolving the agent-hosted group OOBI is a no-op
        // once KERIA's Oobiery has a record for that URL, so a stale KEL
        // never advances that way. The witnesses have the receipted rotation
        // as soon as the admin's round completes.
        const served = await this.resolveViaWitnesses(gid, 8000);
        if (served === 0) {
          await this.resolveOOBI(`${cesrUrl}/oobi/${gid}`, undefined, 15000);
        }
        await new Promise(r => setTimeout(r, 3000));
      }
      if (localSn < priorSn) {
        throw new Error(
          `joinGroup: group KEL never reached sn=${priorSn} locally (at sn=${localSn}) — ` +
          `the admin's rotation may not be fully witnessed yet; will retry on the next notification cycle.`,
        );
      }
      console.log(`[KERIClient] joinGroup: group KEL caught up (sn=${localSn} >= ${priorSn}), safe to join`);
    }

    // 3. Refresh session and get our personal AID to sign the rotation
    await this.ensureConnected();
    if (!aids?.aids?.length) {
      throw new Error('No AIDs found to sign rotation');
    }

    // Use first AID (personal AID)
    const personalAid = aids.aids[0];
    const keeper = await this.client.manager!.get(personalAid);

    // 4. Sign the rotation event
    const signify = await import('signify-ts');
    const serder = rotEvent instanceof signify.Serder
      ? rotEvent
      : new signify.Serder(rotEvent);

    // GROUP-level index: KERIA verifies sig.index against rot.k[index].
    // Defaulting to 0 verifies member's sig against admin's key -> fails.
    const memberIdx = smids.indexOf(personalAid.prefix);
    if (memberIdx < 0) {
      throw new Error(
        `Member ${personalAid.prefix.slice(0, 12)}... not in smids ${JSON.stringify(smids)} — ` +
        `this notification is not a round-2 EXN addressed to us.`,
      );
    }
    // keeper.sign is async in signify-ts 0.3.x. Without await, sigs is a Promise
    // that serializes to {} -> KERIA returns "No verified signatures for evt."
    const sigs = await keeper.sign(
      signify.b(serder.raw),
      true,
      [memberIdx],
      [memberIdx],
    );

    // 5. Join the group
    console.log('[KERIClient] Calling groups().join()...');
    const joinOp = await this.client.groups().join(
      groupName,
      serder,
      sigs,
      gid,
      smids,
      rmids,
    );

    await this.client.operations().wait(joinOp, { signal: AbortSignal.timeout(60000) });
    console.log(`[KERIClient] Joined group "${groupName}" (${gid.slice(0, 12)}...)`);

    // 5b. Wait until our KERIA has processed the round-2 group rotation so our
    //     own key is a *current* group signer. groups().join() returns before
    //     the group's new key state has necessarily propagated into our local
    //     kevers; until it has, any group-signing op (the addEndRole below, and
    //     later createRegistry / issueCredential when this upgraded steward
    //     approves a member) throws signify's "Invalid signing index = -1"
    //     because GroupKeeper computes group.keys.indexOf(ourCurrentKey) === -1.
    //     This is a KEL-propagation race, so poll until ready.
    const round2Sn = (serder as unknown as { sad?: { s?: string } }).sad?.s;
    await this.waitForGroupSignerReady(groupName, gid, personalAid.name, round2Sn);

    // 6. Add agent end role for the joined group AID
    const agentId = this.client.agent?.pre;
    if (agentId) {
      try {
        const endRoleResult = await this.client.identifiers().addEndRole(gid, 'agent', agentId);
        const endRoleOp = await endRoleResult.op();
        await this.client.operations().wait(endRoleOp, { signal: AbortSignal.timeout(30000) });
        console.log(`[KERIClient] Agent end role added for group AID`);
      } catch (err) {
        console.warn('[KERIClient] Failed to add agent end role for group:', err);
      }
    }

    return gid;
  }

  /**
   * Create a credential registry for an AID
   * A registry is needed to issue credentials
   * @param aidName - Name of the AID that will own the registry
   * @param registryName - Name for the registry
   * @returns The registry identifier
   */
  async createRegistry(aidName: string, registryName: string): Promise<string> {
    if (!this.client) throw new Error('Not initialized');

    console.log(`[KERIClient] Creating registry "${registryName}" for AID "${aidName}"...`);

    const result = await this.client.registries().create({
      name: aidName,
      registryName: registryName,
    });

    console.log('[KERIClient] Waiting for registry operation...');
    const op = await result.op();
    await this.client.operations().wait(op, { signal: AbortSignal.timeout(60000) });
    console.log('[KERIClient] Registry operation completed');

    // For a GROUP AID the `registry` op completes on the local anchor only;
    // the `vcp` ixn's `group.<said>` op is what tracks witness receipts. Wait
    // for it so the registry is resolvable by recipients before anything is
    // issued from it (issue #51). See awaitGroupAnchorWitnessed().
    let groupHab: { prefix: string; group?: { mhab?: { prefix?: string } } } | undefined;
    try {
      const hab = await this.client.identifiers().get(aidName) as { prefix: string; group?: { mhab?: { prefix?: string } } };
      if (hab.group) {
        groupHab = hab;
        const ixnSaid = (result.serder as { said?: string; sad?: { d?: string } } | undefined)?.said
          ?? (result.serder as { sad?: { d?: string } } | undefined)?.sad?.d;
        if (ixnSaid) {
          await this.awaitGroupAnchorWitnessed(ixnSaid, { label: 'registry' });
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('awaitGroupAnchorWitnessed')) throw err;
      console.warn('[KERIClient] createRegistry: group witness gate skipped:', err instanceof Error ? err.message : err);
    }

    // For a GROUP AID, propagate the freshly-anchored group KEL (this registry
    // `vcp` ixn) to the other signing members' agents so the next member to
    // issue from this group AID doesn't re-anchor at the same sn and fork the
    // KEL (issue #63). Best-effort — never throws.
    if (groupHab) {
      await this.pushGroupKelToOtherMembers(groupHab.prefix, groupHab.group?.mhab?.prefix);
    }

    // Get the registry ID from the registries list
    const registries = await this.client.registries().list(aidName);
    const registry = registries.find(
      (r: { name: string }) => r.name === registryName
    );

    if (!registry) {
      throw new Error(`Registry "${registryName}" not found after creation`);
    }

    console.log(`[KERIClient] Created registry: ${registry.regk}`);
    return registry.regk;
  }

  /**
   * Issue a credential from one AID to another
   * Uses IPEX grant flow to deliver the credential
   * @param issuerAidName - Name of the issuing AID
   * @param registryId - Registry ID to use
   * @param schemaId - Schema SAID (e.g., "EOperationsStewardSchemaV1")
   * @param recipientAid - AID prefix of the recipient
   * @param credentialData - The credential attributes
   * @returns The credential SAID
   */
  async issueCredential(
    issuerAidName: string,
    registryId: string,
    schemaId: string,
    recipientAid: string,
    credentialData: Record<string, unknown>,
    grantMessage?: string,
    edgeData?: Record<string, unknown>,
  ): Promise<{ said: string }> {
    if (!this.client) throw new Error('Not initialized');

    // Ensure connection is fresh before credential issuance
    await this.ensureConnected();

    console.log(`[KERIClient] Issuing credential to ${recipientAid}...`);

    // Get issuer AID info
    // Always the full hab from get(): a list() summary carries no `group`, and
    // treating it as the issuer would skip the group preflight (fail open).
    let issuerAid;
    try {
      issuerAid = await this.client.identifiers().get(issuerAidName);
    } catch (getErr) {
      const aids = await this.client.identifiers().list();
      const found = aids.aids.find((a: { name: string; prefix: string }) => a.prefix === issuerAidName || a.name === issuerAidName);
      if (!found) throw new Error(`Issuer AID "${issuerAidName}" not found`, { cause: getErr });
      try {
        issuerAid = await this.client.identifiers().get(found.name);
      } catch (reGetErr) {
        throw new Error(`Issuer AID "${issuerAidName}" found in list but not retrievable`, { cause: reGetErr });
      }
    }

    const isGroup = !!(issuerAid as { group?: unknown }).group;
    if (isGroup) {
      // Fork guard + registry (spec §4.1): refuse BEFORE anything is anchored.
      await this.syncGroupFromWitnesses(issuerAid.prefix);
      await this.ensureOrgRegistryAdopted(issuerAid.prefix, registryId);
    }

    // Create the credential — use prefix, not display name
    const issueArgs: import('signify-ts').CredentialData = {
      ri: registryId,
      s: schemaId,
      a: {
        i: recipientAid, // Issuee
        ...credentialData,
      },
      ...(edgeData ? { e: edgeData } : {}),
    };
    if (edgeData) {
      issueArgs.e = edgeData;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const credResult = await this.client.credentials().issue(issuerAid.prefix, issueArgs as any);

    console.log('[KERIClient] Waiting for credential issuance...');
    // The issue() returns an object with op property (not a function)
    const credOp = credResult.op;
    await this.client.operations().wait(credOp, { signal: AbortSignal.timeout(60000) });

    // Get SAID from the ACDC Serder object
    const acdc = credResult.acdc;
    const credentialSaid = acdc?.said || (acdc as any)?.sad?.d || 'unknown';
    console.log(`[KERIClient] Credential issued with SAID: ${credentialSaid}`);

    // Before granting: if the issuer is a multisig GROUP AID (org steward
    // issuing membership creds), the credential `iss` is anchored by an `ixn`
    // in the group KEL. The `credential` op above completes on the LOCAL
    // anchor; the ixn's own `group.<said>` op completes only once every org
    // witness has receipted it. Grant before that and the recipient — who
    // pulls the issuer's KEL from those witnesses — never sees the anchor and
    // the credential sits in its escrow (issue #51's second-member join hang).
    // Personal-AID issuance (endorsements, attendance) has no `group` and is
    // skipped — its events are witnessed synchronously by the `witness` op.
    if (isGroup) {
      const ancSaid = (credResult.anc as { said?: string; sad?: { d?: string } } | undefined)?.said
        ?? (credResult.anc as { sad?: { d?: string } } | undefined)?.sad?.d;
      if (ancSaid) {
        await this.awaitGroupAnchorWitnessed(ancSaid, { label: 'issuance' });
      } else {
        console.warn('[KERIClient] Group issuance: no anchoring ixn SAID on issue() result — cannot gate grant on witness receipts');
      }

      // Propagate the freshly-anchored group KEL (this credential `iss` ixn) to
      // the OTHER signing members' agents so the next member to issue from this
      // group AID doesn't re-anchor at the same sn and fork the KEL — the
      // duplicitous-event fork that left invitee credentials stuck in escrow
      // (issue #63). Best-effort — never throws. This is distinct from the
      // pre-grant push below, which targets the credential RECIPIENT.
      await this.pushGroupKelToOtherMembers(issuerAid.prefix, (issuerAid as { group?: { mhab?: { prefix?: string } } }).group?.mhab?.prefix);
      // Replicate the act itself so every steward's agent holds the credential
      // state (spec §3.3); pushOrgHistory retries any peer this misses.
      await this.sendOrgActRecorded(issuerAid.prefix, credentialSaid, 'iss');
    }

    // Make sure the recipient's agent already holds OUR key state at the sn
    // the grant will be signed against BEFORE the grant arrives. If it does
    // not, KERIA's exchanger escrows the grant ("Unable to find sender … in
    // kevers"), and the escrow replay never re-processes the embedded ACDC —
    // nor does the Admitter fallback ("missing path label") — so the
    // credential never reaches the recipient's wallet (issue #51: smoke lap
    // 20260822T162813Z showed User2's agent accepting the org group AID's
    // inception only from the post-grant push, 50 ms after the grant). The
    // applicant's own org-OOBI resolve can time out, so do not rely on it.
    // Best-effort: a failed push must not block issuance.
    try {
      const push = await this.pushKelToAgent(issuerAid.prefix, recipientAid);
      if (push.pushed === 0) {
        console.warn(`[KERIClient] Pre-grant KEL push to ${recipientAid.slice(0, 12)}... delivered nothing (${push.failed} failed)`);
      }
    } catch (pushErr) {
      console.warn('[KERIClient] Pre-grant KEL push failed:', pushErr instanceof Error ? pushErr.message : pushErr);
    }

    // Now grant the credential via IPEX (with timeout protection)
    console.log('[KERIClient] Granting credential via IPEX...');

    const grantResult = await Promise.race([
      this.client.ipex().grant({
        senderName: issuerAid.prefix,
        recipient: recipientAid,
        message: grantMessage || '',
        acdc: credResult.acdc,
        iss: credResult.iss,
        anc: credResult.anc,
        datetime: new Date().toISOString(),
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('IPEX grant timed out after 30s')), 30000)
      ),
    ]);
    const [grant, gsigs, end] = grantResult;

    // Submit the grant (with timeout protection)
    console.log('[KERIClient] Submitting IPEX grant...');
    await Promise.race([
      this.client.ipex().submitGrant(issuerAid.prefix, grant, gsigs, end, [recipientAid]),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('IPEX submitGrant timed out after 30s')), 30000)
      ),
    ]);
    const grantSaid = (grant as { ked?: { d?: string } })?.ked?.d || 'unknown';
    console.log(`[KERIClient] IPEX grant submitted, SAID: ${grantSaid}`);

    return { said: credentialSaid };
  }

  /**
   * Re-grant an ALREADY-issued credential to a recipient via IPEX, WITHOUT
   * minting a new ACDC / TEL event. Used by approveRegistration when the wallet
   * already holds an active membership credential for the applicant — a prior
   * run (possibly on another linked steward device) issued it but died before
   * the grant / profile flip (#488). The IPEX admit is idempotent on the
   * receiver (#477), so re-granting a credential the applicant already holds is
   * harmless; if they never received it, this delivers it.
   *
   * Mirrors {@link issueCredential}'s grant tail (pre-grant KEL push so the
   * recipient's agent holds our key state before the grant lands, then
   * ipex().grant + submitGrant), but sources the ACDC / iss / anc from the
   * existing credential rather than a fresh issue().
   *
   * @param issuerAidName - Name or prefix of the issuing AID
   * @param credentialSaid - SAID of the existing credential to grant
   * @param recipientAid - AID of the recipient (issuee)
   * @param grantMessage - Optional message embedded in the grant (space invite)
   */
  async grantCredential(
    issuerAidName: string,
    credentialSaid: string,
    recipientAid: string,
    grantMessage?: string,
  ): Promise<{ said: string }> {
    if (!this.client) throw new Error('Not initialized');
    await this.ensureConnected();

    console.log(`[KERIClient] Re-granting existing credential ${credentialSaid} to ${recipientAid}...`);

    // Resolve issuer AID (same prefix-or-name fallback as issueCredential).
    let issuerAid;
    try {
      issuerAid = await this.client.identifiers().get(issuerAidName);
    } catch {
      const aids = await this.client.identifiers().list();
      const found = aids.aids.find((a: { name: string; prefix: string }) => a.prefix === issuerAidName || a.name === issuerAidName);
      if (!found) throw new Error(`Issuer AID "${issuerAidName}" not found`);
      issuerAid = found;
    }

    // Fetch the existing ACDC plus its TEL issuance (iss) and anchoring (anc)
    // events — the IPEX grant carries all three.
    const cred = await this.client.credentials().get(credentialSaid);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const c = cred as any;
    if (!c?.sad || !c?.iss || !c?.anc) {
      throw new Error(`Credential ${credentialSaid} is missing ACDC/iss/anc data — cannot re-grant`);
    }
    const signify = await import('signify-ts');
    const acdc = new signify.Serder(c.sad);
    const iss = new signify.Serder(c.iss);
    const anc = new signify.Serder(c.anc);

    // Group-AID issuer (org stewards): the prior run may have died before the
    // anchoring ixn was receipted by every org witness, so gate the re-grant on
    // the same `group.<ixn SAID>` op issueCredential waits on — otherwise the
    // recipient never sees the anchor and the credential sits in its escrow
    // (issue #51). Then re-push the group KEL to the other signing members so
    // the next member to issue does not fork the KEL at this sn (issue #63);
    // that push is best-effort and never throws.
    if ((issuerAid as { group?: unknown }).group) {
      const ancSaid = (c.anc as { d?: string }).d;
      if (ancSaid) {
        await this.awaitGroupAnchorWitnessed(ancSaid, { label: 're-grant' });
      } else {
        console.warn('[KERIClient] Group re-grant: existing credential has no anchoring ixn SAID — cannot gate grant on witness receipts');
      }
      await this.pushGroupKelToOtherMembers(
        issuerAid.prefix,
        (issuerAid as { group?: { mhab?: { prefix?: string } } }).group?.mhab?.prefix,
      );
    }

    // Make sure the recipient's agent holds our key state BEFORE the grant
    // arrives, else KERIA's exchanger escrows it and the ACDC never lands (see
    // issueCredential's pre-grant push for the full rationale). Best-effort.
    try {
      const push = await this.pushKelToAgent(issuerAid.prefix, recipientAid);
      if (push.pushed === 0) {
        console.warn(`[KERIClient] Pre-grant KEL push to ${recipientAid.slice(0, 12)}... delivered nothing (${push.failed} failed)`);
      }
    } catch (pushErr) {
      console.warn('[KERIClient] Pre-grant KEL push failed:', pushErr instanceof Error ? pushErr.message : pushErr);
    }

    console.log('[KERIClient] Granting existing credential via IPEX...');
    const grantResult = await Promise.race([
      this.client.ipex().grant({
        senderName: issuerAid.prefix,
        recipient: recipientAid,
        message: grantMessage || '',
        acdc,
        iss,
        anc,
        datetime: new Date().toISOString(),
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('IPEX grant timed out after 30s')), 30000)
      ),
    ]);
    const [grant, gsigs, end] = grantResult;

    console.log('[KERIClient] Submitting IPEX grant...');
    await Promise.race([
      this.client.ipex().submitGrant(issuerAid.prefix, grant, gsigs, end, [recipientAid]),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('IPEX submitGrant timed out after 30s')), 30000)
      ),
    ]);
    const grantSaid = (grant as { ked?: { d?: string } })?.ked?.d || 'unknown';
    console.log(`[KERIClient] IPEX re-grant submitted, SAID: ${grantSaid}`);

    return { said: credentialSaid };
  }

  /**
   * Revoke a previously issued credential.
   * @param issuerAidName - Name or prefix of the issuing AID
   * @param credentialSaid - SAID of the credential to revoke
   */
  async revokeCredential(issuerAidName: string, credentialSaid: string): Promise<void> {
    if (!this.client) throw new Error('Not initialized');
    await this.ensureConnected();
    let issuer: { prefix: string; group?: unknown };
    try { issuer = await this.client.identifiers().get(issuerAidName) as typeof issuer; }
    catch (err) { throw new Error(`Issuer AID "${issuerAidName}" not found`, { cause: err }); }
    // Fork guard (spec §4.1): a group revocation is refused BEFORE it anchors.
    if (issuer.group) await this.syncGroupFromWitnesses(issuer.prefix);

    console.log(`[KERIClient] Revoking credential ${credentialSaid}...`);
    const result = await this.client.credentials().revoke(issuerAidName, credentialSaid);
    await this.client.operations().wait(result.op, { signal: AbortSignal.timeout(60000) });

    if (issuer.group) {
      const ancSaid = (result.anc as { said?: string; sad?: { d?: string } } | undefined)?.said
        ?? (result.anc as { sad?: { d?: string } } | undefined)?.sad?.d;
      if (ancSaid) await this.awaitGroupAnchorWitnessed(ancSaid, { label: 'revocation' });
      await this.pushGroupKelToOtherMembers(issuer.prefix, (issuer as { group?: { mhab?: { prefix?: string } } }).group?.mhab?.prefix);
      await this.sendOrgActRecorded(issuer.prefix, credentialSaid, 'rev');
    }
    console.log(`[KERIClient] Credential ${credentialSaid} revoked`);
  }

  /**
   * Admit a credential grant (accept an offered credential)
   * @param aidName - Name of the receiving AID
   * @param grantSaid - SAID of the grant message to admit
   */
  async admitCredential(aidName: string, grantSaid: string): Promise<void> {
    if (!this.client) throw new Error('Not initialized');

    // Ensure connection is fresh before admitting credential
    await this.ensureConnected();

    console.log(`[KERIClient] Admitting credential grant ${grantSaid}...`);

    // Get the grant exchange message to find the sender
    const grantExn = await this.client.exchanges().get(grantSaid);
    const grantorAid = grantExn.exn.i;

    // Submit admit with empty embeds. KERIA's sendAdmit() for single-sig
    // AIDs does not process path labels — the Admitter background task
    // retrieves ACDC/ISS/ANC data from the GRANT's cloned attachments.
    const hab = await this.client.identifiers().get(aidName);
    const [admit, asigs, end] = await this.client.exchanges().createExchangeMessage(
      hab,
      '/ipex/admit',
      { m: '' },
      {},
      grantorAid,
      undefined,
      grantSaid,
    );

    // Submit the admit
    if (grantorAid) {
      await this.client.ipex().submitAdmit(aidName, admit, asigs, end, [grantorAid]);
      console.log('[KERIClient] Credential admitted successfully');
    } else {
      await this.client.ipex().submitAdmit(aidName, admit, asigs, end, []);
      console.log('[KERIClient] Credential admitted (no specific recipient)');
    }
  }

  /**
   * Get the OOBI URL for an AID
   * @param aidName - Name of the AID
   * @param role - Optional role ('agent' or 'witness')
   * @returns The OOBI URL
   */
  async getOOBI(aidName: string, role: 'agent' | 'witness' = 'agent'): Promise<string> {
    if (!this.client) throw new Error('Not initialized');

    console.log(`[KERIClient] Getting OOBI for "${aidName}" (role: ${role})...`);

    let oobiResult;
    try {
      oobiResult = await this.client.oobis().get(aidName, role);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('401') || msg.includes('Unauthorized')) {
        console.log('[KERIClient] OOBI fetch got 401, reconnecting and retrying...');
        await this.reconnect();
        oobiResult = await this.client.oobis().get(aidName, role);
      } else {
        throw err;
      }
    }

    // The oobis().get() returns an object with the OOBI URL
    let oobi = oobiResult.oobis?.[0] || oobiResult.oobi;

    if (!oobi) {
      throw new Error(`No OOBI found for AID "${aidName}"`);
    }

    // Normalize KERIA Docker hostname to localhost for browser access
    oobi = oobi.replace(/http:\/\/keria:(\d+)/, () => {
      return getKeriaUrls().cesrUrl;
    });

    console.log(`[KERIClient] OOBI: ${oobi}`);
    return oobi;
  }

  /**
   * Set the organization AID dynamically (for use after org setup)
   * @param aid - The organization AID prefix
   */
  setOrgAID(aid: string): void {
    (this as any).ORG_AID = aid;
  }

  /**
   * Generate a new random passcode (bran)
   * @returns 21-character base64 passcode
   */
  static generatePasscode(): string {
    return randomPasscode();
  }

  /**
   * Derive a passcode (bran) from a BIP39 mnemonic phrase
   * This allows users to recover their identity using their 12-word phrase
   * @param mnemonic - 12-word BIP39 mnemonic phrase (space-separated)
   * @returns 21-character base64 passcode derived from the mnemonic
   */
  static passcodeFromMnemonic(mnemonic: string): string {
    // Validate mnemonic
    if (!validateMnemonic(mnemonic, wordlist)) {
      throw new Error('Invalid mnemonic phrase');
    }

    // Convert mnemonic to 64-byte seed
    const seed = mnemonicToSeedSync(mnemonic);

    // Take first 16 bytes (same size as randomPasscode uses)
    const raw = seed.slice(0, 16);

    // Create Salter and extract qb64 passcode (same as randomPasscode)
    const salter = new Salter({ raw: raw });
    return salter.qb64.substring(2, 23);
  }

  /**
   * Validate a BIP39 mnemonic phrase
   * @param mnemonic - The mnemonic to validate
   * @returns true if valid
   */
  static validateMnemonic(mnemonic: string): boolean {
    return validateMnemonic(mnemonic, wordlist);
  }

  /**
   * Encode a BIP39 mnemonic as a compact invite code (base64url of entropy).
   * The invite code encodes the mnemonic's 128-bit entropy as a 22-character
   * URL-safe string. The mnemonic can be recovered via mnemonicFromInviteCode().
   * @param mnemonic - 12-word BIP39 mnemonic phrase
   * @returns 22-character base64url invite code
   */
  static inviteCodeFromMnemonic(mnemonic: string): string {
    const entropy = mnemonicToEntropy(mnemonic, wordlist); // Uint8Array(16)
    const binString = String.fromCharCode(...entropy);
    return btoa(binString).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  }

  /**
   * Decode an invite code back to a BIP39 mnemonic.
   * Reverse of inviteCodeFromMnemonic().
   * @param inviteCode - 22-character base64url invite code
   * @returns 12-word BIP39 mnemonic phrase
   */
  static mnemonicFromInviteCode(inviteCode: string): string {
    const padded = inviteCode.replace(/-/g, '+').replace(/_/g, '/');
    const binString = atob(padded);
    const entropy = new Uint8Array([...binString].map(c => c.charCodeAt(0)));
    return entropyToMnemonic(entropy, wordlist);
  }

  /**
   * List notifications with optional filtering
   * @param filter - Optional filter criteria
   * @returns Array of notifications
   */
  async listNotifications(filter?: {
    route?: string;
    read?: boolean;
  }): Promise<Array<{
    i: string;      // Notification ID
    a: {
      r: string;    // Route
      d: string;    // SAID
      i?: string;   // Sender AID (if present)
      a?: Record<string, unknown>; // Embedded data (from KERIA patch for pending notifications)
      dt?: string;  // Datetime (from KERIA patch)
      [key: string]: unknown;
    };
    r: boolean;     // Read status
  }>> {
    if (!this.client) throw new Error('Not initialized');

    // Fetch ALL notifications (signify-ts defaults to end=24 which truncates)
    const notifications = await this.client.notifications().list(0, 1000);
    let notes = notifications.notes ?? [];
    // Verbose logging removed — called frequently by multiple pollers

    if (filter) {
      if (filter.route !== undefined) {
        notes = notes.filter((n: { a: { r: string } }) => n.a?.r === filter.route);
      }
      if (filter.read !== undefined) {
        notes = notes.filter((n: { r: boolean }) => n.r === filter.read);
      }
    }

    return notes;
  }

  /**
   * Get an exchange message by SAID
   * @param said - The SAID of the exchange message
   * @returns The exchange message details
   */
  async getExchange(said: string): Promise<{
    exn: {
      i: string;    // Sender AID
      r: string;    // Route
      a: Record<string, unknown>;  // Payload attributes
      e?: Record<string, unknown>; // Embedded data
      d: string;    // SAID
    };
  }> {
    if (!this.client) throw new Error('Not initialized');
    return await this.client.exchanges().get(said);
  }

  /**
   * Mark a notification as read
   * @param notificationId - The notification ID to mark
   */
  async markNotificationRead(notificationId: string): Promise<void> {
    if (!this.client) throw new Error('Not initialized');
    await this.client.notifications().mark(notificationId);
  }

  /**
   * Send a generic EXN message to a recipient
   * @param senderName - Name of the sender's AID or AID prefix
   * @param recipientAid - AID prefix of the recipient or display name
   * @param route - The message route (e.g., '/matou/registration/apply')
   * @param payload - The message payload
   * @returns Success status and message SAID
   */
  async sendEXN(
    senderName: string,
    recipientAid: string,
    route: string,
    payload: Record<string, unknown>
  ): Promise<{ success: boolean; said?: string; error?: string }> {
    if (!this.client) {
      return { success: false, error: 'Not initialized' };
    }

    try {
      // Ensure connection is fresh before operation
      await this.ensureConnected();

      // Resolve both sender and recipient to AID prefixes
      const senderAid = await this.resolveAID(senderName);
      const recipientAidResolved = await this.resolveAID(recipientAid);

      console.log(`[KERIClient] Creating EXN message for route: ${route}`);
      console.log(`[KERIClient] Sender AID: ${senderAid}, Recipient AID: ${recipientAidResolved}`);

      // Get the sender's AID state using the resolved prefix
      let sender;
      try {
        sender = await this.client.identifiers().get(senderAid);
      } catch (getErr) {
        const aids = await this.client.identifiers().list();
        const found = aids.aids.find((a: { prefix: string }) => a.prefix === senderAid);
        if (!found) {
          throw new Error(`AID "${senderAid}" not found`);
        }
        sender = found;
      }

      // Create the exchange message
      const [exn, sigs, atc] = await this.client.exchanges().createExchangeMessage(
        sender,
        route,
        payload,
        {},  // No embeds
        recipientAidResolved
      );

      console.log(`[KERIClient] Sending EXN to ${recipientAidResolved}...`);
      console.log(`[KERIClient] EXN details:`, JSON.stringify({
        sender: senderAid,
        recipient: recipientAidResolved,
        route,
        exnKed: (exn as any)?.ked,
      }, null, 2));

      // CRITICAL FIX: Send the message using AID prefix, not display name
      const sendResult = await this.client.exchanges().sendFromEvents(
        senderAid,  // Use prefix, NOT senderName
        route.split('/').pop() || 'message',  // Topic from route
        exn,
        sigs,
        atc,
        [recipientAidResolved]
      );
      console.log('[KERIClient] sendFromEvents result:', sendResult);

      const exnSaid = (exn as { ked?: { d?: string } })?.ked?.d || 'unknown';
      console.log('[KERIClient] EXN sent successfully, SAID:', exnSaid);

      return { success: true, said: exnSaid };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error('[KERIClient] Failed to send EXN:', err);

      // Retry once with reconnection on 401 errors
      if (errorMsg.includes('401') || errorMsg.includes('Unauthorized')) {
        console.log('[KERIClient] Got 401, reconnecting and retrying...');
        try {
          await this.reconnect();

          // Retry the operation
          const senderAid = await this.resolveAID(senderName);
          const recipientAidResolved = await this.resolveAID(recipientAid);

          let sender;
          try {
            sender = await this.client!.identifiers().get(senderAid);
          } catch (getErr) {
            const aids = await this.client!.identifiers().list();
            const found = aids.aids.find((a: { prefix: string }) => a.prefix === senderAid);
            if (!found) {
              throw new Error(`AID "${senderAid}" not found`);
            }
            sender = found;
          }

          const [exn, sigs, atc] = await this.client!.exchanges().createExchangeMessage(
            sender,
            route,
            payload,
            {},
            recipientAidResolved
          );

          // CRITICAL FIX: Use AID prefix in retry too
          await this.client!.exchanges().sendFromEvents(
            senderAid,  // Use prefix, NOT senderName
            route.split('/').pop() || 'message',
            exn,
            sigs,
            atc,
            [recipientAidResolved]
          );

          const exnSaid = (exn as { ked?: { d?: string } })?.ked?.d || 'unknown';
          console.log('[KERIClient] Retry successful, SAID:', exnSaid);

          return { success: true, said: exnSaid };
        } catch (retryErr) {
          const retryErrorMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
          console.error('[KERIClient] Retry failed:', retryErr);
          return { success: false, error: retryErrorMsg };
        }
      }

      return { success: false, error: errorMsg };
    }
  }

  /**
   * Send registration to all organization admins
   * Uses BOTH custom EXN (for our patch to create pending notifications) and IPEX apply (native support)
   * @param senderName - Name of the sender's AID
   * @param admins - Array of admin info with AIDs and optional OOBIs
   * @param registrationData - Registration details including sender's OOBI
   * @param schemaSaid - The membership schema SAID
   * @returns Success status with sent/failed admin lists
   */
  async sendRegistrationToAdmins(
    senderName: string,
    admins: Array<{ aid: string; oobi?: string }>,
    registrationData: {
      name: string;
      email?: string;
      bio: string;
      location?: string;
      joinReason?: string;
      indigenousCommunity?: string;
      facebookUrl?: string;
      linkedinUrl?: string;
      twitterUrl?: string;
      instagramUrl?: string;
      githubUrl?: string;
      gitlabUrl?: string;
      interests: string[];
      customInterests?: string;
      /** Answers to the kit's custom questions, carried by label. */
      customAnswers?: { label: string; value: string | string[] }[];
      avatarFileRef?: string;
      avatarData?: string;
      avatarMimeType?: string;
      /** Bare-form OOBI (`…/oobi/<AID>`) — stable across agent re-boots. */
      senderOOBI: string;
      /** Agent-form OOBI at submission time, for diagnostics only. */
      senderAgentOobi?: string;
    },
    schemaSaid: string = 'ECg6npd1vQ5mEnoLrsK7DG72gHJXklSa61Ybh559wZOI'
  ): Promise<{ success: boolean; sent: string[]; failed: string[] }> {
    if (!this.client) {
      throw new Error('Not initialized');
    }

    const sent: string[] = [];
    const failed: string[] = [];

    // Resolve sender to AID prefix and get the identifier name
    const senderAid = await this.resolveAID(senderName);
    const aids = await this.client.identifiers().list();
    const senderIdentifier = aids.aids.find((a: { prefix: string }) => a.prefix === senderAid);

    if (!senderIdentifier) {
      throw new Error(`Sender AID ${senderAid} not found in identifiers list`);
    }

    const actualSenderName = senderIdentifier.name;
    console.log(`[KERIClient] Resolved sender: ${senderName} → ${senderAid} (name: ${actualSenderName})`);

    // Send to each admin
    for (let i = 0; i < admins.length; i++) {
      const admin = admins[i];
      try {
        // Ensure connection is fresh before each admin
        await this.ensureConnected();

        // Resolve admin OOBI and create contact (critical for message delivery)
        if (admin.oobi) {
          const internalOobi = this.toInternalOobiUrl(admin.oobi);
          console.log(`[KERIClient] Resolving admin OOBI and creating contact: ${internalOobi}`);
          const alias = `admin-${admin.aid.substring(0, 8)}`;
          let oobiResolved = false;
          for (let attempt = 1; attempt <= 3; attempt++) {
            try {
              const op = await this.client.oobis().resolve(internalOobi, alias);
              await this.client.operations().wait(op, { signal: AbortSignal.timeout(60000) });
              console.log(`[KERIClient] Admin contact created with alias: ${alias}`);
              oobiResolved = true;
              break;
            } catch (oobiErr) {
              console.warn(`[KERIClient] OOBI attempt ${attempt}/3 failed for admin ${admin.aid}:`, oobiErr);
              if (attempt < 3) {
                await new Promise(r => setTimeout(r, 2000));
              }
            }
          }
          if (!oobiResolved) {
            console.error(`[KERIClient] All OOBI attempts failed for admin ${admin.aid}, skipping`);
            failed.push(admin.aid);
            continue;
          }
        } else {
          console.warn(`[KERIClient] No OOBI provided for admin ${admin.aid}`);
          failed.push(admin.aid);
          continue;
        }

        // Push our KEL straight into the admin's agent so verification never
        // depends on the admin later pulling our OOBI (the pull that never
        // happened in the Andrew Weaver incident). Best-effort: the admin
        // app's auto-resolve remains the fallback if the push fails.
        const kelPush = await this.pushKelToAgent(senderAid, admin.aid);
        if (kelPush.pushed === 0) {
          console.warn(`[KERIClient] Sender KEL push to admin ${admin.aid} delivered nothing — relying on admin-side OOBI pull`);
        }

        // 1. Send custom EXN message first
        // Our KERIA patch creates pending notifications for escrowed custom EXN messages
        console.log(`[KERIClient] Sending registration EXN to ${admin.aid}...`);
        const payload = {
          type: 'registration',
          name: registrationData.name,
          email: registrationData.email || '',
          bio: registrationData.bio,
          location: registrationData.location || '',
          joinReason: registrationData.joinReason || '',
          indigenousCommunity: registrationData.indigenousCommunity || '',
          facebookUrl: registrationData.facebookUrl || '',
          linkedinUrl: registrationData.linkedinUrl || '',
          twitterUrl: registrationData.twitterUrl || '',
          instagramUrl: registrationData.instagramUrl || '',
          githubUrl: registrationData.githubUrl || '',
          gitlabUrl: registrationData.gitlabUrl || '',
          interests: registrationData.interests,
          customInterests: registrationData.customInterests || '',
          customAnswers: registrationData.customAnswers || [],
          avatarFileRef: registrationData.avatarFileRef || '',
          avatarData: registrationData.avatarData || '',
          avatarMimeType: registrationData.avatarMimeType || '',
          senderOOBI: registrationData.senderOOBI,
          senderAgentOobi: registrationData.senderAgentOobi || '',
          submittedAt: new Date().toISOString(),
        };
        // Send using the resolved sender AID prefix and admin AID prefix
        const exnResult = await this.sendEXN(
          senderAid,
          admin.aid,
          '/matou/registration/apply',
          payload
        );
        console.log(`[KERIClient] Custom EXN result:`, exnResult);

        // 2. Also send IPEX apply for native KERIA notification support
        // This provides a backup notification mechanism
        try {
          // Ensure connection before IPEX operation
          await this.ensureConnected();
          console.log(`[KERIClient] Sending IPEX apply to ${admin.aid}...`);
          const [apply, applySigs, applyEnd] = await this.client.ipex().apply({
            senderName: senderAid,  // Use AID prefix — names with spaces break URL signing
            recipient: admin.aid,  // Admin AID should already be a prefix
            schemaSaid: schemaSaid,
            attributes: {
              name: registrationData.name,
              email: registrationData.email || '',
              bio: registrationData.bio,
              location: registrationData.location || '',
              joinReason: registrationData.joinReason || '',
              indigenousCommunity: registrationData.indigenousCommunity || '',
              facebookUrl: registrationData.facebookUrl || '',
              linkedinUrl: registrationData.linkedinUrl || '',
              twitterUrl: registrationData.twitterUrl || '',
              instagramUrl: registrationData.instagramUrl || '',
              githubUrl: registrationData.githubUrl || '',
              gitlabUrl: registrationData.gitlabUrl || '',
              interests: registrationData.interests,
              customInterests: registrationData.customInterests || '',
              customAnswers: registrationData.customAnswers || [],
              avatarFileRef: registrationData.avatarFileRef || '',
              avatarData: registrationData.avatarData || '',
              avatarMimeType: registrationData.avatarMimeType || '',
              senderOOBI: registrationData.senderOOBI,
              senderAgentOobi: registrationData.senderAgentOobi || '',
              submittedAt: new Date().toISOString(),
            },
            datetime: new Date().toISOString(),
          });
          await this.client.ipex().submitApply(senderAid, apply, applySigs, [admin.aid]);
          const applySaid = (apply as { ked?: { d?: string } })?.ked?.d || 'unknown';
          console.log(`[KERIClient] IPEX apply sent, SAID: ${applySaid}`);
        } catch (ipexErr) {
          console.warn(`[KERIClient] IPEX apply failed (continuing with EXN):`, ipexErr);
          // Continue - custom EXN is the primary mechanism
        }

        sent.push(admin.aid);
        console.log(`[KERIClient] Registration sent to admin ${admin.aid}`);

        // Add delay between admins to prevent connection issues
        if (i < admins.length - 1) {
          console.log('[KERIClient] Waiting before next admin...');
          await new Promise(r => setTimeout(r, 500));
        }
      } catch (err) {
        failed.push(admin.aid);
        console.error(`[KERIClient] Error sending to admin ${admin.aid}:`, err);
      }
    }

    return {
      success: sent.length > 0,
      sent,
      failed,
    };
  }
}

// Singleton instance
let instance: KERIClient | null = null;

/**
 * Get the KERI client singleton instance
 */
export function useKERIClient(): KERIClient {
  if (!instance) {
    instance = new KERIClient();
  }
  return instance;
}
