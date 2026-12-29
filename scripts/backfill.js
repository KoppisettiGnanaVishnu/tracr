#!/usr/bin/env node
// Tracr — Security Memory backfill CLI
//
// Seeds recurrence history by replaying recent merged PRs for a repository.
//
// Usage:
//   node scripts/backfill.js --owner acme --repo shop --max 20
//   npm run backfill -- --owner acme --repo shop --max 20
//
// Options:
//   --owner <login>          Repository owner (required)
//   --repo <name>            Repository name (required)
//   --installation <id>      GitHub App installation id (looked up if omitted)
//   --max <n>                Number of merged PRs to replay (default 20, max 100)
//   --rescan                 Re-scan PRs that already have a scan row
//   --delay <ms>             Pause between PRs (default 250)

import "dotenv/config";

import { backfillRepo } from "../services/backfill.js";
import { getInstallationByOwner } from "../database/db.js";

function parseArgs(argv) {
  const args = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;

    const key = token.slice(2);
    const next = argv[i + 1];

    if (!next || next.startsWith("--")) {
      args[key] = true;
      continue;
    }

    args[key] = next;
    i++;
  }

  return args;
}

function usage() {
  console.log(`
Tracr — backfill Security Memory

Usage:
  node scripts/backfill.js --owner <login> --repo <name> [options]

Options:
  --installation <id>   GitHub App installation id (looked up if omitted)
  --max <n>             Merged PRs to replay (default 20, max 100)
  --rescan              Re-scan PRs that already have a scan row
  --delay <ms>          Pause between PRs (default 250)
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const owner = args.owner;
  const repo = args.repo;

  if (!owner || !repo || args.help) {
    usage();
    process.exit(owner && repo ? 0 : 1);
  }

  let installationId = args.installation;

  if (!installationId) {
    const row = await getInstallationByOwner.get(owner);
    installationId = row?.installation_id;
  }

  if (!installationId) {
    console.error(
      `❌ No installation found for "${owner}". ` +
        `Pass --installation <id> or install the Tracr app on the org first.`
    );
    process.exit(1);
  }

  const maxPrs = args.max ? Number(args.max) : undefined;
  const delayMs = args.delay ? Number(args.delay) : undefined;

  console.log(
    `\n🔁 Backfilling Security Memory for ${owner}/${repo} ` +
      `(installation ${installationId})\n`
  );

  const summary = await backfillRepo({
    owner,
    repo,
    installationId,
    maxPrs,
    delayMs,
    rescan: Boolean(args.rescan),
    onProgress: (p) => {
      if (p.status === "scanned") {
        console.log(`  ✅ PR #${p.pullNumber} — ${p.findings} finding(s)`);
      } else if (p.status === "skipped") {
        console.log(`  ⏭  PR #${p.pullNumber} — already scanned`);
      } else if (p.status === "failed") {
        console.log(`  ❌ PR #${p.pullNumber} — ${p.error}`);
      }
    },
  });

  console.log(`\n──────── Backfill summary ────────`);
  console.log(`Candidates : ${summary.candidates}`);
  console.log(`Scanned    : ${summary.scanned}`);
  console.log(`Skipped    : ${summary.skipped}`);
  console.log(`Failed     : ${summary.failed}`);
  console.log(`Findings   : ${summary.findings}`);
  console.log(`Duration   : ${(summary.durationMs / 1000).toFixed(1)}s`);
  console.log(`──────────────────────────────────\n`);

  if (summary.errors.length > 0) {
    for (const e of summary.errors) {
      console.error(`  PR #${e.pullNumber}: ${e.error}`);
    }
  }

  process.exit(summary.failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("❌ Backfill crashed:", err);
  process.exit(1);
});
