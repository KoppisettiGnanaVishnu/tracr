// Tracr — Provenance (Security Memory)
//
// Resolves *where a finding came from*: the PR, commit, author, timestamp and
// whether the code was AI-assisted. This is the "life story" that stateless
// reviewers cannot produce.
//
// Design notes:
//   - Provenance lookups are best-effort. A GitHub API failure must never
//     break a scan; the caller degrades to PR-level metadata.
//   - AI attribution is trailer-based for the MVP (commit trailers and PR
//     bodies). It is a signal, not a guarantee, and is labelled as such.
//   - This module deliberately has no database dependency so its pure helpers
//     are easy to unit test.

// Known coding agents and how they tend to appear in commit/PR metadata.
// Ordered most-specific first.
const AI_PATTERNS = [
  { source: "GitHub Copilot", re: /co-authored-by:\s*.*copilot/i },
  { source: "GitHub Copilot", re: /\bgenerated-by:\s*copilot/i },
  { source: "Cursor", re: /co-authored-by:\s*.*cursor/i },
  { source: "Claude", re: /co-authored-by:\s*.*claude/i },
  { source: "Devin", re: /co-authored-by:\s*.*devin/i },
  { source: "Aider", re: /co-authored-by:\s*.*aider/i },
  { source: "Codeium", re: /co-authored-by:\s*.*codeium/i },
  {
    source: "Unknown AI agent",
    re: /\bassisted-by:\s*.*(copilot|cursor|claude|devin|aider|codeium|gpt|gemini)/i,
  },
];

/**
 * Detect whether a commit message / PR body indicates AI assistance.
 *
 * @param {string} text - combined commit message + PR body
 * @returns {{ aiAssisted: boolean, aiSource: string|null }}
 */
export function detectAiAssist(text) {
  const haystack = String(text ?? "");

  for (const { source, re } of AI_PATTERNS) {
    if (re.test(haystack)) return { aiAssisted: true, aiSource: source };
  }

  // Fallback: explicit co-author/bot reference to a known agent.
  if (
    /\bcopilot\b/i.test(haystack) &&
    /\b(co-authored|generated|assisted)\b/i.test(haystack)
  ) {
    return { aiAssisted: true, aiSource: "GitHub Copilot" };
  }

  return { aiAssisted: false, aiSource: null };
}

/**
 * Resolve the origin of the current PR's findings.
 *
 * @param {import("octokit").Octokit} octokit - installation-scoped client
 * @param {object} opts
 * @param {string} opts.owner
 * @param {string} opts.repo
 * @param {number} opts.pullNumber
 * @param {string} opts.commitSha
 * @param {object} [opts.pr] - already-fetched PR object (avoids a duplicate call)
 * @returns {Promise<object>} origin descriptor
 */
export async function getPullRequestOrigin(
  octokit,
  { owner, repo, pullNumber, commitSha, pr }
) {
  let pull = pr ?? null;

  if (!pull) {
    const { data } = await octokit.rest.pulls.get({
      owner,
      repo,
      pull_number: pullNumber,
    });
    pull = data;
  }

  let author = pull.user?.login ?? null;
  let authoredAt = pull.created_at ?? null;
  let commitMessage = "";

  try {
    const { data: commit } = await octokit.rest.repos.getCommit({
      owner,
      repo,
      ref: commitSha,
    });
    author = commit.author?.login ?? commit.commit?.author?.name ?? author;
    authoredAt = commit.commit?.author?.date ?? authoredAt;
    commitMessage = commit.commit?.message ?? "";
  } catch (err) {
    // Best-effort: PR metadata is enough to proceed.
  }

  const { aiAssisted, aiSource } = detectAiAssist(
    `${commitMessage}\n${pull.body ?? ""}`
  );

  return {
    commitSha,
    prNumber: pullNumber,
    author: author ?? "unknown",
    authoredAt,
    aiAssisted,
    aiSource,
    prTitle: pull.title ?? null,
    prUrl: pull.html_url ?? null,
    prMergedAt: pull.merged_at ?? null,
  };
}

/**
 * Human-readable origin summary for logs and comments.
 *
 * @param {object} origin
 * @returns {string}
 */
export function formatOriginLabel(origin) {
  if (!origin) return "Unknown origin";

  const parts = [];
  if (origin.prNumber) parts.push(`PR #${origin.prNumber}`);
  if (origin.author) parts.push(`by @${origin.author}`);
  if (origin.authoredAt) parts.push(`on ${String(origin.authoredAt).slice(0, 10)}`);

  return parts.join(" ");
}
