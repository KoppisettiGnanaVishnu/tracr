import { App } from "@octokit/app";
import { Octokit } from "octokit";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

// Re-create __dirname for ESM
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// The GitHub App client is created lazily so that:
//   - importing this module never crashes (e.g. during tests, or on a fresh
//     clone where the local PEM is gitignored)
//   - the server can boot and serve /health even if credentials are missing
//   - missing credentials fail with a clear error at call time, not import time
let app = null;

function loadPrivateKey() {
  // Production (Render): GITHUB_PRIVATE_KEY
  if (process.env.GITHUB_PRIVATE_KEY) {
    return process.env.GITHUB_PRIVATE_KEY;
  }

  // Local: private/tracr-ai.2026-07-06.private-key.pem
  const keyPath = path.join(
    __dirname,
    "../private/tracr-ai.2026-07-06.private-key.pem"
  );

  try {
    return fs.readFileSync(keyPath, "utf8");
  } catch {
    throw new Error(
      "GitHub App private key not found. Set GITHUB_PRIVATE_KEY in the " +
        `environment or place a PEM at ${keyPath}.`
    );
  }
}

function getApp() {
  if (app) return app;

  if (!process.env.GITHUB_APP_ID) {
    throw new Error("GITHUB_APP_ID is not set.");
  }

  app = new App({
    appId: process.env.GITHUB_APP_ID,
    privateKey: loadPrivateKey(),
    clientId: process.env.GITHUB_CLIENT_ID,
    clientSecret: process.env.GITHUB_CLIENT_SECRET,
    Octokit,
  });

  return app;
}

export async function getInstallationOctokit(installationId) {
  return await getApp().getInstallationOctokit(installationId);
}
