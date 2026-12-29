// Tracr — database setup
// Creates and migrates SQLite tables for Phase 1:
//   - code_blocks  (original, kept for compatibility)
//   - pr_scans     (one row per PR analysis run)
//   - findings     (one row per vulnerability found)
//   - installations (GitHub App installation tracking)

import Database from "better-sqlite3";

const db = new Database("tracr.db");

// Enable WAL mode for better concurrent read performance
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

// ==========================================
// Safe additive migrations
// ==========================================
// Keeps existing local `tracr.db` files working as the schema evolves.
// (Postgres will use a real migration runner in Phase 2A.)
function ensureColumn(table, column, type) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

// ==========================================
// Table: code_blocks (original — kept for compatibility)
// ==========================================
db.exec(`
  CREATE TABLE IF NOT EXISTS code_blocks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo_name TEXT,
    file_path TEXT,
    code_snippet TEXT,
    is_ai_generated INTEGER,
    is_risky INTEGER DEFAULT 0,
    reviewed_by_human INTEGER DEFAULT 0,
    bugs_found INTEGER DEFAULT 0,
    reverted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  )
`);

// ==========================================
// Table: pr_scans — one row per PR analysis
// ==========================================
db.exec(`
  CREATE TABLE IF NOT EXISTS pr_scans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    installation_id INTEGER,
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    pull_number INTEGER NOT NULL,
    commit_sha TEXT,
    files_scanned INTEGER DEFAULT 0,
    findings_count INTEGER DEFAULT 0,
    high_count INTEGER DEFAULT 0,
    medium_count INTEGER DEFAULT 0,
    low_count INTEGER DEFAULT 0,
    info_count INTEGER DEFAULT 0,
    risk_level TEXT DEFAULT 'LOW',
    trust_score INTEGER DEFAULT 100,
    scanned_at TEXT DEFAULT CURRENT_TIMESTAMP
  )
`);

// ==========================================
// Table: findings — one row per vulnerability
// ==========================================
db.exec(`
  CREATE TABLE IF NOT EXISTS findings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scan_id INTEGER NOT NULL REFERENCES pr_scans(id) ON DELETE CASCADE,
    rule_id TEXT,
    file TEXT NOT NULL,
    line INTEGER,
    matched_text TEXT,
    severity TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT,
    confidence REAL DEFAULT 1.0,
    cwe TEXT,
    ai_explanation TEXT,
    ai_fix TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  )
`);

// ==========================================
// Table: installations — GitHub App tracking
// ==========================================
db.exec(`
  CREATE TABLE IF NOT EXISTS installations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    installation_id INTEGER UNIQUE NOT NULL,
    owner TEXT,
    owner_type TEXT,
    installed_at TEXT DEFAULT CURRENT_TIMESTAMP,
    uninstalled_at TEXT
  )
`);

// ==========================================
// Table: finding_origins — Security Memory: where a finding came from
// One row per finding, linked to its PR / commit / author / AI provenance.
// ==========================================
db.exec(`
  CREATE TABLE IF NOT EXISTS finding_origins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    finding_id INTEGER NOT NULL UNIQUE REFERENCES findings(id) ON DELETE CASCADE,
    owner TEXT,
    repo TEXT,
    rule_id TEXT,
    pattern_hash TEXT,
    file TEXT,
    line INTEGER,
    commit_sha TEXT,
    pr_number INTEGER,
    author TEXT,
    authored_at TEXT,
    ai_assisted INTEGER DEFAULT 0,
    ai_source TEXT,
    pr_title TEXT,
    pr_url TEXT,
    resolved_at TEXT DEFAULT CURRENT_TIMESTAMP
  )
`);

// ==========================================
// Table: finding_history — Security Memory: recurrence tracking
// Aggregates one row per (repo, rule, normalized pattern). This is what
// lets Tracr say "this exact issue has come back" across PRs and time.
// ==========================================
db.exec(`
  CREATE TABLE IF NOT EXISTS finding_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    pattern_hash TEXT NOT NULL,
    normalized_snippet TEXT,
    sample_file TEXT,
    occurrences INTEGER NOT NULL DEFAULT 1,
    reintroduced_count INTEGER NOT NULL DEFAULT 0,
    first_seen_at TEXT DEFAULT CURRENT_TIMESTAMP,
    first_pr_number INTEGER,
    first_author TEXT,
    first_scan_id INTEGER,
    last_seen_at TEXT DEFAULT CURRENT_TIMESTAMP,
    last_pr_number INTEGER,
    last_author TEXT,
    last_scan_id INTEGER,
    UNIQUE(owner, repo, rule_id, pattern_hash)
  )
`);

