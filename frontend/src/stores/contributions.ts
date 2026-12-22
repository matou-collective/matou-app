import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import {
  createContribution as apiCreate,
  listContributions as apiList,
  getContribution as apiGet,
  transitionContribution as apiTransition,
  updateContribution as apiUpdate,
  confirmContribution as apiConfirm,
  shareContribution as apiShare,
  offerContribution as apiOffer,
  acceptOffer as apiAcceptOffer,
  registerInterest as apiRegisterInterest,
  submitEvidence as apiSubmitEvidence,
  saveEvidenceDraft as apiSaveEvidenceDraft,
  editEvidence as apiEditEvidence,
  submitReview as apiSubmitReview,
  signOffContribution as apiSignOff,
  rewardContribution as apiReward,
  closeParentContribution as apiCloseParent,
  createChildContribution as apiCreateChild,
  approveSub as apiApproveSub,
  promoteSubContribution as apiPromoteSub,
  archiveContribution as apiArchiveContrib,
  restoreContribution as apiRestoreContrib,
  unassignContribution as apiUnassign,
  reorderContributions as apiReorder,
  moveContribution as apiMove,
  addContributionComment as apiAddComment,
  listContributionComments as apiListComments,
  type Contribution,
  type SubContributionChoice,
  type ContributionComment,
  type CreateContributionRequest,
  type UpdateContributionRequest,
} from 'src/lib/api/contributions';
import { signActionProof } from 'src/lib/keri/signProof';
import type {
  ShareContributionRequest,
  OfferContributionRequest,
  RegisterInterestRequest,
  SubmitEvidenceRequest,
  SubmitReviewRequest,
} from 'src/types/projects';
import { createLogger } from 'src/lib/logging';

const log = createLogger('ContributionsStore');

