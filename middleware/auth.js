// Tracr — API authentication
//
// Every /api route requires `Authorization: Bearer <TRACR_API_TOKEN>`.
// If the token is not configured the API is closed, not open: a missing
// environment variable must never expose scan data.

import crypto from "crypto";

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest();
}

export function requireApiToken(req, res, next) {
  const expected = process.env.TRACR_API_TOKEN;

  if (!expected) {
    return res.status(503).json({
      error: "API disabled: TRACR_API_TOKEN is not configured on the server",
    });
  }

  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");

  // Hashing gives equal-length buffers, which timingSafeEqual requires.
  if (!match || !crypto.timingSafeEqual(sha256(match[1]), sha256(expected))) {
    res.set("WWW-Authenticate", "Bearer");
    return res.status(401).json({ error: "Missing or invalid API token" });
  }

  next();
}
