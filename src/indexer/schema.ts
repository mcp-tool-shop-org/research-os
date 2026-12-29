/**
 * Index DB schema version. Written to the `meta` table on every `applySchema`
 * pass; surfaces via `setMeta('schema_version', ...)` further down this file.
 *
 * **v1.0 contract — B-A-003 disclosure path:**
 *   Bumping `SCHEMA_VERSION` requires deleting `.research-os/index.sqlite` on
 *   next run. There is no automatic migration yet: the read path does not
 *   compare stored vs current and there are no `ALTER TABLE` migrations
 *   wired up. A toolchain running against an older-version DB would silently
 *   coexist via `INSERT OR REPLACE` against `IF NOT EXISTS` tables, producing
 *   inconsistent column sets on read.
 *
 *   Read-side enforcement (`readSchemaVersion` + `INDEX_SCHEMA_NEWER_THAN_TOOL`
 *   refusal + additive `ALTER TABLE` migrations) is the post-v1.0 fix tracked
 *   under B-A-003. Until then, the version field is informational — the v1.0
 *   contract is "delete-and-rebuild on bump." Documented in `SHIP_GATE.md`.
 */
export const SCHEMA_VERSION = 1;

export const DDL_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS artifacts (
    artifact_id TEXT PRIMARY KEY,
    artifact_type TEXT NOT NULL,
    section_id TEXT,
    path TEXT NOT NULL,
    sha256 TEXT,
    bytes INTEGER,
    indexed_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS sections (
    section_id TEXT PRIMARY KEY,
    purpose TEXT,
    status TEXT,
    max_time_minutes INTEGER,
    min_sources INTEGER,
    primary_sources_required INTEGER,
    contradictions_required INTEGER,
    indexed_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS sources (
    source_id TEXT PRIMARY KEY,
    section_id TEXT,
    url TEXT,
    publisher TEXT,
    source_type TEXT,
    relevance TEXT,
    asserts TEXT,
    scope TEXT,
    not_field TEXT,
    fetched_at TEXT,
    published_at TEXT,
    artifact_path TEXT NOT NULL,
    indexed_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS claims (
    claim_id TEXT PRIMARY KEY,
    section_id TEXT NOT NULL,
    source_ids_json TEXT NOT NULL,
    asserts TEXT NOT NULL,
    scope TEXT,
    not_field TEXT,
    evidence_excerpt TEXT NOT NULL,
    confidence TEXT,
    extractor TEXT,
    extraction_method TEXT,
    review_state TEXT,
    artifact_path TEXT NOT NULL,
    indexed_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS contradictions (
    contradiction_id TEXT PRIMARY KEY,
    section_id TEXT NOT NULL,
    type TEXT,
    severity TEXT,
    status TEXT,
    overlap_assessment TEXT,
    claim_ids_json TEXT NOT NULL,
    source_ids_json TEXT NOT NULL,
    summary TEXT,
    detector TEXT,
    artifact_path TEXT NOT NULL,
    indexed_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS review_findings (
    finding_id TEXT PRIMARY KEY,
    section_id TEXT NOT NULL,
    category TEXT,
    severity TEXT,
    claim_ids_json TEXT NOT NULL,
    source_ids_json TEXT NOT NULL,
    summary TEXT,
    required_action TEXT,
    reviewer TEXT,
    artifact_path TEXT NOT NULL,
    indexed_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS claim_reviews (
    rowid_pk INTEGER PRIMARY KEY AUTOINCREMENT,
    claim_id TEXT NOT NULL,
    section_id TEXT NOT NULL,
    decision TEXT,
    reason TEXT,
    reviewer TEXT,
    created_at TEXT,
    artifact_path TEXT NOT NULL,
    indexed_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS gate_results (
    section_id TEXT PRIMARY KEY,
    verdict TEXT,
    synthesis_eligible INTEGER,
    failures_json TEXT,
    warnings_json TEXT,
    blocking_reasons_json TEXT,
    waivers_json TEXT,
    next_actions_json TEXT,
    artifact_path TEXT NOT NULL,
    checked_at TEXT,
    indexed_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS fetch_receipts (
    receipt_id TEXT PRIMARY KEY,
    source_id TEXT,
    section_id TEXT,
    status INTEGER,
    fetch_outcome TEXT,
    content_type TEXT,
    sha256 TEXT,
    fetched_at TEXT,
    raw_text_path TEXT,
    artifact_path TEXT NOT NULL,
    indexed_at TEXT NOT NULL
  )`,

  `CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
    record_type UNINDEXED,
    record_id UNINDEXED,
    section_id UNINDEXED,
    artifact_path UNINDEXED,
    text,
    prefix='2 3 4'
  )`,

  `CREATE INDEX IF NOT EXISTS idx_sources_section ON sources(section_id)`,
  `CREATE INDEX IF NOT EXISTS idx_claims_section ON claims(section_id)`,
  `CREATE INDEX IF NOT EXISTS idx_contradictions_section ON contradictions(section_id)`,
  `CREATE INDEX IF NOT EXISTS idx_findings_section ON review_findings(section_id)`,
  `CREATE INDEX IF NOT EXISTS idx_reviews_claim ON claim_reviews(claim_id)`,
  `CREATE INDEX IF NOT EXISTS idx_receipts_source ON fetch_receipts(source_id)`,
];

export const MANAGED_TABLES: readonly string[] = [
  'facts_fts',
  'fetch_receipts',
  'gate_results',
  'claim_reviews',
  'review_findings',
  'contradictions',
  'claims',
  'sources',
  'sections',
  'artifacts',
  'meta',
] as const;

export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

export function applySchema(db: import('better-sqlite3').Database): void {
  db.pragma(`busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const ddl of DDL_STATEMENTS) {
    db.exec(ddl);
  }
  const setMeta = db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)');
  setMeta.run('schema_version', String(SCHEMA_VERSION));
}
