// Tracr — storage tests, run against both database drivers
// Run with: node test/database.test.js
//
// The parent process re-runs this file once per driver: PGlite (local) and
// `pg` (production) over a real socket.

import "./env.js";
import assert from "assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { fileURLToPath } from "url";

const self = fileURLToPath(import.meta.url);
const dbModule = new URL("../database/db.js", import.meta.url).href;

function runNode(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ❌ ${name}\n     → ${err.message}`);
    failed++;
  }
}

async function storageSuite() {
  // env.js cleared DATABASE_URL; the parent passes it under another name.
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "";

  const db = await import("../database/db.js");
  const { scanPullRequest } = await import("../github/scanner.js");
  const { formatInlineComment } = await import("../services/commentFormatter.js");
  const { getRepoRecurrenceSummary } = await import("../services/recurrence.js");

  const scan = (repo, number, files = ["a.js"]) =>
    scanPullRequest("o", repo, number, 1, {
      skipAi: true,
      skipAst: true,
      quiet: true,
      pr: { head: { sha: "a".repeat(40) }, base: { sha: "b".repeat(40) } },
      octokit: {
        paginate: async () =>
          files.map((filename) => ({
            filename,
            patch: '@@ -0,0 +1,1 @@\n+const password = "hunter2x";',
          })),
        rest: {
          pulls: {},
          repos: {
            getCommit: async () => ({
              data: { commit: { message: "x", author: { name: "dev", date: "2026-01-02T03:04:05Z" } } },
            }),
          },
        },
      },
    });

  await test("A scan is stored with its findings", async () => {
    const report = await scan("r1", 1);
    const saved = await db.getScanById.get(report.scanId);
    assert.equal(saved.high_count, 1);
    assert.match(saved.scanned_at, /^\d{4}-\d\d-\d\dT/);
    const findings = await db.getFindingsByScanId.all(report.scanId);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].confidence, 0.9);
    assert.equal(report.findings[0].recurrence.isRecurrence, false);
  });

  await test("Re-scanning the same PR is not a recurrence", async () => {
    const report = await scan("r1", 1);
    assert.equal(report.findings[0].recurrence.isRecurrence, false);
    assert.equal(report.findings[0].recurrence.timesSeenBefore, 1);
  });

  await test("The same pattern in later PRs is, with readable dates", async () => {
    assert.equal((await scan("r1", 2)).findings[0].recurrence.isRecurrence, true);
    const report = await scan("r1", 3);
    assert.match(formatInlineComment(report.findings[0]), /First seen \d{4}-\d\d-\d\d in PR #1/);
    assert.deepEqual(await getRepoRecurrenceSummary("o", "r1"), {
      totalPatterns: 1,
      recurringPatterns: 1,
      recurrenceRate: 100,
      totalReintroductions: 2,
    });
  });

  await test("Simultaneous scans of one repo lose no history", async () => {
    const reports = await Promise.all([1, 2, 3, 4, 5].map((n) => scan("r2", n)));
    assert.deepEqual(
      reports.map((r) => r.findings[0].recurrence.timesSeenBefore).sort(),
      [0, 1, 2, 3, 4]
    );
  });

  await test("One unsaveable finding does not lose the others", async () => {
    const realError = console.error;
    console.error = () => {};
    try {
      // Postgres text cannot contain NUL.
      const report = await scan("r3", 1, ["ok1.js", "bad\0.js", "ok2.js"]);
      const rows = await db.getFindingsByScanId.all(report.scanId);
      assert.deepEqual(rows.map((r) => r.file).sort(), ["ok1.js", "ok2.js"]);
    } finally {
      console.error = realError;
    }
  });

  await test("A failed transaction leaves nothing behind", async () => {
    const before = (await db.getCodeBlocks.all()).length;
    await assert.rejects(
      db.withTransaction(async () => {
        await db.insertCodeBlock.get({ repo_name: "x" });
        throw new Error("boom");
      }),
      /boom/
    );
    assert.equal((await db.getCodeBlocks.all()).length, before);
  });

  await test("Install, uninstall and reinstall are tracked", async () => {
    const row = { installation_id: 9_000_000_001, owner: "acme", owner_type: "User" };
    await db.upsertInstallation.run(row);
    assert.equal((await db.getInstallationByOwner.get("acme")).installation_id, 9_000_000_001);
    await db.markUninstalled.run(row.installation_id);
    assert.equal(await db.getInstallationByOwner.get("acme"), undefined);
    await db.upsertInstallation.run(row);
    assert.equal((await db.getUsageTotals.get()).active_installations, 1);
  });

  await db.closeDatabase();
}

if (process.argv[2] === "suite") {
  await storageSuite();
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

let ok = true;

console.log("\n  Database suite: PGlite (local driver)");
let run = await runNode([self, "suite"], {});
console.log(run.out);
ok &&= run.code === 0;

console.log("  Database suite: pg (production driver)");
{
  const { PGlite } = await import("@electric-sql/pglite");
  const { PGLiteSocketServer } = await import("@electric-sql/pglite-socket");
  const socketPort = 20000 + Math.floor(Math.random() * 20000);
  const server = new PGLiteSocketServer({
    db: await PGlite.create(),
    port: socketPort,
    host: "127.0.0.1",
    maxConnections: 20,
  });
  await server.start();
  // This server shares one Postgres session between all sockets, so parallel
  // connections corrupt each other. Locking across real connections is
  // therefore not covered here.
  run = await runNode([self, "suite"], {
    DATABASE_POOL_MAX: "1",
    TEST_DATABASE_URL: `postgres://postgres:postgres@127.0.0.1:${socketPort}/postgres?sslmode=disable`,
  });
  console.log(run.out);
  ok &&= run.code === 0;
  await server.stop();
}

console.log("  Startup");
const script = (body) => ["--input-type=module", "-e", `const db = await import(${JSON.stringify(dbModule)}); ${body}`];

await test("Data survives a restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tracr-db-"));
  try {
    const env = { TRACR_DATA_DIR: path.join(dir, "data") };
    // Exit abruptly, as a killed server would.
    await runNode(script(`await db.insertCodeBlock.get({ repo_name: "kept" }); process.exit(0)`), env);
    const { out } = await runNode(script(`console.log((await db.getCodeBlocks.all())[0]?.repo_name); process.exit(0)`), env);
    assert.match(out, /kept/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("Production refuses to start without DATABASE_URL", async () => {
  for (const env of [{ NODE_ENV: "production" }, { RENDER: "true" }]) {
    const { code, out } = await runNode(script(""), env);
    assert.notEqual(code, 0);
    assert.match(out, /DATABASE_URL is required/);
  }
});

console.log(`  Results: ${passed} passed, ${failed} failed\n`);
process.exit(ok && failed === 0 ? 0 : 1);
