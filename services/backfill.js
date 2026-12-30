// Tracr — Backfill (Security Memory)
//
// Seeds a repository's Security Memory by replaying recent merged PRs.
//
// Why this matters: the live scanner only sees PRs that happen *after* Tracr
// is installed. Without a backfill, a brand-new install has no history, so the
// most compelling feature ("this issue keeps coming back") has nothing to say.
//
// Backfill is deliberately cheap and quiet:
//   - merged PRs only
//   - no AI enrichment (no Gemini cost, no latency)
//   - no AST/source fetching (fewer GitHub API calls)
//   - no PR comments posted (we never call the reviewer)
//   - processes oldest → newest so recurrence counts are correct

import { getInstallationOctokit } from "../github/auth.js";
import { scanPullRequest } from "../github/scanner.js";
import { getScanByPr } from "../database/db.js";
import {
  selectBackfillCandidates,
  DEFAULT_MAX_PRS,
} from "./backfillPlan.js";

const INTER_PR_DELAY_MS = 250;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Replay recent merged PRs to seed Security Memory for a repository.
 *
 * @param {object} opts
 * @param {string} opts.owner
 * @param {string|number} opts.installationId
 * @param {string} opts.repo
 * @param {number} [opts.maxPrs]     - how many merged PRs to replay
 * @param {boolean} [opts.rescan]    - re-scan PRs that already have a scan row
 * @param {number} [opts.delayMs]    - pause between PRs (be gentle on the API)
 * @param {(progress: object) => void} [opts.onProgress]
 * @returns {Promise<object>} summary
 */
export async function backfillRepo({
  owner,
  repo,
  installationId,
  maxPrs = DEFAULT_MAX_PRS,
  rescan = false,
  delayMs = INTER_PR_DELAY_MS,
  onProgress,
  // Injectable dependencies (used by tests; production uses the defaults).
  octokit: octokitOverride = null,
  scanFn = scanPullRequest,
  hasExistingScan = async (o, r, n) => Boolean(await getScanByPr.get(o, r, n)),
} = {}) {
  if (!owner || !repo) {
    throw new Error("backfillRepo requires owner and repo");
  }
  if (!installationId) {
    throw new Error("backfillRepo requires an installationId");
  }

  const startedAt = Date.now();
  const octokit =
    octokitOverride ?? (await getInstallationOctokit(installationId));

  // One bounded page is enough for a backfill. We deliberately do not paginate
  // every closed PR in a large repository.
  const { data: pulls } = await octokit.rest.pulls.list({
    owner,
    repo,
    state: "closed",
    sort: "updated",
    direction: "desc",
    per_page: Math.min(Math.max(Number(maxPrs) * 3, 30), 100),
  });

  const candidates = selectBackfillCandidates(pulls, maxPrs);

  const summary = {
    owner,
    repo,
    installationId,
    candidates: candidates.length,
    scanned: 0,
    skipped: 0,
    failed: 0,
    findings: 0,
    errors: [],
    durationMs: 0,
  };

  for (const pr of candidates) {
    try {
      if (!rescan && (await hasExistingScan(owner, repo, pr.number))) {
        summary.skipped++;
        onProgress?.({ pullNumber: pr.number, status: "skipped" });
        continue;
      }

      const report = await scanFn(
        owner,
        repo,
        pr.number,
        installationId,
        {
          skipAi: true,
          skipAst: true,
          quiet: true,
          source: "backfill",
          pr,
        }
      );

      summary.scanned++;
      summary.findings += report.findings.length;
      onProgress?.({
        pullNumber: pr.number,
        status: "scanned",
        findings: report.findings.length,
        mergedAt: pr.merged_at,
      });
    } catch (err) {
      summary.failed++;
      summary.errors.push({ pullNumber: pr.number, error: err.message });
      onProgress?.({
        pullNumber: pr.number,
        status: "failed",
        error: err.message,
      });
    }

    if (delayMs > 0) await sleep(delayMs);
  }

  summary.durationMs = Date.now() - startedAt;
  return summary;
}
