// Tracr — database (Postgres)
//
// Production: set DATABASE_URL to a Postgres server.
// Local development and tests: with no DATABASE_URL, PGlite (Postgres compiled
// to run inside Node) stores data in ./tracr-data, so both speak the same SQL.
//
// PGlite allows one process at a time: stop the local server before running
// the backfill CLI, or point both at a real Postgres.

import { AsyncLocalStorage } from "async_hooks";
import fs from "fs";

const TIMESTAMPTZ = 1184;
const INT8 = 20;

// Return timestamps as ISO strings and counts/ids as numbers.
const parsers = {
  [TIMESTAMPTZ]: (value) => new Date(value).toISOString(),
  [INT8]: Number,
};

async function connect() {
  const url = process.env.DATABASE_URL;

  if (url) {
    const { default: pg } = await import("pg");
    const pool = new pg.Pool({
      connectionString: url,
      max: Number(process.env.DATABASE_POOL_MAX) || 10,
      connectionTimeoutMillis: 10_000,
      types: {
        getTypeParser: (oid, format) =>
          parsers[oid] ?? pg.types.getTypeParser(oid, format),
      },
    });
    // Without a listener, a dropped idle connection would crash the process.
    pool.on("error", (err) =>
      console.error("⚠️  Postgres connection lost:", err.message)
    );

    return {
      query: (text, params) => pool.query(text, params),
      exec: (sql) => pool.query(sql),
      close: () => pool.end(),
      async transaction(fn) {
        const client = await pool.connect();
        let broken;
        try {
          await client.query("BEGIN");
          const result = await fn({
            query: (text, params) => client.query(text, params),
            exec: (sql) => client.query(sql),
          });
          await client.query("COMMIT");
          return result;
        } catch (err) {
          await client.query("ROLLBACK").catch((e) => (broken = e));
          throw err;
        } finally {
          client.release(broken);
        }
      },
    };
  }

  // Hosts such as Render wipe local files on every deploy, so falling back to
  // them there would silently lose all history.
  if (process.env.NODE_ENV === "production" || process.env.RENDER) {
    throw new Error("DATABASE_URL is required in production.");
  }

  const { PGlite } = await import("@electric-sql/pglite");
  return PGlite.create(process.env.TRACR_DATA_DIR || "./tracr-data", { parsers });
}

const root = await connect();

// Holds the open transaction, so statements called inside withTransaction()
// join it without having to pass a client around.
const current = new AsyncLocalStorage();

/** Run `fn` atomically. Every statement it awaits is part of the transaction. */
export function withTransaction(fn) {
  return root.transaction((tx) => current.run(tx, fn));
}

/** Inside a transaction: undo only `fn` if it fails, and keep the rest. */
export async function withSavepoint(fn) {
  const tx = current.getStore();
  await tx.exec("SAVEPOINT step");
  try {
    const result = await fn();
    await tx.exec("RELEASE SAVEPOINT step");
    return result;
  } catch (err) {
    await tx.exec("ROLLBACK TO SAVEPOINT step");
    throw err;
  }
}

export function closeDatabase() {
  return root.close();
}

/**
 * Wrap a SQL string. Accepts `?` (positional) or `@name` (object) parameters.
 */
function statement(sql) {
  const names = [];
  let position = 0;
  const text = sql.replace(/@(\w+)|\?/g, (_, name) => {
    if (!name) return `$${++position}`;
    if (!names.includes(name)) names.push(name);
    return `$${names.indexOf(name) + 1}`;
  });

  const all = async (...args) => {
    const values = names.length > 0 ? names.map((n) => args[0][n]) : args;
    const { rows } = await (current.getStore() ?? root).query(
      text,
      values.map((v) => v ?? null)
    );
    return rows;
  };

  return { all, get: async (...args) => (await all(...args))[0], run: all };
}

// ==========================================
// Schema
// ==========================================
// schema.sql is safe to re-run. The lock stops two instances that start at the
// same time (e.g. during a deploy) from creating tables concurrently.
await withTransaction(async () => {
  const tx = current.getStore();
  await tx.query("SELECT pg_advisory_xact_lock(727201)");
  await tx.exec(
    fs.readFileSync(new URL("./schema.sql", import.meta.url), "utf8")
  );
});

// ==========================================
// Statements (exported for reuse) — call with `await stmt.get/all/run(...)`
// ==========================================

export const insertCodeBlock = statement(`
  INSERT INTO code_blocks
    (repo_name, file_path, code_snippet, is_ai_generated, is_risky)
  VALUES
    (@repo_name, @file_path, @code_snippet, @is_ai_generated, @is_risky)
  RETURNING id
`);

export const getCodeBlocks = statement(`SELECT * FROM code_blocks ORDER BY id`);

export const getCodeBlocksByRepo = statement(`
  SELECT * FROM code_blocks WHERE repo_name = ? ORDER BY id
`);

