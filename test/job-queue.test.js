// Tracr — job queue tests
// Run with: node test/job-queue.test.js

import "./env.js";
import assert from "assert/strict";
import crypto from "crypto";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const db = await import("../database/db.js");
const { enqueueReview, startWorker } = await import("../services/jobQueue.js");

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

async function until(check, what, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const jobById = async (id) => (await db.getRecentJobs.all(100)).find((j) => j.id === id);
const review = (repo, pullNumber = 1) => enqueueReview({ owner: "o", repo, pullNumber, installationId: 1 });
const settled = (id) =>
  until(async () => {
    const job = await jobById(id);
    return ["done", "failed", "superseded"].includes(job.status) && job;
  }, `job ${id}`);

// Expected failures are logged by the worker; keep test output readable.
const realConsole = { warn: console.warn, error: console.error, log: console.log };
async function withWorker(process, options, fn) {
  const quiet = () => {};
  console.warn = console.error = quiet;
  console.log = (msg, ...rest) => /^  [✅❌]/.test(msg) && realConsole.log(msg, ...rest);
  const worker = startWorker(process, { retryBaseSeconds: 0.01, ...options });
  try {
    await fn(worker);
  } finally {
    await worker.stop(100);
    Object.assign(console, realConsole);
  }
}

console.log("\n  Suite 1: queue behaviour");

await test("Quick pushes to one PR become one review", async () => {
  const ids = [await review("dedupe"), await review("dedupe"), await review("dedupe", 2)];
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[0], ids[2]);
  await withWorker(async () => {}, {}, () => Promise.all(ids.map(settled)));
});

await test("A failing job is retried until it succeeds", async () => {
  let calls = 0;
  await withWorker(async () => { if (++calls < 3) throw new Error("flaky"); }, {}, async () => {
    const job = await settled(await review("flaky"));
    assert.equal(job.status, "done");
    assert.equal(job.attempts, 3);
  });
});

await test("It gives up after the maximum attempts, without leaking secrets", async () => {
  await withWorker(async () => { throw new Error('password = "hunter2x"'); }, { maxAttempts: 2 }, async () => {
    const job = await settled(await review("broken"));
    assert.equal(job.status, "failed");
    assert.equal(job.attempts, 2);
    assert(!job.last_error.includes("hunter2x"));
  });
});

await test("Permanent GitHub errors are not retried", async () => {
  await withWorker(async () => { throw Object.assign(new Error("gone"), { status: 404 }); }, {}, async () => {
    const job = await settled(await review("gone"));
    assert.equal(job.status, "failed");
    assert.equal(job.attempts, 1);
  });
});

await test("A push during a review runs afterwards, never at the same time", async () => {
  let active = 0;
  let peak = 0;
  let finishFirst;
  let calls = 0;
  await withWorker(async () => {
    peak = Math.max(peak, ++active);
    if (++calls === 1) await new Promise((r) => (finishFirst = r));
    active--;
  }, {}, async () => {
    const first = await review("busy");
    await until(() => finishFirst, "first review to start");
    const second = await review("busy");
    assert.notEqual(first, second);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(calls, 1);
    finishFirst();
    assert.equal((await settled(second)).status, "done");
    assert.equal(peak, 1);
  });
});

await test("A failed review is dropped if a newer push is already queued", async () => {
  let failFirst;
  let calls = 0;
  await withWorker(async () => {
    if (++calls === 1) await new Promise((_, reject) => (failFirst = () => reject(new Error("x"))));
  }, {}, async () => {
    const first = await review("newer");
    await until(() => failFirst, "first review to start");
    const second = await review("newer");
    failFirst();
    assert.equal((await settled(first)).status, "superseded");
    assert.equal((await settled(second)).status, "done");
  });
});

await test("A long review keeps its lease and is not started twice", async () => {
  let calls = 0;
  await withWorker(async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 2500));
  }, { leaseSeconds: 1 }, async () => {
    assert.equal((await settled(await review("slow"))).attempts, 1);
    assert.equal(calls, 1);
  });
});

