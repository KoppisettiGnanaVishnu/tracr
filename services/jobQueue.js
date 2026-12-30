// Tracr — job queue worker
//
// Runs saved PR reviews. Jobs live in Postgres, so they survive crashes and
// deploys: a job whose worker dies is picked up again once its lease expires.
//
// The worker does not poll. It sleeps until a job is added or the next retry
// is due, so an idle server lets a serverless database go to sleep too.

import {
  claimJob,
  deleteOldJobs,
  enqueueJob,
  extendJobLease,
  finishJob,
  getNextJobDelay,
  requeueJob,
} from "../database/db.js";
import { redactSecrets } from "./redact.js";

const MAX_SLEEP_SECONDS = 60 * 60;

// GitHub answers that retrying cannot change: the PR, repo or installation is
// gone, or the request itself is invalid.
const PERMANENT_STATUSES = new Set([404, 410, 422]);

let activeWorker = null;

/** Save a review job and wake the worker. Rejects if it could not be saved. */
export async function enqueueReview({ owner, repo, pullNumber, installationId }) {
  const { id } = await enqueueJob.get({
    owner,
    repo,
    pull_number: pullNumber,
    installation_id: installationId,
  });
  activeWorker?.wake();
  return id;
}

/**
 * Start processing jobs.
 *
 * @param {(job: object) => Promise<void>} process - runs one job; throw to retry
 * @param {object} [options]
 * @returns {{ wake: () => void, stop: (graceMs?: number) => Promise<void> }}
 */
export function startWorker(
  process,
  {
    concurrency = 2,
    leaseSeconds = 120,
    maxAttempts = 5,
    retryBaseSeconds = 30,
  } = {}
) {
  const running = new Map(); // job → promise
  let stopped = false;
  let pumping = null;
  let wakeAgain = false;
  let timer = null;

  function wake() {
    if (stopped) return;
    if (pumping) {
      wakeAgain = true;
      return;
    }
    clearTimeout(timer);
    pumping = pump()
      .catch((err) => {
        console.error("⚠️  Job queue unavailable, retrying:", err.message);
        return 30;
      })
      .then((sleepSeconds) => {
        pumping = null;
        if (stopped) return;
        if (wakeAgain) {
          wakeAgain = false;
          return wake();
        }
        timer = setTimeout(wake, sleepSeconds * 1000);
      });
  }

  // Start as many due jobs as allowed; returns how long to sleep afterwards.
  async function pump() {
    while (!stopped && running.size < concurrency) {
      const job = await claimJob.get({ lease_seconds: leaseSeconds });
      if (!job) break;
      running.set(
        job,
        run(job).finally(() => {
          running.delete(job);
          wake();
        })
      );
    }
    // When every slot is busy, a finishing job wakes the worker.
    if (running.size >= concurrency) return MAX_SLEEP_SECONDS;

    const seconds = (await getNextJobDelay.get())?.seconds;
    return seconds == null
      ? MAX_SLEEP_SECONDS
      : Math.min(Math.max(seconds, 1), MAX_SLEEP_SECONDS);
  }

  async function run(job) {
    const key = { id: job.id, attempts: job.attempts };
    const label = `Job ${job.id} (${job.owner}/${job.repo}#${job.pull_number})`;

    const heartbeat = setInterval(() => {
      extendJobLease
        .run({ ...key, lease_seconds: leaseSeconds })
        .catch((err) => console.warn(`⚠️  ${label} heartbeat failed: ${err.message}`));
    }, (leaseSeconds * 1000) / 4);

    try {
      // Only reachable when earlier attempts killed the process itself.
      if (job.attempts > maxAttempts) {
        throw Object.assign(new Error("Worker died on every attempt"), { permanent: true });
      }
      await process(job);
      await finishJob.run({ ...key, status: "done", error: null });
      console.log(`✅ ${label} done`);
    } catch (err) {
      const error = redactSecrets(String(err?.message ?? err)).slice(0, 500);
      const giveUp =
        err?.permanent ||
        PERMANENT_STATUSES.has(err?.status) ||
        job.attempts >= maxAttempts;

      try {
        if (giveUp) {
          await finishJob.run({ ...key, status: "failed", error });
          console.error(`❌ ${label} failed permanently: ${error}`);
        } else {
          const delay = retryBaseSeconds * 2 ** (job.attempts - 1);
          await requeueJob.run({ ...key, delay_seconds: delay, error });
          console.warn(`⚠️  ${label} attempt ${job.attempts} failed, retrying in ${delay}s: ${error}`);
        }
      } catch (dbErr) {
        // The lease will expire and the job will be claimed again.
        console.error(`⚠️  ${label} status not saved: ${dbErr.message}`);
      }
    } finally {
      clearInterval(heartbeat);
    }
  }

  /** Stop taking jobs, let running ones finish, and hand back the rest. */
  async function stop(graceMs = 20_000) {
    stopped = true;
    clearTimeout(timer);
    if (activeWorker === worker) activeWorker = null;
    await pumping;

    let graceTimer;
    await Promise.race([
      Promise.all(running.values()),
      new Promise((resolve) => (graceTimer = setTimeout(resolve, graceMs))),
    ]);
    clearTimeout(graceTimer);

    for (const job of running.keys()) {
      await requeueJob.run({
        id: job.id,
        attempts: job.attempts,
        delay_seconds: 0,
        error: "Interrupted by shutdown",
      });
    }
  }

  const worker = { wake, stop };
  activeWorker = worker;
  deleteOldJobs.run().catch((err) => console.warn("⚠️  Job cleanup failed:", err.message));
  wake();
  return worker;
}