export const getUsageTotals = statement(`
  SELECT
    (SELECT COUNT(*) FROM pr_scans) AS total_scans,
    (SELECT COUNT(*) FROM findings) AS total_findings,
    (SELECT COUNT(*) FROM findings WHERE severity = 'HIGH') AS total_high_findings,
    (SELECT COUNT(*) FROM installations WHERE uninstalled_at IS NULL) AS active_installations
`);

export const insertScan = statement(`
  INSERT INTO pr_scans
    (installation_id, owner, repo, pull_number, commit_sha,
     files_scanned, findings_count, high_count, medium_count,
     low_count, info_count, risk_level, trust_score, source)
  VALUES
    (@installation_id, @owner, @repo, @pull_number, @commit_sha,
     @files_scanned, @findings_count, @high_count, @medium_count,
     @low_count, @info_count, @risk_level, @trust_score, @source)
  RETURNING id
`);

export const insertFinding = statement(`
  INSERT INTO findings
    (scan_id, rule_id, file, line, matched_text, severity,
     title, message, confidence, cwe, pattern_hash,
     ai_explanation, ai_why_risky, ai_fix)
  VALUES
    (@scan_id, @rule_id, @file, @line, @matched_text, @severity,
     @title, @message, @confidence, @cwe, @pattern_hash,
     @ai_explanation, @ai_why_risky, @ai_fix)
  RETURNING id
`);

export const upsertInstallation = statement(`
  INSERT INTO installations (installation_id, owner, owner_type)
  VALUES (@installation_id, @owner, @owner_type)
  ON CONFLICT(installation_id) DO UPDATE SET
    owner = excluded.owner,
    owner_type = excluded.owner_type,
    uninstalled_at = NULL
`);

export const markUninstalled = statement(`
  UPDATE installations
  SET uninstalled_at = CURRENT_TIMESTAMP
  WHERE installation_id = ?
`);

export const getRecentScans = statement(`
  SELECT * FROM pr_scans
  ORDER BY scanned_at DESC, id DESC
  LIMIT ?
`);

export const getScanById = statement(`
  SELECT * FROM pr_scans WHERE id = ?
`);

export const getFindingsByScanId = statement(`
  SELECT * FROM findings WHERE scan_id = ?
  ORDER BY severity DESC, file, line
`);

export const getScansByRepo = statement(`
  SELECT * FROM pr_scans
  WHERE owner = ? AND repo = ?
  ORDER BY scanned_at DESC, id DESC
  LIMIT 50
`);

export const getScanByPr = statement(`
  SELECT * FROM pr_scans
  WHERE owner = ? AND repo = ? AND pull_number = ?
  ORDER BY scanned_at DESC, id DESC
  LIMIT 1
`);

export const getInstallationByOwner = statement(`
  SELECT * FROM installations
  WHERE owner = ? AND uninstalled_at IS NULL
  ORDER BY installed_at DESC
  LIMIT 1
`);

// ==========================================
// Security Memory — provenance + recurrence
// ==========================================

export const insertFindingOrigin = statement(`
  INSERT INTO finding_origins
    (finding_id, owner, repo, rule_id, pattern_hash, file, line,
     commit_sha, pr_number, author, authored_at, ai_assisted, ai_source,
     pr_title, pr_url)
  VALUES
    (@finding_id, @owner, @repo, @rule_id, @pattern_hash, @file, @line,
     @commit_sha, @pr_number, @author, @authored_at, @ai_assisted, @ai_source,
     @pr_title, @pr_url)
  ON CONFLICT(finding_id) DO UPDATE SET
    commit_sha  = excluded.commit_sha,
    pr_number   = excluded.pr_number,
    author      = excluded.author,
    authored_at = excluded.authored_at,
    ai_assisted = excluded.ai_assisted,
    ai_source   = excluded.ai_source,
    pr_title    = excluded.pr_title,
    pr_url      = excluded.pr_url
`);

export const getFindingHistory = statement(`
  SELECT * FROM finding_history
  WHERE owner = ? AND repo = ? AND rule_id = ? AND pattern_hash = ?
`);

export const upsertFindingHistory = statement(`
  INSERT INTO finding_history
    (owner, repo, rule_id, pattern_hash, normalized_snippet, sample_file,
     occurrences, reintroduced_count,
     first_seen_at, first_pr_number, first_author, first_scan_id,
     last_seen_at, last_pr_number, last_author, last_scan_id)
  VALUES
    (@owner, @repo, @rule_id, @pattern_hash, @normalized_snippet, @sample_file,
     1, 0,
     CURRENT_TIMESTAMP, @pr_number, @author, @scan_id,
     CURRENT_TIMESTAMP, @pr_number, @author, @scan_id)
  ON CONFLICT(owner, repo, rule_id, pattern_hash) DO UPDATE SET
    -- Count distinct PRs, not webhook deliveries. A synchronize re-scan of the
    -- same PR must not inflate the history.
    occurrences = CASE
      WHEN excluded.last_pr_number IS NULL
        OR finding_history.last_pr_number IS NULL
        OR excluded.last_pr_number <> finding_history.last_pr_number
      THEN finding_history.occurrences + 1
      ELSE finding_history.occurrences
    END,
    reintroduced_count = CASE
      WHEN excluded.last_pr_number IS NOT NULL
       AND finding_history.last_pr_number IS NOT NULL
       AND excluded.last_pr_number <> finding_history.last_pr_number
      THEN finding_history.reintroduced_count + 1
      ELSE finding_history.reintroduced_count
    END,
    last_seen_at = CURRENT_TIMESTAMP,
    last_pr_number = excluded.last_pr_number,
    last_author = excluded.last_author,
    last_scan_id = excluded.last_scan_id
`);

