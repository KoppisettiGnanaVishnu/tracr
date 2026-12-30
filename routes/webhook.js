import express from "express";
import crypto from "crypto";

import { scanPullRequest } from "../github/scanner.js";
import { createReview } from "../github/reviewer.js";
import { upsertInstallation, markUninstalled } from "../database/db.js";
import { backfillRepo } from "../services/backfill.js";

const router = express.Router();

// ==========================================
// Optional auto-backfill on install
// ==========================================
// Disabled by default. When TRACR_AUTO_BACKFILL=true, installs seed Security
// Memory from recent merged PRs. Both the repo count and PR count are bounded
// so a large installation cannot trigger an API storm.
function maybeAutoBackfill(repositories, installationId) {
  if (process.env.TRACR_AUTO_BACKFILL !== "true") return;
  if (!installationId || !Array.isArray(repositories) || repositories.length === 0) {
    return;
  }

  const maxRepos = Math.min(
    Number(process.env.TRACR_BACKFILL_MAX_REPOS) || 5,
    25
  );
  const maxPrs = Math.min(
    Number(process.env.TRACR_BACKFILL_MAX_PRS) || 10,
    50
  );

  for (const r of repositories.slice(0, maxRepos)) {
    const owner =
      r?.owner?.login ?? (r?.full_name ? r.full_name.split("/")[0] : null);
    const repo =
      r?.name ?? (r?.full_name ? r.full_name.split("/")[1] : null);

    if (!owner || !repo) continue;

    backfillRepo({ owner, repo, installationId, maxPrs })
      .then((summary) =>
        console.log(
          `✅ Auto-backfill ${owner}/${repo}: ` +
            `${summary.scanned} scanned, ${summary.findings} finding(s)`
        )
      )
      .catch((err) =>
        console.error(
          `⚠️  Auto-backfill ${owner}/${repo} failed: ${err.message}`
        )
      );
  }
}

// ==========================================
// Webhook Signature Verification
// ==========================================

/**
 * Verifies the X-Hub-Signature-256 header sent by GitHub.
 * This ensures the request genuinely comes from GitHub and not
 * an arbitrary third party posting to our /webhook endpoint.
 *
 * IMPORTANT: HMAC is computed over the exact raw request bytes GitHub sent.
 * Re-serializing req.body would change formatting and break valid signatures.
 *
 * Returns true if valid, false otherwise.
 */
function verifyWebhookSignature(req) {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;

  const signature = req.headers["x-hub-signature-256"];

  if (!signature) {
    console.error("❌ No X-Hub-Signature-256 header present");
    return false;
  }

  // Prefer the raw bytes captured by express.json({ verify }) in index.js.
  const payload = Buffer.isBuffer(req.rawBody)
    ? req.rawBody
    : Buffer.from(JSON.stringify(req.body ?? {}));

  const expected = `sha256=${crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("hex")}`;

  // Use timingSafeEqual to prevent timing attacks
  try {
    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length) return false;
    return crypto.timingSafeEqual(sigBuf, expBuf);
  } catch {
    return false;
  }
}

/* =========================================================
   GitHub Webhook — Main Entry Point
   Handles: pull_request, installation, installation_repositories
========================================================= */

router.post("/webhook", async (req, res) => {
  // ── 0. Verify webhook signature ─────────────────────────────────────────────
  // Without a secret nothing can be verified, so refuse rather than trust.
  if (!process.env.GITHUB_WEBHOOK_SECRET) {
    console.error("❌ GITHUB_WEBHOOK_SECRET is not set — webhook rejected");
    return res.status(503).json({
      error: "Webhook disabled: GITHUB_WEBHOOK_SECRET is not configured on the server",
    });
  }

  if (!verifyWebhookSignature(req)) {
    console.error("❌ Webhook signature verification FAILED — request rejected");
    return res.status(401).json({ error: "Invalid webhook signature" });
  }

  // Respond immediately so GitHub doesn't retry the delivery
  res.sendStatus(200);

  const event = req.headers["x-github-event"];
  const action = req.body.action;

  console.log("\n========================================");
  console.log("🚀 Webhook Received");
  console.log("========================================");
  console.log("Event :", event);
  console.log("Action:", action);

  // ──────────────────────────────────────────────────────────────────────────
  // Handle: installation events — track installs/uninstalls
  // ──────────────────────────────────────────────────────────────────────────
  if (event === "installation") {
    const installationId = req.body.installation?.id;
    const owner = req.body.installation?.account?.login;
    const ownerType = req.body.installation?.account?.type;

    if (action === "created") {
      try {
        await upsertInstallation.run({
          installation_id: installationId,
          owner,
          owner_type: ownerType,
        });
        console.log(`✅ Installation recorded: ${owner} (id=${installationId})`);
      } catch (err) {
        console.error("⚠️  Failed to record installation:", err.message);
      }

      // Seed Security Memory from recent merged PRs (opt-in via env).
      maybeAutoBackfill(req.body.repositories, installationId);
    } else if (action === "deleted") {
      try {
        await markUninstalled.run(installationId);
        console.log(`🗑️  Installation marked as removed: ${owner} (id=${installationId})`);
      } catch (err) {
        console.error("⚠️  Failed to update installation:", err.message);
      }
    }

    return;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Handle: installation_repositories — backfill newly added repos
  // ──────────────────────────────────────────────────────────────────────────
  if (event === "installation_repositories") {
    if (action === "added") {
      maybeAutoBackfill(
        req.body.repositories_added,
        req.body.installation?.id
      );
    }
    return;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Handle: pull_request events — the main scan flow
  // ──────────────────────────────────────────────────────────────────────────
  if (event !== "pull_request") {
    console.log(`❌ Ignored (Unhandled event: ${event})`);
    return;
  }

  const allowedActions = ["opened", "synchronize", "reopened"];

  if (!allowedActions.includes(action)) {
    console.log(`❌ Ignored (Unsupported PR action: ${action})`);
    return;
  }

  try {
    const owner = req.body.repository.owner.login;
    const repo = req.body.repository.name;
    const pullNumber = req.body.pull_request.number;
    const installationId = req.body.installation?.id;

    console.log("\n========== Pull Request ==========");
    console.log("Repository      :", `${owner}/${repo}`);
    console.log("PR Number       :", pullNumber);
    console.log("Installation ID :", installationId);
    console.log("Sender          :", req.body.sender.login);
    console.log("==================================");

    console.log("\n🔍 Starting PR scan...");

    // ── Scan the PR ─────────────────────────────────────────────────────────
    const report = await scanPullRequest(
      owner,
      repo,
      pullNumber,
      installationId
    );

    console.log("\n========== SCAN COMPLETE ==========");
    console.log(`Files:     ${report.filesScanned}`);
    console.log(`Findings:  ${report.findings.length}`);
    console.log(`Risk:      ${report.riskLevel}`);
    console.log(`Score:     ${report.trustScoreResult.score}/100 (${report.trustScoreResult.grade})`);
    console.log("===================================");

    // ── Post review to GitHub ────────────────────────────────────────────────
    console.log("\n💬 Posting review to GitHub...");

    await createReview(
      owner,
      repo,
      pullNumber,
      installationId,
      report
    );

    console.log("✅ Review posted. Scan complete.");

  } catch (err) {
    console.error("\n❌ WEBHOOK PROCESSING ERROR");
    console.error("--------------------------------");
    console.error("Message:", err.message);
    if (err.status)          console.error("Status:", err.status);
    if (err.response?.data)  console.error("GitHub Response:", err.response.data);
    console.error("Stack:", err.stack);
    console.error("--------------------------------");
  }
});

export default router;