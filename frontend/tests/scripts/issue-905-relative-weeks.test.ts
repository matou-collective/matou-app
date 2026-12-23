import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatRelativeWeeks } from '../../src/lib/formatDate';

// Fix "now" so day-diff maths is deterministic. Use midday so DST/hour
// rounding never pushes a case across a day boundary.
const NOW = new Date('2026-12-21T12:00:00Z');

/** A date `days` whole days before NOW. */
function daysAgo(days: number): string {
  return new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

describe('formatRelativeWeeks (issue #905)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('weeks band is pluralised against its count', () => {
    // The reported bug: 8–13 days floored to "1 weeks ago".
    it.each([7, 8, 10, 13])('%d days → singular "1 week ago"', (days) => {
      expect(formatRelativeWeeks(daysAgo(days), { verb: 'Applied' })).toBe('Applied 1 week ago');
    });

    it('14 days → "2 weeks ago"', () => {
      expect(formatRelativeWeeks(daysAgo(14), { verb: 'Applied' })).toBe('Applied 2 weeks ago');
    });

    it('21 days → "3 weeks ago"', () => {
      expect(formatRelativeWeeks(daysAgo(21), { verb: 'Applied' })).toBe('Applied 3 weeks ago');
    });

    it('27 days → "3 weeks ago" (just below the 30-day fallback)', () => {
      expect(formatRelativeWeeks(daysAgo(27), { verb: 'Applied' })).toBe('Applied 3 weeks ago');
    });
  });

  describe('other bands are unchanged', () => {
    it('today / yesterday / N days ago keep the verb prefix', () => {
      expect(formatRelativeWeeks(daysAgo(0), { verb: 'Applied' })).toBe('Applied today');
      expect(formatRelativeWeeks(daysAgo(1), { verb: 'Applied' })).toBe('Applied yesterday');
      expect(formatRelativeWeeks(daysAgo(3), { verb: 'Applied' })).toBe('Applied 3 days ago');
    });

    it('≥30 days falls back to a month-year label', () => {
      const label = formatRelativeWeeks(daysAgo(60), { verb: 'Applied' });
      expect(label.startsWith('Applied ')).toBe(true);
      expect(label).not.toMatch(/week|day|today|yesterday/);
    });

    it('empty input yields an empty string', () => {
      expect(formatRelativeWeeks('', { verb: 'Applied' })).toBe('');
    });
  });

  describe('capitalize option (TypedDisplay, no verb)', () => {
    it('capitalises today / yesterday and still pluralises weeks', () => {
      expect(formatRelativeWeeks(daysAgo(0), { capitalize: true })).toBe('Today');
      expect(formatRelativeWeeks(daysAgo(1), { capitalize: true })).toBe('Yesterday');
      expect(formatRelativeWeeks(daysAgo(10), { capitalize: true })).toBe('1 week ago');
      expect(formatRelativeWeeks(daysAgo(14), { capitalize: true })).toBe('2 weeks ago');
    });
  });
});
