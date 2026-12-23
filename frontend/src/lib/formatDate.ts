// Small wrappers around toLocaleDateString / toLocaleString using the
// browser's default locale. Centralised so future locale changes are a
// one-file edit, but no format is forced.

type DateInput = Date | string | number | null | undefined;

function toDate(input: DateInput): Date | null {
  if (input == null || input === '') return null;
  const d = input instanceof Date ? input : new Date(input);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Locale-friendly medium date (e.g. en-US: "May 18, 2026",
 * en-GB: "18 May 2026"). Uses month names rather than numbers so it
 * reads unambiguously regardless of host locale.
 */
export function formatDate(input: DateInput): string {
  const d = toDate(input);
  return d ? d.toLocaleDateString(undefined, { dateStyle: 'medium' }) : '';
}

/** Date + time in the user's locale. */
export function formatDateTime(input: DateInput): string {
  const d = toDate(input);
  return d ? d.toLocaleString() : '';
}

export interface RelativeWeeksOptions {
  /** Verb prefix (e.g. "Applied", "Joined"). When set, output reads "Applied today". */
  verb?: string;
  /** Capitalise the today/yesterday words ("Today"/"Yesterday" vs "today"/"yesterday"). */
  capitalize?: boolean;
}

/**
 * Spelled-out relative label with a weeks band:
 * "today" / "yesterday" / "3 days ago" / "1 week ago" / "2 weeks ago" /
 * "May 2026" (≥30 days). The unit agrees with its count, so a single week
 * reads "1 week ago", never the ungrammatical "1 weeks ago" (#905).
 *
 * The count is Math.floor(diffDays / 7) — conventional "N weeks ago"
 * semantics. Shared by ProfileCard (verb-prefixed) and TypedDisplay
 * (capitalised) so the pluralisation lives in one place.
 */
export function formatRelativeWeeks(input: DateInput, opts: RelativeWeeksOptions = {}): string {
  const d = toDate(input);
  if (!d) return '';
  const prefix = opts.verb ? `${opts.verb} ` : '';
  const diffDays = Math.floor((Date.now() - d.getTime()) / (1000 * 60 * 60 * 24));
  if (diffDays === 0) return `${prefix}${opts.capitalize ? 'Today' : 'today'}`;
  if (diffDays === 1) return `${prefix}${opts.capitalize ? 'Yesterday' : 'yesterday'}`;
  if (diffDays < 7) return `${prefix}${diffDays} days ago`;
  if (diffDays < 30) {
    const weeks = Math.floor(diffDays / 7);
    return `${prefix}${weeks} ${weeks === 1 ? 'week' : 'weeks'} ago`;
  }
  return `${prefix}${d.toLocaleDateString(undefined, { month: 'short', year: 'numeric' })}`;
}

/** "just now" / "5m ago" / "2h ago" / "3d ago" / locale date after 30 days. */
export function formatRelative(input: DateInput): string {
  const d = toDate(input);
  if (!d) return '';
  const diff = Date.now() - d.getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return formatDate(d);
}
