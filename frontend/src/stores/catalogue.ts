import { defineStore } from 'pinia';
import { getCredentialCatalogue, clearClientConfigCache } from 'src/lib/clientConfig';
import type { CatalogueEntry } from 'src/lib/descriptor';

// The credential catalogue the community defines (ADR 0311 d.6, spec §3). It is
// read from the descriptor's `credentials` block — the control plane is its only
// writer; the app mutates it through the steward door and sees the edit once the
// descriptor writer republishes (spec §8). This store is the app's single cached
// view of that catalogue; every catalogue surface (the wallet cards, the issue
// picker §5, the invite preset §7, the management section §8) draws from it so
// they cannot drift. On a Coa-only backend the catalogue is empty — app roles
// live in any-sync there (§11).
interface CatalogueState {
  entries: CatalogueEntry[];
  loading: boolean;
  loaded: boolean;
  error: string | null;
}

export const useCatalogueStore = defineStore('catalogue', {
  state: (): CatalogueState => ({
    entries: [],
    loading: false,
    loaded: false,
    error: null,
  }),

  getters: {
    /** Look up one entry by its stable slug (e.g. `membership`, `administrator`). */
    bySlug: (state) => (slug: string): CatalogueEntry | undefined =>
      state.entries.find((e) => e.slug === slug),
    /** The entries offerable for a new issuance — retired ones are kept for
     *  existing holders but never offered (spec §5.1, §7). */
    offerable: (state): CatalogueEntry[] => state.entries.filter((e) => !e.retired),
  },

  actions: {
    /**
     * Load the catalogue from the descriptor (respecting the config cache).
     * De-dupes concurrent first loads via the `loading` guard; pass `force` (as
     * {@link refresh} does) to re-read even while a load is in flight, so a
     * refresh is never silently dropped.
     */
    async load(force = false): Promise<void> {
      if (this.loading && !force) return;
      this.loading = true;
      this.error = null;
      try {
        this.entries = await getCredentialCatalogue();
        this.loaded = true;
      } catch (e) {
        this.error = e instanceof Error ? e.message : String(e);
      } finally {
        this.loading = false;
      }
    },

    /**
     * Force a fresh read of the descriptor so a catalogue change the gateway has
     * republished is reflected (acceptance #1). Clears the config cache first,
     * then reloads from the next uncached fetch — even if a load is in flight.
     */
    async refresh(): Promise<void> {
      await clearClientConfigCache();
      this.loaded = false;
      await this.load(true);
    },

    /**
     * Show a catalogue write the gateway has ACCEPTED straight away, then
     * re-read the descriptor until it reflects it.
     *
     * The gateway republishes the `credentials` block a moment AFTER it answers
     * the write, so a single re-read right after a save can fetch the old block
     * — and the config cache would then hold that stale copy for minutes, which
     * read as "saved, but nothing changed". So `patch` is applied to the entries
     * now (the app knows what it wrote), and the descriptor is re-read with a
     * short backoff; only a read that `reflects` the write replaces the entries.
     * If none does within the budget the patched entries stand and the cache is
     * left empty, so the next ordinary load reads the descriptor afresh.
     */
    async settle(
      patch: (entries: CatalogueEntry[]) => CatalogueEntry[],
      reflects: (entries: CatalogueEntry[]) => boolean,
      delaysMs: readonly number[] = [400, 800, 1500, 2500, 4000, 6000],
    ): Promise<void> {
      this.entries = patch(this.entries);
      this.loaded = true;
      for (const delay of delaysMs) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        await clearClientConfigCache();
        try {
          const fresh = await getCredentialCatalogue();
          if (reflects(fresh)) {
            this.entries = fresh;
            return;
          }
        } catch {
          // A failed read is retried; the patched entries stand meanwhile.
        }
      }
      await clearClientConfigCache();
    },
  },
});
