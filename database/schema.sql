-- Tracr schema (Postgres). Runs on every start, so each statement must be
-- idempotent. Add new columns with ALTER TABLE ... ADD COLUMN IF NOT EXISTS.

-- Original API, kept for compatibility
CREATE TABLE IF NOT EXISTS code_blocks (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repo_name TEXT,
  file_path TEXT,
  code_snippet TEXT,
  is_ai_generated INTEGER,
  is_risky INTEGER DEFAULT 0,
  reviewed_by_human INTEGER DEFAULT 0,
  bugs_found INTEGER DEFAULT 0,
  reverted INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- One row per PR analysis
CREATE TABLE IF NOT EXISTS pr_scans (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  installation_id BIGINT,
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
  source TEXT DEFAULT 'webhook', -- webhook | manual | backfill
  scanned_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pr_scans_repo_idx ON pr_scans (owner, repo, pull_number);

-- One row per vulnerability
CREATE TABLE IF NOT EXISTS findings (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  scan_id BIGINT NOT NULL REFERENCES pr_scans(id) ON DELETE CASCADE,
  rule_id TEXT,
  file TEXT NOT NULL,
  line INTEGER,
  matched_text TEXT,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT,
  confidence DOUBLE PRECISION DEFAULT 1.0,
  cwe TEXT,
  pattern_hash TEXT,
  ai_explanation TEXT,
  ai_why_risky TEXT,
  ai_fix TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS findings_scan_idx ON findings (scan_id);

-- GitHub App installations
CREATE TABLE IF NOT EXISTS installations (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  installation_id BIGINT UNIQUE NOT NULL,
  owner TEXT,
  owner_type TEXT,
  installed_at TIMESTAMPTZ DEFAULT now(),
  uninstalled_at TIMESTAMPTZ
);

-- Security Memory: where each finding came from
CREATE TABLE IF NOT EXISTS finding_origins (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  finding_id BIGINT NOT NULL UNIQUE REFERENCES findings(id) ON DELETE CASCADE,
  owner TEXT,
  repo TEXT,
  rule_id TEXT,
  pattern_hash TEXT,
  file TEXT,
  line INTEGER,
  commit_sha TEXT,
  pr_number INTEGER,
  author TEXT,
  authored_at TIMESTAMPTZ,
  ai_assisted INTEGER DEFAULT 0,
  ai_source TEXT,
  pr_title TEXT,
  pr_url TEXT,
  resolved_at TIMESTAMPTZ DEFAULT now()
);

-- Security Memory: one row per (repo, rule, normalized pattern)
CREATE TABLE IF NOT EXISTS finding_history (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  pattern_hash TEXT NOT NULL,
  normalized_snippet TEXT,
  sample_file TEXT,
  occurrences INTEGER NOT NULL DEFAULT 1,
  reintroduced_count INTEGER NOT NULL DEFAULT 0,
  first_seen_at TIMESTAMPTZ DEFAULT now(),
  first_pr_number INTEGER,
  first_author TEXT,
  first_scan_id BIGINT,
  last_seen_at TIMESTAMPTZ DEFAULT now(),
  last_pr_number INTEGER,
  last_author TEXT,
  last_scan_id BIGINT,
  UNIQUE (owner, repo, rule_id, pattern_hash)
);

-- PR reviews waiting to run, running, or finished. Saved before GitHub's
-- webhook is acknowledged, so a crash or deploy cannot lose a review.
CREATE TABLE IF NOT EXISTS jobs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pull_number INTEGER NOT NULL,
  installation_id BIGINT,
  status TEXT NOT NULL DEFAULT 'queued', -- queued | running | done | failed | superseded
  attempts INTEGER NOT NULL DEFAULT 0,
  run_after TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until TIMESTAMPTZ, -- a running job past this time belonged to a dead worker
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
-- At most one waiting job per PR: several quick pushes need only one review.
CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_queued_per_pr
  ON jobs (owner, repo, pull_number) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS jobs_active_idx
  ON jobs (status) WHERE status IN ('queued', 'running');