export const getRecurrenceStats = statement(`
  SELECT
    COUNT(*) AS total_patterns,
    COALESCE(SUM(CASE WHEN occurrences > 1 THEN 1 ELSE 0 END), 0) AS recurring_patterns,
    COALESCE(SUM(reintroduced_count), 0) AS total_reintroductions
  FROM finding_history
  WHERE owner = ? AND repo = ?
`);

export const getRecurringFindings = statement(`
  SELECT * FROM finding_history
  WHERE owner = ? AND repo = ?
    AND (occurrences > 1 OR reintroduced_count > 0)
  ORDER BY reintroduced_count DESC, occurrences DESC
  LIMIT ?
`);

// Serialises scan writes per repository, so two PRs scanned at once cannot
// both miss each other's history. Released when the transaction ends.
export const lockRepoHistory = statement(`
  SELECT pg_advisory_xact_lock(727202, hashtext(lower(@owner || '/' || @repo)))
`);

// ==========================================
// Job queue
// ==========================================
// `attempts` doubles as a fencing token: a worker that lost its lease can no
// longer change the job, because the next claim has increased it.

export const enqueueJob = statement(`
  INSERT INTO jobs (owner, repo, pull_number, installation_id)
  VALUES (@owner, @repo, @pull_number, @installation_id)
  ON CONFLICT (owner, repo, pull_number) WHERE status = 'queued'
  DO UPDATE SET
    installation_id = excluded.installation_id,
    attempts = 0,
    run_after = now()
  RETURNING id
`);

// Takes the oldest job that is due, or whose worker died. A PR that is being
// reviewed right now is skipped so its reviews are posted in order.
export const claimJob = statement(`
  UPDATE jobs SET
    status = 'running',
    attempts = attempts + 1,
    locked_until = now() + make_interval(secs => @lease_seconds)
  WHERE id = (
    SELECT j.id FROM jobs j
    WHERE (j.status = 'running' AND j.locked_until <= now())
       OR (j.status = 'queued' AND j.run_after <= now() AND NOT EXISTS (
             SELECT 1 FROM jobs r
             WHERE r.owner = j.owner AND r.repo = j.repo
               AND r.pull_number = j.pull_number AND r.status = 'running'))
    ORDER BY j.id
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  RETURNING *
`);

export const extendJobLease = statement(`
  UPDATE jobs SET locked_until = now() + make_interval(secs => @lease_seconds)
  WHERE id = @id AND attempts = @attempts AND status = 'running'
`);

export const finishJob = statement(`
  UPDATE jobs SET status = @status, last_error = @error, finished_at = now()
  WHERE id = @id AND attempts = @attempts AND status = 'running'
`);

// Puts a job back in line, unless a newer push already queued the same PR.
export const requeueJob = statement(`
  UPDATE jobs SET
    status = CASE WHEN EXISTS (
      SELECT 1 FROM jobs q
      WHERE q.owner = jobs.owner AND q.repo = jobs.repo
        AND q.pull_number = jobs.pull_number AND q.status = 'queued'
    ) THEN 'superseded' ELSE 'queued' END,
    run_after = now() + make_interval(secs => @delay_seconds),
    last_error = @error
  WHERE id = @id AND attempts = @attempts AND status = 'running'
  RETURNING status
`);

// Seconds until there is something to claim, or null when nothing is pending.
export const getNextJobDelay = statement(`
  SELECT EXTRACT(EPOCH FROM MIN(
    CASE WHEN status = 'running' THEN locked_until
    ELSE GREATEST(run_after, (
      SELECT MAX(r.locked_until) FROM jobs r
      WHERE r.owner = jobs.owner AND r.repo = jobs.repo
        AND r.pull_number = jobs.pull_number AND r.status = 'running'))
    END
  ) - now())::double precision AS seconds
  FROM jobs WHERE status IN ('queued', 'running')
`);

export const getRecentJobs = statement(`
  SELECT * FROM jobs ORDER BY id DESC LIMIT ?
`);

export const deleteOldJobs = statement(`
  DELETE FROM jobs
  WHERE finished_at < now() - interval '30 days'
     OR (status = 'superseded' AND created_at < now() - interval '30 days')
`);