// Additive columns on the existing findings table (Security Memory + AI).
ensureColumn("findings", "pattern_hash", "TEXT");
ensureColumn("findings", "ai_why_risky", "TEXT");

// Track where a scan came from: "webhook" | "manual" | "backfill".
ensureColumn("pr_scans", "source", "TEXT DEFAULT 'webhook'");

// ==========================================
// Prepared statements (exported for reuse)
// ==========================================

export const insertScan = db.prepare(`
  INSERT INTO pr_scans
    (installation_id, owner, repo, pull_number, commit_sha,
     files_scanned, findings_count, high_count, medium_count,
     low_count, info_count, risk_level, trust_score, source)
  VALUES
    (@installation_id, @owner, @repo, @pull_number, @commit_sha,
     @files_scanned, @findings_count, @high_count, @medium_count,
     @low_count, @info_count, @risk_level, @trust_score, @source)
`);

export const insertFinding = db.prepare(`
  INSERT INTO findings
    (scan_id, rule_id, file, line, matched_text, severity,
     title, message, confidence, cwe, pattern_hash,
     ai_explanation, ai_why_risky, ai_fix)
  VALUES
    (@scan_id, @rule_id, @file, @line, @matched_text, @severity,
     @title, @message, @confidence, @cwe, @pattern_hash,
     @ai_explanation, @ai_why_risky, @ai_fix)
`);

export const upsertInstallation = db.prepare(`
  INSERT INTO installations (installation_id, owner, owner_type)
  VALUES (@installation_id, @owner, @owner_type)
  ON CONFLICT(installation_id) DO UPDATE SET
    owner = excluded.owner,
    owner_type = excluded.owner_type,
    uninstalled_at = NULL
`);

export const markUninstalled = db.prepare(`
  UPDATE installations
  SET uninstalled_at = CURRENT_TIMESTAMP
  WHERE installation_id = ?
`);

export const getRecentScans = db.prepare(`
  SELECT * FROM pr_scans
  ORDER BY scanned_at DESC
  LIMIT ?
`);

export const getScanById = db.prepare(`
  SELECT * FROM pr_scans WHERE id = ?
`);

export const getFindingsByScanId = db.prepare(`
  SELECT * FROM findings WHERE scan_id = ?
  ORDER BY severity DESC, file, line
`);

export const getScansByRepo = db.prepare(`
  SELECT * FROM pr_scans
  WHERE owner = ? AND repo = ?
  ORDER BY scanned_at DESC
  LIMIT 50
`);

export const getScanByPr = db.prepare(`
  SELECT * FROM pr_scans
  WHERE owner = ? AND repo = ? AND pull_number = ?
  ORDER BY scanned_at DESC
  LIMIT 1
`);

export const getInstallationByOwner = db.prepare(`
  SELECT * FROM installations
  WHERE owner = ? AND uninstalled_at IS NULL
  ORDER BY installed_at DESC
  LIMIT 1
`);

// ==========================================
// Security Memory — provenance + recurrence
// ==========================================

export const insertFindingOrigin = db.prepare(`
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

export const getFindingHistory = db.prepare(`
  SELECT * FROM finding_history
  WHERE owner = ? AND repo = ? AND rule_id = ? AND pattern_hash = ?
`);

export const upsertFindingHistory = db.prepare(`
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

export const getRecurrenceStats = db.prepare(`
  SELECT
    COUNT(*) AS total_patterns,
    COALESCE(SUM(CASE WHEN occurrences > 1 THEN 1 ELSE 0 END), 0) AS recurring_patterns,
    COALESCE(SUM(reintroduced_count), 0) AS total_reintroductions
  FROM finding_history
  WHERE owner = ? AND repo = ?
`);

export const getRecurringFindings = db.prepare(`
  SELECT * FROM finding_history
  WHERE owner = ? AND repo = ?
    AND (occurrences > 1 OR reintroduced_count > 0)
  ORDER BY reintroduced_count DESC, occurrences DESC
  LIMIT ?
`);

export default db;