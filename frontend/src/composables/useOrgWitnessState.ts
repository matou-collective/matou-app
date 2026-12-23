import { ref, computed, type ComputedRef, type Ref } from 'vue';
import { useKERIClient } from 'src/lib/keri/client';
import { getOrFetchOrgConfig } from 'src/api/config';

/**
 * Reactive state for the current org's witness configuration.
 *
 * Three states for `hasWitnesses`:
 *   undefined — not yet queried (banner hidden, no flash)
 *   false     — org has b: [] (banner shown to stewards)
 *   true      — org has witnesses (banner hidden)
 *
 * Call `refresh()` on dashboard mount and after running the migration to
 * re-evaluate.
 */
export function useOrgWitnessState(): {
  witnessCount: Ref<number | undefined>;
  hasWitnesses: ComputedRef<boolean | undefined>;
  /** Number of current signing keys on the org group AID (undefined until queried). */
  signerCount: Ref<number | undefined>;
  /** The org group AID, once a config has been read. */
  orgAid: Ref<string | undefined>;
  refresh: () => Promise<void>;
} {
  const witnessCount = ref<number | undefined>(undefined);
  const signerCount = ref<number | undefined>(undefined);
  const orgAid = ref<string | undefined>(undefined);

  async function refresh(): Promise<void> {
    const config = await getOrFetchOrgConfig();
    if (!config?.organization?.aid) {
      witnessCount.value = undefined;
      signerCount.value = undefined;
      orgAid.value = undefined;
      return;
    }
    orgAid.value = config.organization.aid;
    const keri = useKERIClient();
    const client = keri.getSignifyClient();
    if (!client) {
      witnessCount.value = undefined;
      signerCount.value = undefined;
      return;
    }
    try {
      const op = await client.keyStates().query(config.organization.aid, undefined, undefined);
      const res = await client.operations().wait(op, { signal: AbortSignal.timeout(15_000) });
      const state = res.response as { b?: string[]; k?: string[] } | undefined;
      witnessCount.value = state?.b?.length ?? 0;
      // Signing keys on the group AID: 1 means a solo steward (#872 nudge).
      signerCount.value = state?.k?.length ?? 0;
      console.log(`[useOrgWitnessState] org ${config.organization.aid.slice(0, 12)}... has ${witnessCount.value} witnesses, ${signerCount.value} signer(s)`);
    } catch (err) {
      console.warn('[useOrgWitnessState] keyStates().query failed:', err);
      witnessCount.value = undefined;
      signerCount.value = undefined;
    }
  }

  const hasWitnesses = computed<boolean | undefined>(() => {
    if (witnessCount.value === undefined) return undefined;
    return witnessCount.value > 0;
  });

  return { witnessCount, hasWitnesses, signerCount, orgAid, refresh };
}
