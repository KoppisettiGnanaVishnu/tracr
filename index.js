import "dotenv/config";

import express from "express";

import apiRoutes from "./routes/api.js";
import webhookRoutes from "./routes/webhook.js";
import { requireApiToken } from "./middleware/auth.js";
import { startWorker } from "./services/jobQueue.js";
import { processReviewJob } from "./services/reviewJob.js";
import { closeDatabase } from "./database/db.js";

const app = express();

// Runs before body parsing so unauthenticated requests are rejected early.
// The webhook is not under /api; it is authenticated by its HMAC signature.
app.use("/api", requireApiToken);

// Capture the raw request body for GitHub webhook signature verification.
// The webhook must be verified against the exact bytes GitHub sent, not a
// re-serialized JSON string (whitespace/key order differences would break it).
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.static("public"));

// API Routes
app.use("/", apiRoutes);

// GitHub Webhook
app.use("/", webhookRoutes);

// Start Server
const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, () => {
  console.log(`🚀 Tracr backend listening on port ${PORT}`);
});

// Process queued reviews, including any left over from before a restart.
const worker = startWorker(processReviewJob, {
  leaseSeconds: Number(process.env.TRACR_JOB_LEASE_SECONDS) || undefined,
});

// Hosts send SIGTERM on deploy, then kill the process (after 30s on Render).
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, finishing running reviews...`);
  server.close();
  try {
    await worker.stop();
    await closeDatabase();
  } catch (err) {
    console.error("⚠️  Shutdown error:", err.message);
  }
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
