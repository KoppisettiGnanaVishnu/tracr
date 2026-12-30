import "dotenv/config";

import { getInstallationOctokit } from "./auth.js";
import { scanPatch, summarizeRisk } from "../services/riskScanner.js";
import { calculateTrustScore } from "../services/trustScore.js";
import {
  insertScan,
  insertFinding,
  insertFindingOrigin,
  lockRepoHistory,
  withTransaction,
  withSavepoint,
} from "../database/db.js";
import { getContext } from "../services/astContext.js";
import { enrichFindings } from "../services/aiExplainer.js";
import { redactFinding, redactSecrets } from "../services/redact.js";
import { getPullRequestOrigin } from "../services/provenance.js";
import {
  matchRecurrence,
  recordRecurrence,
  getRepoRecurrenceSummary,
} from "../services/recurrence.js";

// ==========================================
// Tracr — PR Scanner (Phase 2)
//
// Pipeline:
//   1. Fetch PR metadata (commit SHA, changed files + patches)
//   2. Scan each file's patch line-by-line → per-line findings
//   3. Fetch full file source → extract AST context per finding
//   4. AI explain findings (Gemini) — async, batched, graceful fallback
//   5. Calculate weighted trust score
//   6. Persist scan + enriched findings to DB
//   7. Return full report for reviewer to post
// ==========================================

/**
 * Scan a Pull Request and return a complete report.
 *
 * @param {string} owner
 * @param {string} repo
 * @param {number} pullNumber
 * @param {string} installationId
 * @param {object} [options]
 * @param {boolean} [options.skipAi]    - skip Gemini enrichment (backfill)
 * @param {boolean} [options.skipAst]   - skip source fetch + AST context (backfill)
 * @param {boolean} [options.quiet]     - suppress per-file progress logs
 * @param {string}  [options.source]    - "webhook" | "manual" | "backfill"
 * @param {object}  [options.octokit]   - injectable GitHub client (tests)
 * @returns {Promise<Report>}
 */
