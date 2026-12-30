// ==========================================
// Tracr — Backfill orchestration test suite
//
// Exercises backfillRepo() with injected GitHub + scan dependencies so the
// ordering / skip / failure logic is verified without network access.
//
// Run with: node test/backfill-run.test.js
// ==========================================

import "./env.js";
import { backfillRepo } from "../services/backfill.js";

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ❌ ${name}`);
    console.log(`     → ${err.message}`);
    failed++;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message || "Assertion failed");
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected "${expected}", got "${actual}"`);
  }
}

// Minimal fake PR fixtures
function pr(number, mergedAt) {
  return {
    number,
    merged_at: mergedAt,
    head: { sha: `sha-${number}` },
    base: { sha: `base-${number}` },
    user: { login: "dev" },
    title: `PR ${number}`,
    body: "",
    html_url: `https://example.com/pull/${number}`,
    created_at: mergedAt,
  };
}

const pulls = [
  pr(1, "2025-01-01T00:00:00Z"),
  pr(2, "2025-02-01T00:00:00Z"),
  pr(3, "2025-03-01T00:00:00Z"),
  pr(4, "2025-04-01T00:00:00Z"),
  pr(5, "2025-05-01T00:00:00Z"),
];

function fakeOctokit(list = pulls) {
  return {
    rest: {
      pulls: {
        list: async () => ({ data: list }),
      },
    },
  };
}

function options(overrides = {}) {
  return {
    owner: "acme",
    repo: "shop",
    installationId: 123,
    delayMs: 0,
    octokit: fakeOctokit(),
    hasExistingScan: () => false,
    scanFn: async () => ({ findings: [{ ruleId: "x" }, { ruleId: "y" }] }),
    ...overrides,
  };
}

console.log("\n══════════════════════════════════════════");
console.log("  Suite 1: backfill orchestration");
console.log("══════════════════════════════════════════");

await test("Processes merged PRs oldest-first", async () => {
  const calls = [];
  const summary = await backfillRepo(
    options({
      scanFn: async (owner, repo, number) => {
        calls.push(number);
        return { findings: [] };
      },
    })
  );

  assertEqual(calls.join(","), "1,2,3,4,5", "scan order");
  assertEqual(summary.scanned, 5, "scanned");
  assertEqual(summary.skipped, 0, "skipped");
  assertEqual(summary.failed, 0, "failed");
});

await test("Respects maxPrs and keeps the most recent", async () => {
  const calls = [];
  await backfillRepo(
    options({
      maxPrs: 2,
      scanFn: async (owner, repo, number) => {
        calls.push(number);
        return { findings: [] };
      },
    })
  );

  assertEqual(calls.join(","), "4,5", "should scan only the two most recent");
});

await test("Skips PRs that already have a scan", async () => {
  const calls = [];
  const summary = await backfillRepo(
    options({
      hasExistingScan: (owner, repo, number) => number === 2,
      scanFn: async (owner, repo, number) => {
        calls.push(number);
        return { findings: [] };
      },
    })
  );

  assertEqual(calls.join(","), "1,3,4,5", "skipped PR 2");
  assertEqual(summary.skipped, 1, "skipped count");
  assertEqual(summary.scanned, 4, "scanned count");
});

await test("Rescan re-processes existing PRs", async () => {
  const calls = [];
  await backfillRepo(
    options({
      rescan: true,
      hasExistingScan: () => true,
      scanFn: async (owner, repo, number) => {
        calls.push(number);
        return { findings: [] };
      },
    })
  );

  assertEqual(calls.length, 5, "all PRs should be re-scanned");
});

await test("Continues after a single PR failure", async () => {
  const calls = [];
  const summary = await backfillRepo(
    options({
      scanFn: async (owner, repo, number) => {
        calls.push(number);
        if (number === 2) throw new Error("boom");
        return { findings: [] };
      },
    })
  );

  assertEqual(summary.failed, 1, "failed count");
  assertEqual(summary.errors[0].pullNumber, 2, "failed PR");
  assertEqual(summary.scanned, 4, "other PRs still scanned");
  assertEqual(calls.join(","), "1,2,3,4,5", "should keep going after failure");
});

await test("Passes the backfill options through to the scanner", async () => {
  let captured = null;
  await backfillRepo(
    options({
      maxPrs: 1,
      scanFn: async (owner, repo, number, installationId, scanOptions) => {
        captured = { owner, repo, number, installationId, scanOptions };
        return { findings: [] };
      },
    })
  );

  assert(captured, "scanFn should have been called");
  assertEqual(captured.owner, "acme", "owner");
  assertEqual(captured.repo, "shop", "repo");
  assertEqual(captured.installationId, 123, "installationId");
  assertEqual(captured.scanOptions.skipAi, true, "skipAi");
  assertEqual(captured.scanOptions.skipAst, true, "skipAst");
  assertEqual(captured.scanOptions.quiet, true, "quiet");
  assertEqual(captured.scanOptions.source, "backfill", "source");
  assert(captured.scanOptions.pr, "should pass the PR object");
});

await test("Aggregates findings and reports progress", async () => {
  const events = [];
  const summary = await backfillRepo(
    options({
      maxPrs: 3,
      onProgress: (p) => events.push(p.status),
    })
  );

  assertEqual(summary.findings, 6, "2 findings × 3 PRs");
  assertEqual(events.filter((s) => s === "scanned").length, 3, "progress events");
});

await test("Throws on missing owner, repo or installation", async () => {
  let threw = 0;
  for (const bad of [
    { repo: "x", installationId: 1 },
    { owner: "x", installationId: 1 },
    { owner: "x", repo: "y" },
  ]) {
    try {
      await backfillRepo({ ...bad, delayMs: 0, octokit: fakeOctokit() });
    } catch {
      threw++;
    }
  }
  assertEqual(threw, 3, "all invalid inputs should throw");
});

console.log("\n══════════════════════════════════════════");
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log("══════════════════════════════════════════\n");

if (failed > 0) {
  console.log("❌ Some tests failed. Fix issues before committing.\n");
  process.exit(1);
} else {
  console.log("✅ All tests passed! Safe to commit.\n");
  process.exit(0);
}
