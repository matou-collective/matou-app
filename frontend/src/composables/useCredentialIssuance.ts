/**
 * Issue any catalogue credential, and revoke one credential with the
 * last-Administrator floor ask (idss ADR 0311 d.10/d.11, this repo's #868,
 * spec §5).
 *
 * This is the composable the spec names (§5.1): it owns "issue catalogue
 * credential `slug` to member `aid`" — the catalogue read, the schema resolve,
 * the issue, the directory push, and the warning-on-failure pattern the approve
 * path uses — and the floor-gated single-credential revoke (§5.3). The acts
 * themselves live beside the existing issuance machinery in `useAdminActions`
 * (the door client, `pushIssuedCredential`, the signify issue/revoke paths);
 * this composable is the focused surface a credential UI binds to, so a caller
 * that only issues/revokes catalogue credentials need not reach for the whole
 * admin-actions surface.
 */
import { useAdminActions } from './useAdminActions';

export function useCredentialIssuance() {
  const admin = useAdminActions();
  return {
    /** Shared processing flag — true while an issue/revoke is in flight. */
    isProcessing: admin.isProcessing,
    /** The current step label, for a progress indicator. */
    processingStep: admin.processingStep,
    /** The last error (user-facing) of an issue/revoke. */
    error: admin.error,
    /** Issue any offerable catalogue credential `slug` to member `aid` (§5.1). */
    issueCatalogueCredential: admin.issueCatalogueCredential,
    /** Revoke one credential; the Administrator slug asks the floor first (§5.3). */
    revokeCatalogueCredential: admin.revokeCatalogueCredential,
    /** The catalogue credentials a member currently holds (for the revoke list). */
    listMemberCatalogueCredentials: admin.listMemberCatalogueCredentials,
    clearError: admin.clearError,
  };
}
