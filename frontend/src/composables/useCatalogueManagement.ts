/**
 * Manage the credential catalogue from the app — create, rename, change-look,
 * retire, delete (idss ADR 0311 d.4/d.6 + DDR 0312 d.3, this repo's #871,
 * spec §8).
 *
 * This is the focused surface the catalogue-management UI binds to. The acts
 * themselves live beside the existing issuance/revoke machinery in
 * `useAdminActions` (the steward door, the §5.3 revoke the revoke-from-all
 * batches, the holder listing), so a caller that only manages the catalogue
 * need not reach for the whole admin-actions surface — exactly as
 * {@link useCredentialIssuance} wraps the issue/revoke pair.
 *
 * Every write is one signed steward-door post; the control plane applies it and
 * the descriptor writer republishes the `credentials` block, so a caller
 * refreshes the catalogue store (`useCatalogueStore().refresh()`) after a write
 * to see the edit.
 */
import { useAdminActions } from './useAdminActions';

export function useCatalogueManagement() {
  const admin = useAdminActions();
  return {
    /** Shared processing flag — true while a catalogue write is in flight. */
    isProcessing: admin.isProcessing,
    /** The current step label, for a progress indicator. */
    processingStep: admin.processingStep,
    /** The last error (user-facing) of a catalogue write. */
    error: admin.error,
    /** Create a new catalogue credential; returns the slug fixed at first create (§8 act 1). */
    createCatalogueCredential: admin.createCatalogueCredential,
    /** Apply a partial update (name / description / criteria / look / retired) in one post (§8 acts 2–4). */
    updateCatalogueCredential: admin.updateCatalogueCredential,
    /** Rename a catalogue credential — reaches later issuances only (§8 act 2). */
    renameCatalogueCredential: admin.renameCatalogueCredential,
    /** Change a catalogue credential's look — reaches later issuances only (§8 act 3). */
    changeCatalogueCredentialLook: admin.changeCatalogueCredentialLook,
    /** Retire a catalogue credential — holders keep theirs, no new issuance (§8 act 4). */
    retireCatalogueCredential: admin.retireCatalogueCredential,
    /** The live holders of a catalogue credential — what delete-with-revoke lists (§8 act 5). */
    listCatalogueCredentialHolders: admin.listCatalogueCredentialHolders,
    /** Delete a catalogue credential: retire (keep holders) or revoke-from-all (§8 act 5). */
    deleteCatalogueCredential: admin.deleteCatalogueCredential,
    clearError: admin.clearError,
  };
}