await test("Shutdown hands an unfinished review back to the queue", async () => {
  let started = false;
  let id;
  await withWorker(() => { started = true; return new Promise(() => {}); }, {}, async () => {
    id = await review("deploy");
    await until(() => started, "review to start");
  });
  assert.equal((await jobById(id)).status, "queued");
  await withWorker(async () => {}, {}, async () => {
    assert.equal((await settled(id)).status, "done");
  });
});

await db.closeDatabase();

console.log("\n  Suite 2: real server, killed and restarted");

const privateKey = crypto
  .generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs1", format: "pem" });

async function startServer(dir, extraEnv = {}) {
  const port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
  const child = spawn(
    process.execPath,
    ["--import", path.join(here, "github-stub.js"), path.join(here, "..", "index.js")],
    {
      cwd: dir,
      env: {
        ...process.env,
        TRACR_DATA_DIR: path.join(dir, "data"),
        PORT: String(port),
        STUB_DIR: dir,
        GITHUB_WEBHOOK_SECRET: "s",
        TRACR_API_TOKEN: "t",
        GITHUB_APP_ID: "1",
        GITHUB_CLIENT_ID: "x",
        GITHUB_CLIENT_SECRET: "x",
        GITHUB_PRIVATE_KEY: privateKey,
        GEMINI_API_KEY: "",
        TRACR_JOB_LEASE_SECONDS: "2",
        ...extraEnv,
      },
    }
  );
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const exited = new Promise((r) => child.on("exit", r));
  await until(() => log.includes("listening"), "server start");

  const url = `http://127.0.0.1:${port}`;
  return {
    log: () => log,
    kill: async (signal) => { child.kill(signal); return exited; },
    jobs: async () =>
      (await (await fetch(url + "/api/jobs", { headers: { Authorization: "Bearer t" } })).json()).jobs,
    openPr: () => {
      const body = JSON.stringify({
        action: "opened",
        installation: { id: 1 },
        repository: { name: "r", owner: { login: "o" } },
        pull_request: { number: 1 },
      });
      const sig = crypto.createHmac("sha256", "s").update(body).digest("hex");
      return fetch(url + "/webhook", {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-hub-signature-256": `sha256=${sig}`,
        },
      });
    },
  };
}

const lines = (dir, name) => {
  const f = path.join(dir, name);
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").length : 0;
};

async function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tracr-queue-"));
  try {
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function finishAfterRestart(dir) {
  const server = await startServer(dir);
  try {
    const job = await until(async () => {
      const [j] = await server.jobs();
      return j.status === "done" && j;
    }, "job to finish").catch((err) => {
      throw new Error(`${err.message}\n${server.log()}`);
    });
    assert.equal(lines(dir, "reviews"), 1, "exactly one review should be posted");
    return job;
  } finally {
    await server.kill("SIGKILL");
  }
}

await test("A PR webhook produces one posted review", () =>
  withDir(async (dir) => {
    const server = await startServer(dir);
    try {
      assert.equal((await server.openPr()).status, 200);
      await until(async () => (await server.jobs())[0]?.status === "done", "review");
      assert.equal(lines(dir, "reviews"), 1);
    } finally {
      await server.kill("SIGKILL");
    }
  }));

await test("Killed mid-scan: the review is still posted after restart", () =>
  withDir(async (dir) => {
    const server = await startServer(dir, { STUB_HANG: "scan" });
    await server.openPr();
    await until(() => lines(dir, "scans") === 1, "scan to start");
    await server.kill("SIGKILL");
    assert.equal(lines(dir, "reviews"), 0);
    assert.equal((await finishAfterRestart(dir)).attempts, 2);
  }));

await test("Killed just after posting: the review is not posted twice", () =>
  withDir(async (dir) => {
    const server = await startServer(dir, { STUB_HANG: "review" });
    await server.openPr();
    await until(() => lines(dir, "reviews") === 1, "review to be posted");
    await server.kill("SIGKILL");
    await finishAfterRestart(dir);
    assert.equal(lines(dir, "scans"), 1, "should not scan again");
  }));

await test("SIGTERM shuts the server down cleanly", () =>
  withDir(async (dir) => {
    const server = await startServer(dir);
    assert.equal(await server.kill("SIGTERM"), 0);
  }));

console.log(`\n  Results: ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