export const useContributionsStore = defineStore('contributions', () => {
  const contributions = ref<Contribution[]>([]);
  const currentContribution = ref<Contribution | null>(null);
  const isLoading = ref(false);
  const error = ref<string | null>(null);
  // Timestamp of the last successful full-list fetch, used for the
  // stale-while-revalidate guard below (#923).
  const lastFetchedAt = ref(0);

  // How long a cached list is treated as fresh enough to skip an on-return
  // refetch entirely. Short enough that an explicit navigation still
  // revalidates soon, but long enough that accepting a run of offers and
  // bouncing back to the list doesn't refetch the whole set each time (#923).
  const FRESH_TTL_MS = 30_000;

  const confirmedContributions = computed(() =>
    contributions.value.filter(c => c.status === 'confirmed'),
  );

  const assignedContributions = computed(() =>
    contributions.value.filter(c => c.status === 'assigned'),
  );

  async function fetchContributions(
    params?: { project_id?: string; status?: string },
    opts?: { force?: boolean },
  ) {
    const hasData = contributions.value.length > 0;
    const fresh = Date.now() - lastFetchedAt.value < FRESH_TTL_MS;
    // When we already hold a fresh, unfiltered list and the caller didn't force
    // a reload, skip the fetch entirely so returning to the page is instant —
    // e.g. after accepting an offer and navigating back (#923). In-place action
    // patches (acceptOffer, etc.) keep the cached list correct meanwhile.
    if (!opts?.force && !params && hasData && fresh) {
      return;
    }
    // Stale-while-revalidate: with data already on screen, refresh in the
    // background without flipping the blocking full-screen spinner, so the
    // cached list stays visible instead of blanking out on every return (#923).
    const foreground = !hasData;
    if (foreground) {
      isLoading.value = true;
      error.value = null;
    }
    try {
      const result = await apiList(params);
      contributions.value = result.contributions || [];
      lastFetchedAt.value = Date.now();
      error.value = null;
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to fetch contributions';
      // Only surface the error when there's nothing cached to show; a failed
      // background refresh keeps the existing list visible rather than
      // replacing it with an error screen.
      if (foreground) error.value = msg;
      log.error('fetchContributions: %s', msg);
    } finally {
      if (foreground) isLoading.value = false;
    }
  }

  async function fetchContribution(id: string) {
    isLoading.value = true;
    error.value = null;
    try {
      currentContribution.value = await apiGet(id);
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to fetch contribution';
      log.error('fetchContribution: %s', error.value);
    } finally {
      isLoading.value = false;
    }
  }

  // Lightweight per-entity refresh — upserts the list + currentContribution
  // in place without touching loading/error state. Used by global SSE
  // watchers that need to reflect a remote status change (offered, accepted,
  // etc.) on cards and the side menu badge.
  async function refreshContribution(id: string) {
    try {
      const fresh = await apiGet(id);
      const idx = contributions.value.findIndex((c) => c.id === id);
      if (idx >= 0) {
        contributions.value[idx] = fresh;
      } else {
        contributions.value = [...contributions.value, fresh];
      }
      if (currentContribution.value?.id === id) currentContribution.value = fresh;
      return fresh;
    } catch (e) {
      log.error('refreshContribution failed: %s', e);
      return null;
    }
  }

  async function create(req: CreateContributionRequest) {
    error.value = null;
    try {
      const contribution = await apiCreate(req);
      contributions.value.push(contribution);
      log.info('Contribution created: %s', contribution.id);
      return contribution;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to create contribution';
      log.error('create failed: %s', error.value);
      throw e;
    }
  }

  async function transition(id: string, status: string) {
    error.value = null;
    try {
      const updated = await apiTransition(id, status);
      const idx = contributions.value.findIndex(c => c.id === id);
      if (idx >= 0) contributions.value[idx] = updated;
      if (currentContribution.value?.id === id) currentContribution.value = updated;
      log.info('Contribution %s → %s', id, status);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Transition failed';
      log.error('transition failed: %s', error.value);
      throw e;
    }
  }

  async function update(id: string, req: UpdateContributionRequest) {
    error.value = null;
    try {
      const updated = await apiUpdate(id, req);
      const idx = contributions.value.findIndex(c => c.id === id);
      if (idx >= 0) contributions.value[idx] = updated;
      if (currentContribution.value?.id === id) currentContribution.value = updated;
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Update failed';
      log.error('update failed: %s', error.value);
      throw e;
    }
  }

  function _patch(updated: Contribution) {
    const idx = contributions.value.findIndex(c => c.id === updated.id);
    if (idx >= 0) contributions.value[idx] = updated;
    if (currentContribution.value?.id === updated.id) currentContribution.value = updated;
  }

  async function confirm(id: string) {
    error.value = null;
    try {
      const updated = await apiConfirm(id);
      _patch(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Confirm failed';
      throw e;
    }
  }

  async function share(id: string, req: ShareContributionRequest) {
    error.value = null;
    try {
      const updated = await apiShare(id, req);
      _patch(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Share failed';
      throw e;
    }
  }

  async function offer(id: string, req: OfferContributionRequest) {
    error.value = null;
    try {
      const updated = await apiOffer(id, req);
      _patch(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Offer failed';
      throw e;
    }
  }

  async function acceptOffer(id: string) {
    error.value = null;
    try {
      const updated = await apiAcceptOffer(id);
      _patch(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Accept offer failed';
      throw e;
    }
  }

  async function registerInterest(id: string, req: RegisterInterestRequest) {
    error.value = null;
    try {
      const updated = await apiRegisterInterest(id, req);
      _patch(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Register interest failed';
      throw e;
    }
  }

  async function submitEvidence(id: string, req: SubmitEvidenceRequest) {
    error.value = null;
    try {
      const updated = await apiSubmitEvidence(id, req);
      _patch(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Submit evidence failed';
      throw e;
    }
  }

  async function saveEvidenceDraft(id: string, req: SubmitEvidenceRequest) {
    error.value = null;
    try {
      const updated = await apiSaveEvidenceDraft(id, req);
      _patch(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Save evidence draft failed';
      throw e;
    }
  }

  async function editEvidence(id: string, req: SubmitEvidenceRequest) {
    error.value = null;
    try {
      const updated = await apiEditEvidence(id, req);
      _patch(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Edit evidence failed';
      throw e;
    }
  }

  async function review(id: string, req: SubmitReviewRequest) {
    error.value = null;
    try {
      const updated = await apiSubmitReview(id, req);
      _patch(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Review failed';
      throw e;
    }
  }

  async function signOff(id: string) {
    error.value = null;
    try {
      // Attach a KERI-verifiable proof so honest peers can validate the sign-off
      // independently of the any-sync transport signature (issue #20).
      const proof = await signActionProof({ action: 'contribution_signoff', subject: id, value: 'signed_off' });
      const updated = await apiSignOff(id, proof ?? undefined);
      _patch(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Sign off failed';
      throw e;
    }
  }

  async function reward(id: string) {
    error.value = null;
    try {
      const proof = await signActionProof({ action: 'contribution_reward', subject: id, value: 'rewarded' });
      const updated = await apiReward(id, proof ?? undefined);
      _patch(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Mark as rewarded failed';
      throw e;
    }
  }

  async function closeParent(id: string, reason: string) {
    error.value = null;
    try {
      const proof = await signActionProof({ action: 'contribution_close', subject: id, value: 'rewarded' });
      const updated = await apiCloseParent(id, reason, proof ?? undefined);
      _patch(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Close failed';
      throw e;
    }
  }

  async function createChild(parentId: string, req: CreateContributionRequest) {
    error.value = null;
    try {
      const result = await apiCreateChild(parentId, req);
      contributions.value.push(result.child);
      _patch(result.parent);
      return result;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Create sub-contribution failed';
      throw e;
    }
  }

  async function approveSub(id: string) {
    error.value = null;
    try {
      const updated = await apiApproveSub(id);
      _patch(updated);
      // The sub-contribution status badge renders from the projects store's
      // flat project-contributions list (compact milestone cards and the detail
      // dialog's sub-list), not this store's `contributions`. Patch that
      // collection with the authoritative response so the badge flips to
      // confirmed/assigned at once, instead of waiting on the refetch (which can
      // race a not-yet-consistent peer read) or the slow p2p event. See #910.
      const { useProjectsStore } = await import('stores/projects');
      useProjectsStore().patchContribution(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Approve sub-contribution failed';
      throw e;
    }
  }

  /**
   * Promote a sub-contribution to a top-level contribution in its parent
   * chain's milestone. Patches the returned (now parent-less) contribution and
   * drops it from its former parent's child list so views update immediately;
   * the page also refetches the plan to pick up the milestone's new member.
   */
  async function promoteSub(id: string) {
    error.value = null;
    try {
      const formerParentId = contributions.value.find(c => c.id === id)?.parent_contribution;
      const updated = await apiPromoteSub(id);
      if (formerParentId) {
        const parentIdx = contributions.value.findIndex(c => c.id === formerParentId);
        if (parentIdx >= 0) {
          const parent = contributions.value[parentIdx];
          if (parent?.child_contributions) {
            contributions.value[parentIdx] = {
              ...parent,
              child_contributions: parent.child_contributions.filter(cid => cid !== id),
            };
          }
        }
      }
      _patch(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Promote sub-contribution failed';
      throw e;
    }
  }

  // Restoring returns the contribution (and its cascade-archived descendants)
  // to the status it had before archiving; the server decides which status, so
  // callers refetch rather than patch the local copy.
  async function restore(id: string) {
    error.value = null;
    try {
      await apiRestoreContrib(id);
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Restore failed';
      throw e;
    }
  }

  async function archive(id: string, subContributions?: SubContributionChoice) {
    error.value = null;
    try {
      await apiArchiveContrib(id, subContributions);
      const idx = contributions.value.findIndex(c => c.id === id);
      if (idx >= 0) contributions.value[idx] = { ...contributions.value[idx], status: 'archived' };
      if (currentContribution.value?.id === id) {
        currentContribution.value = { ...currentContribution.value, status: 'archived' };
      }
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Archive failed';
      throw e;
    }
  }

  async function unassign(id: string) {
    error.value = null;
    try {
      const updated = await apiUnassign(id);
      _patch(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Unassign failed';
      throw e;
    }
  }

  /**
   * Reorder a sibling group. orderedIds is the full new order of one group's
   * non-archived siblings (milestone top-level or one parent's children). The
   * returned contributions carry their new sort_order, which we patch into the
   * local list so views re-sort immediately.
   */
  async function reorder(orderedIds: string[]) {
    error.value = null;
    try {
      const { contributions: updated } = await apiReorder(orderedIds);
      for (const c of updated) _patch(c);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Reorder failed';
      throw e;
    }
  }

  async function move(id: string, milestoneId: string) {
    error.value = null;
    try {
      const updated = await apiMove(id, milestoneId);
      _patch(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Move failed';
      throw e;
    }
  }

  const commentsByContribution = ref<Record<string, ContributionComment[]>>({});

  async function fetchComments(contributionId: string) {
    try {
      const result = await apiListComments(contributionId);
      commentsByContribution.value[contributionId] = result.comments || [];
    } catch (e) {
      log.error('fetchComments failed: %s', e);
    }
  }

  async function addComment(
    contributionId: string,
    userId: string,
    userName: string,
    text: string,
    mentionedAids: string[] = [],
  ) {
    const comment = await apiAddComment(contributionId, userId, userName, text, mentionedAids);
    const existing = commentsByContribution.value[contributionId] ?? [];
    commentsByContribution.value[contributionId] = [...existing, comment];
    bumpCommentCount(contributionId);
    return comment;
  }

  function bumpCommentCount(contributionId: string, by = 1) {
    const idx = contributions.value.findIndex((c) => c.id === contributionId);
    if (idx >= 0) {
      const current = contributions.value[idx]!.comment_count ?? 0;
      contributions.value[idx] = { ...contributions.value[idx]!, comment_count: current + by };
    }
    if (currentContribution.value?.id === contributionId) {
      const current = currentContribution.value.comment_count ?? 0;
      currentContribution.value = { ...currentContribution.value, comment_count: current + by };
    }
  }

  function setCommentCount(contributionId: string, count: number) {
    const idx = contributions.value.findIndex((c) => c.id === contributionId);
    if (idx >= 0) {
      contributions.value[idx] = { ...contributions.value[idx]!, comment_count: count };
    }
    if (currentContribution.value?.id === contributionId) {
      currentContribution.value = { ...currentContribution.value, comment_count: count };
    }
  }

  // Live read so cards that received a stale-copy of a Contribution (e.g.
  // hydrated milestone.contributions) can render the up-to-date count.
  function liveCommentCount(contributionId: string, fallback = 0): number {
    const c = contributions.value.find((x) => x.id === contributionId);
    if (c && typeof c.comment_count === 'number') return c.comment_count;
    if (currentContribution.value?.id === contributionId && typeof currentContribution.value.comment_count === 'number') {
      return currentContribution.value.comment_count;
    }
    return fallback;
  }

  return {
    contributions,
    currentContribution,
    isLoading,
    error,
    confirmedContributions,
    assignedContributions,
    fetchContributions,
    fetchContribution,
    refreshContribution,
    create,
    transition,
    update,
    confirm,
    share,
    offer,
    acceptOffer,
    registerInterest,
    submitEvidence,
    saveEvidenceDraft,
    editEvidence,
    review,
    signOff,
    reward,
    closeParent,
    createChild,
    approveSub,
    promoteSub,
    archive,
    restore,
    unassign,
    reorder,
    move,
    commentsByContribution,
    fetchComments,
    addComment,
    bumpCommentCount,
    setCommentCount,
    liveCommentCount,
  };
});
