// Tracr — API authentication + secret redaction tests
// Run with: node test/auth-redaction.test.js
//
// Runs in a temporary directory so the real database and .env are untouched.

import fs from "fs";
import os from "os";
import path from "path";
import net from "net";
import crypto from "crypto";
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import assert from "assert/strict";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tracr-test-"));
process.chdir(tmp);
process.env.DATABASE_URL = "";
process.env.TRACR_DATA_DIR = "memory://";

const { redactSecrets, redactFinding } = await import("../services/redact.js");
const { patternHash } = await import("../services/pattern.js");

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

console.log("\n  Suite 1: redaction rules");

// Token-shaped samples are assembled at runtime so secret scanners do not
// flag this file.
const leaks = [
  ['const password = "hunter2x";', "hunter2x"],
  ["const dbPass = 'hunter2x';", "hunter2x"],
  ['{"api_key": "hunter2x"}', "hunter2x"],
  ['const token: string = "hunter2x";', "hunter2x"],
  ['process.env.SECRET || "hunter2x"', "hunter2x"],
  [`password = "it's-hunter2x"`, "hunter2x"],
  ["postgres://admin:hunter2x@db.local/app", "hunter2x"],
  [`const k = "${"AKIA" + "ABCDEFGHIJKLMNOP"}"`, "ABCDEFGHIJKLMNOP"],
  [`x = ${"ghp_" + "a1".repeat(18)}`, "a1a1a1"],
  [`const h = "${"a1B2".repeat(10)}"`, "a1B2a1B2"],
];
for (const [text, secret] of leaks) {
  await test(`Masks: ${text.slice(0, 40)}`, () =>
    assert(!redactSecrets(text).includes(secret), redactSecrets(text)));
}

await test("Masks unquoted values in config files only", () => {
  assert.equal(redactSecrets("DB_PASSWORD=hunter2x", ".env"), "DB_PASSWORD=[REDACTED]");
  assert.equal(redactSecrets("password: hunter2x", "a/b.yml"), "password: [REDACTED]");
  assert.equal(redactSecrets("password: string", "user.ts"), "password: string");
});

await test("Private keys are masked without changing line count", () => {
  const pem = "-----BEGIN RSA " + "PRIVATE KEY-----\nMIIabc\nxyz123\n-----END RSA " + "PRIVATE KEY-----";
  const out = redactSecrets(pem);
  assert(!/MIIabc|xyz123/.test(out));
  assert.equal(out.split("\n").length, 4);
});

for (const text of [
  `"SELECT * FROM u WHERE password = '" + pw + "'"`,
  "`SELECT * FROM u WHERE token = '${t}'`",
  `"UPDATE u SET password = '%s'" % pw`,
  "const password = req.body.password;",
]) {
  await test(`Leaves code intact: ${text.slice(0, 40)}`, () =>
    assert.equal(redactSecrets(text), text));
}

await test("Finding is masked and keeps its Security Memory fingerprint", () => {
  const raw = { ruleId: "hardcoded-password", file: "a.js", matchedText: 'password = "hunter2x"' };
  const safe = redactFinding(raw);
  assert.equal(safe.matchedText, 'password = "[REDACTED]"');
  assert.equal(
    patternHash(raw.ruleId, raw.matchedText).patternHash,
    patternHash(safe.ruleId, safe.matchedText).patternHash
  );
});

console.log("\n  Suite 2: full scan pipeline");

await test("Secret never reaches Gemini, the database or the PR comment", async () => {
  const secret = "hunter2x";
  const source = `const dbPass = "${secret}";\nconst password = "${secret}";\n`;
  const patch = "@@ -0,0 +1,2 @@\n" + source.trim().split("\n").map((l) => "+" + l).join("\n");

  const octokit = {
    paginate: async () => [{ filename: "a.js", status: "added", patch }],
    rest: {
      pulls: { listFiles: null },
      repos: {
        getContent: async () => ({
          data: { encoding: "base64", content: Buffer.from(source).toString("base64") },
        }),
        getCommit: async () => ({ data: { commit: { message: "x" } } }),
      },
    },
  };

  const sent = [];
  const realFetch = globalThis.fetch;
  process.env.GEMINI_API_KEY = "test";
  globalThis.fetch = async (_url, init) => {
    sent.push(String(init.body));
    const text = JSON.stringify({ explanation: "e", whyRisky: "w", fix: "f", confidence: 0.9 });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), {
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const { scanPullRequest } = await import("../github/scanner.js");
    const { formatInlineComment } = await import("../services/commentFormatter.js");
    const db = await import("../database/db.js");

    const report = await scanPullRequest("o", "r", 1, 1, {
      octokit,
      quiet: true,
      pr: { head: { sha: "a".repeat(40) }, base: { sha: "b".repeat(40) } },
    });

    assert.equal(report.findings.length, 1);
    assert.equal(sent.length, 1, "Gemini should be called once");
    assert(sent[0].includes("dbPass"), "prompt should contain code context");
    assert(!sent[0].includes(secret), "secret sent to Gemini");
    assert(!formatInlineComment(report.findings[0]).includes(secret), "secret in comment");
    const { patternHash: hash } = report.findings[0].recurrence;
    const rows = [
      ...(await db.getFindingsByScanId.all(report.scanId)),
      await db.getFindingHistory.get("o", "r", "hardcoded-password", hash),
    ];
    assert.equal(rows.filter(Boolean).length, 2);
    assert(!JSON.stringify(rows).includes(secret), "secret in database");
    await db.closeDatabase();
  } finally {
    globalThis.fetch = realFetch;
  }
});

