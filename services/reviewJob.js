// Tracr — runs one queued PR review: scan, then post to GitHub.

import { scanPullRequest } from "../github/scanner.js";
import { createReview, hasReviewWithMarker } from "../github/reviewer.js";

export async function processReviewJob(job) {
  const { owner, repo, pull_number: pullNumber, installation_id: installationId } = job;

  // Hidden in the review, so a retry can tell whether an earlier attempt
  // posted it and died before the job was marked as done.
  const marker = `<!-- tracr-job:${job.id} -->`;

  if (
    job.attempts > 1 &&
    (await hasReviewWithMarker(owner, repo, pullNumber, installationId, marker))
  ) {
    console.log(`⏭  Review for ${owner}/${repo}#${pullNumber} was already posted`);
    return;
  }

  const report = await scanPullRequest(owner, repo, pullNumber, installationId);
  await createReview(owner, repo, pullNumber, installationId, report, marker);
}
