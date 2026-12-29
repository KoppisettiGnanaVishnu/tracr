// Tracr — Recurrence Engine (Security Memory)
//
// Remembers every vulnerability pattern Tracr has ever seen in a repository
// and detects when one comes back.
//
// The key idea: a stateless reviewer sees "SQL injection on line 24". Tracr
// sees "SQL injection on line 24 — the same pattern was introduced in PR #42,
// fixed in PR #57, and has now returned for the second time."
//
// Matching happens BEFORE the current occurrence is recorded, so a finding is
// compared against genuine history, not against itself.

import {
  getFindingHistory,
  upsertFindingHistory,
  getRecurrenceStats,
  getRecurringFindings,
} from "../database/db.js";

import { patternHash } from "./pattern.js";

/**
 * Match a finding against accumulated repository history.
 *
 * Must be called before `recordRecurrence` for the same finding.
 *
 * @param {object} opts
 * @param {string} opts.owner
 * @param {string} opts.repo
 * @param {object} opts.finding  - finding with `ruleId` + `matchedText`
 * @param {number|null} opts.scanId
 * @param {number|null} opts.prNumber
 * @returns {Promise<object>} recurrence descriptor (always safe to attach)
 */
export async function matchRecurrence({ owner, repo, finding, scanId, prNumber }) {
  const { patternHash: hash, normalizedSnippet } = patternHash(
    finding.ruleId,
    finding.matchedText
  );

  const prior =
    (await getFindingHistory.get(owner, repo, finding.ruleId, hash)) ?? null;

  // A finding is a recurrence only if it was seen in a *different* scan and a
  // *different* PR. This avoids flagging synchronize re-scans of the same PR.
  const isRecurrence =
    !!prior &&
    prior.last_scan_id !== scanId &&
    prior.last_pr_number !== prNumber;

  return {
    isRecurrence,
    timesSeenBefore: prior?.occurrences ?? 0,
    reintroducedCount: prior?.reintroduced_count ?? 0,
    firstSeenAt: prior?.first_seen_at ?? null,
    firstPrNumber: prior?.first_pr_number ?? null,
    firstAuthor: prior?.first_author ?? null,
    lastSeenAt: prior?.last_seen_at ?? null,
    lastPrNumber: prior?.last_pr_number ?? null,
    lastAuthor: prior?.last_author ?? null,
    patternHash: hash,
    normalizedSnippet,
  };
}

/**
 * Persist the current occurrence into repository history.
 *
 * Call after `matchRecurrence`.
 *
 * @param {object} opts
 * @param {string} opts.owner
 * @param {string} opts.repo
 * @param {object} opts.finding
 * @param {number|null} opts.scanId
 * @param {number|null} opts.prNumber
 * @param {string|null} opts.author
 * @param {object} opts.recurrence - result of `matchRecurrence`
 */
export async function recordRecurrence({
  owner,
  repo,
  finding,
  scanId,
  prNumber,
  author,
  recurrence,
}) {
  await upsertFindingHistory.run({
    owner,
    repo,
    rule_id: finding.ruleId,
    pattern_hash: recurrence.patternHash,
    normalized_snippet: recurrence.normalizedSnippet,
    sample_file: finding.file,
    pr_number: prNumber ?? null,
    author: author ?? null,
    scan_id: scanId ?? null,
  });
}

/**
 * Repository-level Security Memory metrics.
 *
 * @param {string} owner
 * @param {string} repo
 * @returns {Promise<{ totalPatterns: number, recurringPatterns: number, recurrenceRate: number, totalReintroductions: number }>}
 */
export async function getRepoRecurrenceSummary(owner, repo) {
  const row = (await getRecurrenceStats.get(owner, repo)) ?? {};

  const totalPatterns = row.total_patterns ?? 0;
  const recurringPatterns = row.recurring_patterns ?? 0;

  return {
    totalPatterns,
    recurringPatterns,
    recurrenceRate:
      totalPatterns > 0
        ? Math.round((recurringPatterns / totalPatterns) * 100)
        : 0,
    totalReintroductions: row.total_reintroductions ?? 0,
  };
}

/**
 * Most recurrent patterns for a repository (for dashboards later).
 *
 * @param {string} owner
 * @param {string} repo
 * @param {number} [limit]
 * @returns {Promise<Array<object>>}
 */
export function getTopRecurringPatterns(owner, repo, limit = 20) {
  return getRecurringFindings.all(owner, repo, limit);
}