console.log("\n  Suite 3: API authentication (real server)");

async function withServer(env, fn) {
  const port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
  const childEnv = { ...process.env, PORT: String(port), GITHUB_WEBHOOK_SECRET: "s", ...env };
  if (!env.TRACR_API_TOKEN) delete childEnv.TRACR_API_TOKEN;
  const child = spawn(process.execPath, [path.join(root, "index.js")], { cwd: tmp, env: childEnv });
  try {
    await new Promise((resolve, reject) => {
      let log = "";
      const onData = (d) => (log += d).includes("listening") && resolve();
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("exit", () => reject(new Error(`server exited: ${log}`)));
    });
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    child.kill();
  }
}

const auth = (token) => ({ headers: { Authorization: `Bearer ${token}` } });

await withServer({ TRACR_API_TOKEN: "right" }, async (url) => {
  await test("Rejects missing and wrong tokens on every kind of route", async () => {
    for (const p of ["/api/scans", "/API/scans", "/api/code-blocks", "/api/stats", "/api/repos/o/r/scans"]) {
      assert.equal((await fetch(url + p)).status, 401, p);
      assert.equal((await fetch(url + p, auth("wrong"))).status, 401, p);
    }
    for (const p of ["/api/scan-pr", "/api/code-block", "/api/repos/o/r/backfill"]) {
      assert.equal((await fetch(url + p, { method: "POST" })).status, 401, p);
    }
  });
  await test("Accepts the correct token", async () => {
    assert.equal((await fetch(url + "/api/scans", auth("right"))).status, 200);
  });
  await test("Unknown and malformed scan ids return 404", async () => {
    for (const id of ["1", "abc", "9".repeat(40)]) {
      assert.equal((await fetch(url + "/api/scans/" + id, auth("right"))).status, 404, id);
    }
  });
  await test("Stats are returned as numbers", async () => {
    const stats = await (await fetch(url + "/api/stats", auth("right"))).json();
    assert.equal(stats.total_scans, 0);
    assert.deepEqual(stats.recent_scans, []);
  });
  await test("Saved code blocks are redacted", async () => {
    const headers = { ...auth("right").headers, "content-type": "application/json" };
    const body = JSON.stringify({ repo_name: "r", file_path: "a.js", code_snippet: 'password = "hunter2x"' });
    const saved = await (await fetch(url + "/api/code-block", { method: "POST", headers, body })).json();
    assert.equal(saved.isRisky, true);
    const text = await (await fetch(url + "/api/code-blocks", auth("right"))).text();
    assert(text.includes("REDACTED") && !text.includes("hunter2x"));
  });
  await test("Webhook is not behind the API token", async () => {
    const res = await fetch(url + "/webhook", { method: "POST" });
    assert.equal((await res.json()).error, "Invalid webhook signature");
  });
  await test("Webhook accepts only a correctly signed body", async () => {
    const body = '{"action": "ping"}';
    const send = (key) =>
      fetch(url + "/webhook", {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "x-github-event": "ping",
          "x-hub-signature-256":
            "sha256=" + crypto.createHmac("sha256", key).update(body).digest("hex"),
        },
      });
    assert.equal((await send("s")).status, 200);
    assert.equal((await send("wrong")).status, 401);
  });
});

await withServer({ GITHUB_WEBHOOK_SECRET: "" }, async (url) => {
  await test("Webhook is rejected when no secret is configured", async () => {
    assert.equal((await fetch(url + "/webhook", { method: "POST" })).status, 503);
  });
  await test("API stays closed when no token is configured", async () => {
    assert.equal((await fetch(url + "/api/scans")).status, 503);
  });
});

process.chdir(root);
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n  Results: ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
