/**
 * Index DB schema version. Written to the `meta` table on every `applySchema`
 * pass; surfaces via `setMeta('schema_version', ...)` further down this file.
 *
 * Writable opens (`openIndexDb({ packPath })`) reconcile version mismatches
 * in-place inside an exclusive transaction before re-applying DDL.
 * Read-only opens (`openIndexDb({ packPath, readonly: true })`) enforce an
 * exact match and throw `IndexSchemaMismatchError` on mismatch or missing
 * `schema_version`.
 */
export const SCHEMA_VERSION = 2;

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
    source_hashes_json TEXT NOT NULL DEFAULT '[]',
    asserts TEXT NOT NULL,
    scope TEXT,
    not_field TEXT,
    evidence_excerpt_ids_json TEXT NOT NULL DEFAULT '[]',
    evidence_excerpt TEXT NOT NULL,
    evidence_location TEXT,
    confidence TEXT,
    extractor TEXT,
    extraction_method TEXT,
    created_at TEXT,
    review_state TEXT,
    frame_excluded INTEGER NOT NULL DEFAULT 0,
    frame_exclusion_reason TEXT,
    frame_exclusion_rationale TEXT,
    rescue_status TEXT,
    rescue_eligibility_check_json TEXT,
    rescue_boundary TEXT,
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
  `CREATE INDEX IF NOT EXISTS idx_claims_frame_excluded ON claims(frame_excluded)`,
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