export async function scanPullRequest(
  owner,
  repo,
  pullNumber,
  installationId,
  options = {}
) {
  const {
    skipAi = false,
    skipAst = false,
    quiet = false,
    source = "webhook",
    pr: prOverride = null,
    octokit: octokitOverride = null,
  } = options;

  const log = quiet ? () => {} : console.log;

  const octokit =
    octokitOverride ?? (await getInstallationOctokit(installationId));

  // ── 1. Fetch PR head SHA ────────────────────────────────────────────────────
  // Backfill already has the PR object from `pulls.list`, so it can pass it in
  // to avoid a redundant API call per PR.
  const pr =
    prOverride ??
    (
      await octokit.rest.pulls.get({
        owner,
        repo,
        pull_number: pullNumber,
      })
    ).data;

  const commitSha = pr.head.sha;
  const baseSha   = pr.base.sha;

  log(`\n📋 PR #${pullNumber} — Head: ${commitSha.slice(0, 7)} / Base: ${baseSha.slice(0, 7)}`);

  // ── 2. Fetch changed files with patches ─────────────────────────────────────
  // Paginate so large PRs (>100 files) are not silently truncated.
  const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
    owner,
    repo,
    pull_number: pullNumber,
    per_page: 100,
  });

  log(`📁 Files in PR: ${files.length}`);

  // ── 3. Scan each file line-by-line ──────────────────────────────────────────
  let allFindings = [];

  for (const file of files) {
    if (!file.patch) {
      log(`  ⏭  Skipping ${file.filename} (no patch — binary or empty)`);
      continue;
    }

    // Redact immediately: nothing after this point (AI, database, PR comments,
    // API) should ever hold the raw secret.
    const fileFindings = scanPatch(file.filename, file.patch).map(redactFinding);

    if (fileFindings.length > 0) {
      log(`  🔍 ${file.filename} → ${fileFindings.length} finding(s)`);
      fileFindings.forEach((f) =>
        log(`     Line ${f.line}: [${f.severity}] ${f.title}`)
      );
    } else {
      log(`  ✅ ${file.filename} — clean`);
    }

    allFindings = allFindings.concat(fileFindings);
  }

  // ── 4. AST context extraction ───────────────────────────────────────────────
  // Fetch the full source of each file that has findings, then extract context
  // around each finding's line number.
  //
  // We only fetch source for files that actually have findings to avoid
  // unnecessary API calls.

  const contextMap = new Map(); // Map<findingIndex, context>

  if (allFindings.length > 0 && !skipAst) {
    log(`\n🔬 Extracting AST context for ${allFindings.length} finding(s)...`);

    // Build a set of files we need to fetch
    const filesWithFindings = new Set(allFindings.map((f) => f.file));

    // Fetch source for each file in parallel (max 5 concurrent)
    const sourceCache = new Map(); // filename → source string

    const filesToFetch = files.filter(
      (f) => filesWithFindings.has(f.filename) && f.status !== "removed"
    );

    await Promise.all(
      filesToFetch.map(async (file) => {
        try {
          const { data: content } = await octokit.rest.repos.getContent({
            owner,
            repo,
            path: file.filename,
            ref:  commitSha, // fetch from the PR head commit
          });

          // content.content is base64-encoded
          if (content.encoding === "base64" && content.content) {
            const source = Buffer.from(content.content, "base64").toString("utf8");
            sourceCache.set(
              file.filename,
              redactSecrets(source, file.filename)
            );
            log(`  📄 Fetched source for ${file.filename} (${source.split("\n").length} lines)`);
          }
        } catch (err) {
          // Non-fatal — file may be too large or unavailable; AST context simply won't be available
          console.warn(`  ⚠️  Could not fetch source for ${file.filename}: ${err.message}`);
        }
      })
    );

    // Now extract context for each finding
    for (let i = 0; i < allFindings.length; i++) {
      const finding = allFindings[i];
      const source  = sourceCache.get(finding.file) ?? null;
      const context = getContext(finding, source);
      contextMap.set(i, context);

      if (context.enclosingFunction) {
        log(
          `  🔬 [${finding.file}:${finding.line}] → inside \`${context.enclosingFunction.name}()\` (${context.fileCategory})`
        );
      }
    }
  }

  // ── 5. AI enrichment ────────────────────────────────────────────────────────
  // Call Gemini to generate context-aware explanations and fix suggestions.
  // This step is fully async and degrades gracefully if GEMINI_API_KEY is missing.

  let enrichedFindings;

  if (skipAi) {
    log(`\n🤖 AI enrichment skipped (source=${source}).`);
    enrichedFindings = allFindings.map((f) => ({
      ...f,
      aiExplanation: null,
      aiFix: null,
    }));
  } else {
    log(`\n🤖 Starting AI enrichment...`);
    enrichedFindings = await enrichFindings(allFindings, contextMap);
  }

  // ── 5b. Provenance (Security Memory) ───────────────────────────────────────
  // Resolve the PR/commit/author/AI origin once per scan. All findings in this
  // scan share the same origin because we only scan newly added lines.
  let origin = null;
  try {
    origin = await getPullRequestOrigin(octokit, {
      owner,
      repo,
      pullNumber,
      commitSha,
      pr,
    });
    log(
      `  🧬 Origin: PR #${origin.prNumber} by @${origin.author}` +
        (origin.aiAssisted ? ` (AI-assisted: ${origin.aiSource})` : "")
    );
  } catch (err) {
    console.warn(`  ⚠️  Provenance lookup failed: ${err.message}`);
  }

  // ── 6. Risk summary & trust score ───────────────────────────────────────────
  const { riskLevel } = summarizeRisk(enrichedFindings);
  const trustScoreResult = calculateTrustScore(enrichedFindings, files.length);

  const severityCounts = { HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 };
  for (const f of enrichedFindings) {
    severityCounts[f.severity] = (severityCounts[f.severity] ?? 0) + 1;
  }

  log(
    `\n📊 Risk: ${riskLevel} | Trust Score: ${trustScoreResult.score}/100 (${trustScoreResult.grade})`
  );
  log(
    `   Findings: ${enrichedFindings.length} total (HIGH: ${severityCounts.HIGH}, MEDIUM: ${severityCounts.MEDIUM}, LOW: ${severityCounts.LOW})`
  );

  // ── 7. Persist to database ──────────────────────────────────────────────────
  let scanId = null;

  let persisted = 0;

  try {
    // All or nothing, and serialised per repository so that recurrence is
    // always judged against complete history.
    scanId = await withTransaction(async () => {
      await lockRepoHistory.run({ owner, repo });

      const scanRow = await insertScan.get({
        installation_id: installationId ?? null,
        owner,
        repo,
        pull_number:    pullNumber,
        commit_sha:     commitSha,
        files_scanned:  files.length,
        findings_count: enrichedFindings.length,
        high_count:     severityCounts.HIGH,
        medium_count:   severityCounts.MEDIUM,
        low_count:      severityCounts.LOW,
        info_count:     severityCounts.INFO,
        risk_level:     riskLevel,
        trust_score:    trustScoreResult.score,
        source,
      });

      const newScanId = scanRow.id;

      for (const finding of enrichedFindings) {
        try {
          await withSavepoint(async () => {
            // Match against history BEFORE recording this occurrence, so a
            // finding is never compared against itself.
            const recurrence = await matchRecurrence({
              owner,
              repo,
              finding,
              scanId: newScanId,
              prNumber: pullNumber,
            });

            const inserted = await insertFinding.get({
              scan_id:        newScanId,
              rule_id:        finding.ruleId,
              file:           finding.file,
              line:           finding.line,
              matched_text:   finding.matchedText,
              severity:       finding.severity,
              title:          finding.title,
              message:        finding.message,
              confidence:     finding.confidence,
              cwe:            finding.cwe ?? null,
              pattern_hash:   recurrence.patternHash,
              ai_explanation: finding.aiExplanation ?? null,
              ai_why_risky:   finding.aiWhyRisky ?? null,
              ai_fix:         finding.aiFix ?? null,
            });

            await insertFindingOrigin.run({
              finding_id:  inserted.id,
              owner,
              repo,
              rule_id:     finding.ruleId,
              pattern_hash: recurrence.patternHash,
              file:        finding.file,
              line:        finding.line,
              commit_sha:  origin?.commitSha ?? commitSha,
              pr_number:   origin?.prNumber ?? pullNumber,
              author:      origin?.author ?? null,
              authored_at: origin?.authoredAt ?? null,
              ai_assisted: origin?.aiAssisted ? 1 : 0,
              ai_source:   origin?.aiSource ?? null,
              pr_title:    origin?.prTitle ?? null,
              pr_url:      origin?.prUrl ?? null,
            });

            await recordRecurrence({
              owner,
              repo,
              finding,
              scanId: newScanId,
              prNumber: pullNumber,
              author: origin?.author ?? null,
              recurrence,
            });

            // Attach for the report and comment formatter.
            finding.recurrence = recurrence;
            finding.origin = origin;
          });

          persisted++;
        } catch (findingErr) {
          // One bad row must not abort the rest of the scan.
          console.error(
            `  ⚠️  Failed to persist finding [${finding.ruleId}] ` +
              `${finding.file}:${finding.line}: ${findingErr.message}`
          );
        }
      }

      return newScanId;
    });

    log(`💾 Scan persisted (id=${scanId})`);
    log(`💾 ${persisted}/${enrichedFindings.length} finding(s) persisted.`);
  } catch (dbErr) {
    console.error("⚠️  DB write failed:", dbErr.message);
  }

  // Ensure every finding carries its origin in the report, even if the DB
  // write failed (the PR comment should still show provenance).
  for (const finding of enrichedFindings) {
    if (!finding.origin) finding.origin = origin;
  }

  // ── 7b. Repository-level Security Memory summary ────────────────────────────
  let recurrenceSummary = null;
  try {
    recurrenceSummary = await getRepoRecurrenceSummary(owner, repo);
    if (recurrenceSummary.totalPatterns > 0) {
      log(
        `🧠 Security Memory: ${recurrenceSummary.recurringPatterns}/${recurrenceSummary.totalPatterns} ` +
          `patterns recurring (${recurrenceSummary.recurrenceRate}%), ` +
          `${recurrenceSummary.totalReintroductions} reintroduction(s)`
      );
    }
  } catch (err) {
    console.warn(`⚠️  Recurrence summary failed: ${err.message}`);
  }

  // ── 8. Build and return the full report ─────────────────────────────────────
  return {
    scanId,
    repository:       `${owner}/${repo}`,
    pullRequest:      pullNumber,
    commitSha,
    filesScanned:     files.length,
    findings:         enrichedFindings,
    riskLevel,
    trustScoreResult,
    recurrenceSummary,
    origin,
    // Legacy fields
    issues:     enrichedFindings,
    trustScore: trustScoreResult.score,
  };
}