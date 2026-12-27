import { getActivePinia } from 'pinia';
import { useAppStore } from 'stores/app';
import { useCatalogueStore } from 'src/stores/catalogue';
import type { WalletCredential } from 'src/lib/walletCredential';
import { withCatalogueLook } from 'src/lib/credentialCatalogueLook';
import {
  ENDORSEMENT_SCHEMA_SAID,
  EVENT_ATTENDANCE_SCHEMA_SAID,
} from 'src/composables/useAdminActions';

/**
 * Dress held credentials in this community's current catalogue entry (name,
 * colour, mark) — the one place the wallet card, its detail dialog and the
 * sign-in approve card get that from, so they show the same credential the
 * Credentials catalogue shows. Loads the catalogue once; reactive, so cards
 * redraw when it arrives or is edited. Where no store is installed (a card
 * mounted in isolation) credentials pass through untouched.
 */
export function useCatalogueLook() {
  if (!getActivePinia()) return { dress: (cred: WalletCredential) => cred };
  const appStore = useAppStore();
  const catalogue = useCatalogueStore();
  if (!catalogue.loaded && !catalogue.loading) {
    void catalogue.load().catch(() => undefined);
  }
  const dress = (cred: WalletCredential): WalletCredential =>
    withCatalogueLook(cred, catalogue.entries, appStore.orgAid, {
      endorsement: ENDORSEMENT_SCHEMA_SAID,
      eventAttendance: EVENT_ATTENDANCE_SCHEMA_SAID,
    });
  return { dress };
}
