import "dotenv/config";

import express from "express";

import apiRoutes from "./routes/api.js";
import webhookRoutes from "./routes/webhook.js";
import { requireApiToken } from "./middleware/auth.js";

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

app.listen(PORT, () => {
  console.log(`🚀 Tracr backend listening on port ${PORT}`);
});