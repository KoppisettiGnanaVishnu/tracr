// Tracr — Backfill planning (pure)
//
// Given a list of closed pull requests, decide which ones to replay so the
// Security Memory history is seeded in the correct chronological order.
//
// Kept dependency-free so it can be unit tested without GitHub credentials or
// a database connection.

export const DEFAULT_MAX_PRS = 20;
export const MAX_PRS_LIMIT = 100;

/**
 * Pick the most recent merged PRs, then return them oldest-first so that
 * recurrence history is rebuilt in the order it actually happened.
 *
 * @param {Array<object>} pulls - PR objects from the GitHub API
 * @param {number} [maxPrs]
 * @returns {Array<object>} merged PRs, ascending by merge time
 */
export function selectBackfillCandidates(pulls, maxPrs = DEFAULT_MAX_PRS) {
  const requested = Number(maxPrs);
  const limit = Number.isFinite(requested) && requested > 0
    ? Math.min(Math.floor(requested), MAX_PRS_LIMIT)
    : DEFAULT_MAX_PRS;

  return (Array.isArray(pulls) ? pulls : [])
    .filter((pr) => pr && pr.merged_at)
    // Most recent merges first, then take the top N…
    .sort((a, b) => new Date(b.merged_at) - new Date(a.merged_at))
    .slice(0, limit)
    // …then replay oldest → newest.
    .sort((a, b) => new Date(a.merged_at) - new Date(b.merged_at));
}
