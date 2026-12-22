// Shared helpers for contribution status display. The colour palette itself
// lives in src/css/contribution-status.scss (single source of truth).

// Statuses where a passed deadline still means "someone needs to act".
// Excludes terminal/inactive statuses (signed_off, rewarded, archived,
// declined, approved, cancelled, rejected) where a deadline no longer matters.
const OVERDUE_ELIGIBLE_STATUSES = new Set([
  'created',
  'confirmed',
  'shared',
  'offered',
  'assigned',
  'changed',
  'in_progress',
  'needs_review',
  'incomplete',
]);

export interface OverdueCheckable {
  deadline?: string | null;
  status: string;
}

// Terminal / read-only statuses: the work is done or out of play. Mirrors the
// set AssignmentCard treats as "readonly" (a was-assigned contributor), so the
// two displays stay in lock-step. Single source of truth for that list.
export const TERMINAL_CONTRIBUTION_STATUSES = new Set([
  'changed',
  'needs_review',
  'incomplete',
  'approved',
  'signed_off',
  'rewarded',
  'declined',
  'archived',
]);

/**
 * True when a (sub-)contribution has a real, established assignee worth showing
 * next to its status — i.e. it has actually reached `assigned` or a later /
 * terminal status. The assignee field (`assigned_contributor_id`) can be
 * populated before this (a sub inherits its parent's contributor at creation),
 * so a status gate is required: showing the avatar for `created`, `confirmed`,
 * `shared` or `offered` is misleading because nobody has accepted the work yet
 * (see issue #907). This mirrors AssignmentCard's `assigned` + `readonly`
 * states, which are the canonical "has a shown assignee" classification.
 */
export function showsAssigneeAvatar(status: string): boolean {
  return status === 'assigned' || TERMINAL_CONTRIBUTION_STATUSES.has(status);
}

/**
 * True when the contribution has a deadline in the past and is still in a
 * status where that deadline matters (i.e. it's not done/out of play).
 */
export function isContributionOverdue(c: OverdueCheckable): boolean {
  if (!c.deadline || !OVERDUE_ELIGIBLE_STATUSES.has(c.status)) return false;
  const deadlineMs = new Date(c.deadline).getTime();
  if (Number.isNaN(deadlineMs)) return false;
  return deadlineMs < Date.now();
}
