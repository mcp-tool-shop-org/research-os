import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { parse as yamlParse } from 'yaml';
import type Database from 'better-sqlite3';

import { PackNotFoundError, SectionNotFoundError } from '../errors.js';
import { ResearchYamlSchema, type ResearchYaml } from '../intake/schema.js';
import { ClaimSchema, type Claim } from '../claims/schema.js';
import { ContradictionSchema, type Contradiction } from '../contradictions/schema.js';
import {
  ContradictionResolutionSchema,
  type ContradictionResolution,
} from '../contradictions/resolution-schema.js';
import {
  FetchReceiptSchema,
  SourceCardSchema,
  type FetchReceipt,
  type SourceCard,
} from '../sources/schema.js';
import {
  SourceCardOverrideSchema,
  type SourceCardOverride,
} from '../sources/source-card-overrides-schema.js';
import { getEffectivePublisher, getEffectiveSourceType } from '../sources/effective-card.js';
import {
  SectionGateResultSchema,
  type SectionGateResult,
} from '../gates/schema.js';
import {
  ClaimReviewSchema,
  ReviewFindingSchema,
  type ClaimReview,
  type ReviewFinding,
} from '../review/schema.js';

import { openIndexDb, indexDbPath } from './db.js';
import { buildEffectiveStatuses } from '../util/ledger.js';
import type { IndexBuildOptions, IndexBuildSummary, IndexBuildWarning } from './types.js';

function relPath(packPath: string, abs: string): string {
  return relative(packPath, abs).split('\\').join('/');
}

/**
 * B-A-002 — per-line resilient JSONL reader. One malformed JSON line or one
 * Zod parse failure used to abort the entire `research-os index` build. It now
 * pushes a structured `malformed_jsonl` warning (1-based line number, pack-
 * relative path, error message) and continues with the next line. Sibling
 * readers (`excerpts/ledger.ts:27`, `discover/run.ts:74`, `triage/run.ts`,
 * `density/run.ts`) already skip-malformed; this brings the indexer in line.
 */
async function tryReadJsonl<T>(
  packPath: string,
  rel: string,
  parse: (raw: unknown) => T,
  warnings: IndexBuildWarning[],
  files: Map<string, string>,
): Promise<T[]> {
  const path = join(packPath, rel);
  if (!existsSync(path)) return [];
  const text = await readFile(path, 'utf8');
  files.set(path, text);
  const out: T[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    try {
      out.push(parse(JSON.parse(line)));
    } catch (err) {
      warnings.push({
        kind: 'malformed_jsonl',
        path: rel,
        line: i + 1,
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
  }
  return out;
}

/**
 * B-A-002 — per-file resilient source-card reader. Before this, one malformed
 * `evidence/source-cards/*.json` aborted the entire build. It now pushes a
 * `malformed_source_card` warning and continues with the next file. Healthy
 * cards from the same section still index.
 */
async function readSourceCards(
  packPath: string,
  warnings: IndexBuildWarning[],
): Promise<SourceCard[]> {
  const dir = join(packPath, 'evidence', 'source-cards');
  if (!existsSync(dir)) return [];
  const { readdir } = await import('node:fs/promises');
  const entries = await readdir(dir);
  const cards: SourceCard[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const abs = join(dir, entry);
    try {
      const text = await readFile(abs, 'utf8');
      cards.push(SourceCardSchema.parse(JSON.parse(text)));
    } catch (err) {
      warnings.push({
        kind: 'malformed_source_card',
        path: relPath(packPath, abs),
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
  }
  return cards;
}

async function readGateResult(
  packPath: string,
  sectionId: string,
  warnings: IndexBuildWarning[],
  files: Map<string, string>,
): Promise<SectionGateResult | null> {
  const rel = `audits/${sectionId}-gate.json`;
  const path = join(packPath, rel);
  if (!existsSync(path)) return null;
  try {
    const text = await readFile(path, 'utf8');
    const parsed = SectionGateResultSchema.parse(JSON.parse(text));
    files.set(path, text);
    return parsed;
  } catch (err) {
    warnings.push({
      kind: 'malformed_gate_result',
      path: rel,
      section_id: sectionId,
      reason: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}


function fileSha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function indexSection(args: {
  db: Database.Database;
  packPath: string;
  research: ResearchYaml;
  sectionId: string;
  now: string;
  counts: IndexBuildSummary;
  allCards: SourceCard[];
  allOverrides: SourceCardOverride[];
  overridesText?: string;
  allReceipts: FetchReceipt[];
  fetchText?: string;
}): Promise<void> {
  const { db, packPath, research, sectionId, now, counts } = args;
  const warnings = counts.warnings;
  const files = new Map<string, string>();
  const { allCards, allOverrides, overridesText, allReceipts, fetchText } = args;

  const section = research.sections.find((s) => s.id === sectionId);
  if (!section) throw new SectionNotFoundError(sectionId);
  const sectionDir = join(packPath, 'sections', sectionId);
  if (!existsSync(sectionDir)) throw new SectionNotFoundError(sectionId);

  // A-010 — prepare every per-row statement once at section start.
  const insertArtifact = db.prepare(
    `INSERT OR REPLACE INTO artifacts(artifact_id, artifact_type, section_id, path, sha256, bytes, indexed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertFts = db.prepare(
    `INSERT INTO facts_fts(record_type, record_id, section_id, artifact_path, text)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const insertSource = db.prepare(
    `INSERT OR REPLACE INTO sources(
      source_id, section_id, url, publisher, source_type, relevance,
      asserts, scope, not_field, fetched_at, published_at, artifact_path, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertClaim = db.prepare(
    `INSERT OR REPLACE INTO claims(
      claim_id, section_id, source_ids_json, source_hashes_json, asserts, scope, not_field,
      evidence_excerpt_ids_json, evidence_excerpt, evidence_location, confidence, extractor,
      extraction_method, created_at, review_state, frame_excluded, frame_exclusion_reason,
      frame_exclusion_rationale, rescue_status, rescue_eligibility_check_json, rescue_boundary,
      artifact_path, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertContradiction = db.prepare(
    `INSERT OR REPLACE INTO contradictions(
      contradiction_id, section_id, type, severity, status, overlap_assessment,
      claim_ids_json, source_ids_json, summary, detector, artifact_path, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertFinding = db.prepare(
    `INSERT OR REPLACE INTO review_findings(
      finding_id, section_id, category, severity, claim_ids_json, source_ids_json,
      summary, required_action, reviewer, artifact_path, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertClaimReview = db.prepare(
    `INSERT INTO claim_reviews(
      claim_id, section_id, decision, reason, reviewer, created_at, artifact_path, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertGateResult = db.prepare(
    `INSERT OR REPLACE INTO gate_results(
      section_id, verdict, synthesis_eligible,
      failures_json, warnings_json, blocking_reasons_json, waivers_json, next_actions_json,
      artifact_path, checked_at, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertFetchReceipt = db.prepare(
    `INSERT OR REPLACE INTO fetch_receipts(
      receipt_id, source_id, section_id, status, fetch_outcome, content_type,
      sha256, fetched_at, raw_text_path, artifact_path, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertSectionRow = db.prepare(
    `INSERT OR REPLACE INTO sections(section_id, purpose, status, max_time_minutes,
       min_sources, primary_sources_required, contradictions_required, indexed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const deleteSources = db.prepare('DELETE FROM sources WHERE section_id = ?');
  const deleteClaims = db.prepare('DELETE FROM claims WHERE section_id = ?');
  const deleteContradictions = db.prepare('DELETE FROM contradictions WHERE section_id = ?');
  const deleteReviewFindings = db.prepare('DELETE FROM review_findings WHERE section_id = ?');
  const deleteClaimReviews = db.prepare('DELETE FROM claim_reviews WHERE section_id = ?');
  const deleteGateResults = db.prepare('DELETE FROM gate_results WHERE section_id = ?');
  const deleteFetchReceipts = db.prepare('DELETE FROM fetch_receipts WHERE section_id = ?');
  const deleteArtifacts = db.prepare('DELETE FROM artifacts WHERE section_id = ?');
  const deleteFactsFts = db.prepare('DELETE FROM facts_fts WHERE section_id = ?');

  // Nested savepoint within the section transaction owned by build().
  db.transaction(() => {
    deleteSources.run(sectionId);
    deleteClaims.run(sectionId);
    deleteContradictions.run(sectionId);
    deleteReviewFindings.run(sectionId);
    deleteClaimReviews.run(sectionId);
    deleteGateResults.run(sectionId);
    deleteFetchReceipts.run(sectionId);
    deleteArtifacts.run(sectionId);
    deleteFactsFts.run(sectionId);

    insertSectionRow.run(
      section.id,
      section.purpose,
      section.status,
      section.max_time_minutes,
      section.min_sources,
      section.primary_sources_required,
      section.contradictions_required ? 1 : 0,
      now,
    );
  })();

  const recordArtifact = (artifactType: string, rel: string, content: string | null): void => {
    const sha = content === null ? null : fileSha256(content);
    insertArtifact.run(`${sectionId}:${artifactType}`, artifactType, sectionId, rel, sha, content === null ? null : Buffer.byteLength(content, 'utf8'), now);
    counts.artifacts += 1;
  };

  // Sources (cards) — only those tagged for this section
  const sectionSourceIds = new Set<string>();
  const sourcesJsonlPath = join(sectionDir, 'sources.jsonl');
  if (existsSync(sourcesJsonlPath)) {
    const text = await readFile(sourcesJsonlPath, 'utf8');
    recordArtifact('sources_jsonl', relPath(packPath, sourcesJsonlPath), text);
    // B-A-002 — per-line try/catch on the section-local sources.jsonl manifest.
    // One bad line was previously silently swallowed only when it was empty;
    // a malformed JSON line would throw and abort indexSection. Now record a
    // warning and continue.
    const sourcesJsonlRel = relPath(packPath, sourcesJsonlPath);
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as { source_id?: string };
        if (typeof entry.source_id === 'string') sectionSourceIds.add(entry.source_id);
      } catch (err) {
        warnings.push({
          kind: 'malformed_jsonl',
          path: sourcesJsonlRel,
          line: i + 1,
          reason: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
    }
  }
  if (overridesText !== undefined) {
    recordArtifact(
      'source_card_overrides_jsonl',
      relPath(packPath, join(packPath, 'evidence', 'source-card-overrides.jsonl')),
      overridesText,
    );
  }
  for (const card of allCards) {
    if (!sectionSourceIds.has(card.source_id) && card.section_id !== sectionId) continue;
    const cardPath = relPath(packPath, join(packPath, 'evidence', 'source-cards', `${card.source_id}.json`));
    const effectivePublisher = getEffectivePublisher(card, allOverrides);
    const effectiveSourceType = getEffectiveSourceType(card, allOverrides);
    insertSource.run(
      card.source_id,
      sectionId,
      card.url,
      effectivePublisher,
      effectiveSourceType,
      card.relevance,
      card.asserts,
      card.scope,
      card.not,
      card.fetched_at,
      card.published_at,
      cardPath,
      now,
    );
    counts.sources += 1;
    const text = `${card.title}\n${effectivePublisher ?? ''}\n${effectiveSourceType}\n${card.asserts}\n${card.scope ?? ''}\n${card.not ?? ''}\n${card.key_points.join('\n')}`;
    insertFts.run('source', card.source_id, sectionId, cardPath, text);
  }

  // Claims
  const claims = await tryReadJsonl<Claim>(
    packPath,
    `sections/${sectionId}/claims.jsonl`,
    (r) => ClaimSchema.parse(r),
    warnings, files,
  );
  const claimsArtifact = relPath(packPath, join(sectionDir, 'claims.jsonl'));
  if (existsSync(join(sectionDir, 'claims.jsonl'))) {
    const text = files.get(join(sectionDir, 'claims.jsonl'))!;
    recordArtifact('claims_jsonl', claimsArtifact, text);
  }
  for (const claim of claims) {
    const isFrameExcluded = claim.frame_excluded === true;
    insertClaim.run(
      claim.claim_id,
      sectionId,
      JSON.stringify(claim.source_ids),
      JSON.stringify(claim.source_hashes),
      claim.asserts,
      claim.scope,
      claim.not,
      JSON.stringify(claim.evidence_excerpt_ids),
      claim.evidence_excerpt,
      claim.evidence_location,
      claim.confidence,
      claim.extractor,
      claim.extraction_method,
      claim.created_at,
      claim.review_state,
      isFrameExcluded ? 1 : 0,
      claim.frame_exclusion_reason ?? null,
      claim.frame_exclusion_rationale ?? null,
      claim.rescue_status ?? null,
      claim.rescue_eligibility_check ? JSON.stringify(claim.rescue_eligibility_check) : null,
      claim.rescue_boundary ?? null,
      claimsArtifact,
      now,
    );
    counts.claims += 1;
    if (!isFrameExcluded) {
      const ftsText = `${claim.asserts}\n${claim.scope ?? ''}\n${claim.not ?? ''}\n${claim.evidence_excerpt}\n${claim.rescue_boundary ?? ''}`;
      insertFts.run('claim', claim.claim_id, sectionId, claimsArtifact, ftsText);
    }
  }

  // Contradictions + latest-wins resolution overlay (8f995b47)
  const contradictions = await tryReadJsonl<Contradiction>(
    packPath,
    `sections/${sectionId}/contradictions.jsonl`,
    (r) => ContradictionSchema.parse(r),
    warnings, files,
  );
  const contradictionsArtifact = relPath(packPath, join(sectionDir, 'contradictions.jsonl'));
  if (existsSync(join(sectionDir, 'contradictions.jsonl'))) {
    const text = files.get(join(sectionDir, 'contradictions.jsonl'))!;
    recordArtifact('contradictions_jsonl', contradictionsArtifact, text);
  }
  const resolutions = await tryReadJsonl<ContradictionResolution>(
    packPath,
    `sections/${sectionId}/contradiction-resolutions.jsonl`,
    (r) => ContradictionResolutionSchema.parse(r),
    warnings, files,
  );
  const resolutionsAbs = join(sectionDir, 'contradiction-resolutions.jsonl');
  if (existsSync(resolutionsAbs)) {
    const text = files.get(resolutionsAbs)!;
    recordArtifact(
      'contradiction_resolutions_jsonl',
      relPath(packPath, resolutionsAbs),
      text,
    );
  }
  const effectiveStatuses = buildEffectiveStatuses(resolutions);
  for (const c of contradictions) {
    const effectiveStatus = effectiveStatuses.get(c.contradiction_id) ?? c.status;
    insertContradiction.run(
      c.contradiction_id,
      sectionId,
      c.type,
      c.severity,
      effectiveStatus,
      c.overlap_assessment,
      JSON.stringify(c.claim_ids),
      JSON.stringify(c.source_ids),
      c.summary,
      c.detector,
      contradictionsArtifact,
      now,
    );
    counts.contradictions += 1;
    const ftsText = `${c.summary}\n${c.scope_analysis}\n${c.evidence}\n${c.type}\n${c.severity}\n${effectiveStatus}`;
    insertFts.run('contradiction', c.contradiction_id, sectionId, contradictionsArtifact, ftsText);
  }

  // Review findings
  const findings = await tryReadJsonl<ReviewFinding>(
    packPath,
    `audits/${sectionId}-findings.jsonl`,
    (r) => ReviewFindingSchema.parse(r),
    warnings, files,
  );
  const findingsArtifact = relPath(packPath, join(packPath, 'audits', `${sectionId}-findings.jsonl`));
  const findingsAbs = join(packPath, 'audits', `${sectionId}-findings.jsonl`);
  if (existsSync(findingsAbs)) {
    const text = files.get(findingsAbs)!;
    recordArtifact('findings_jsonl', findingsArtifact, text);
  }
  // Dedup findings by ID since the ledger is append-only — keep the latest occurrence
  const findingById = new Map<string, ReviewFinding>();
  for (const f of findings) findingById.set(f.finding_id, f);
  for (const f of findingById.values()) {
    insertFinding.run(
      f.finding_id,
      sectionId,
      f.category,
      f.severity,
      JSON.stringify(f.claim_ids),
      JSON.stringify(f.source_ids),
      f.summary,
      f.required_action,
      f.reviewer,
      findingsArtifact,
      now,
    );
    counts.reviewFindings += 1;
    const ftsText = `${f.category}\n${f.severity}\n${f.summary}\n${f.required_action}\n${f.evidence}`;
    insertFts.run('review_finding', f.finding_id, sectionId, findingsArtifact, ftsText);
  }

  // Claim reviews (append-only ledger — every entry is preserved)
  const reviews = await tryReadJsonl<ClaimReview>(
    packPath,
    `sections/${sectionId}/claim-reviews.jsonl`,
    (r) => ClaimReviewSchema.parse(r),
    warnings, files,
  );
  const reviewsArtifact = relPath(packPath, join(sectionDir, 'claim-reviews.jsonl'));
  const reviewsAbs = join(sectionDir, 'claim-reviews.jsonl');
  if (existsSync(reviewsAbs)) {
    const text = files.get(reviewsAbs)!;
    recordArtifact('claim_reviews_jsonl', reviewsArtifact, text);
  }
  for (const r of reviews) {
    insertClaimReview.run(
      r.claim_id,
      sectionId,
      r.decision,
      r.reason,
      r.reviewer,
      r.created_at,
      reviewsArtifact,
      now,
    );
    counts.claimReviews += 1;
    const ftsText = `${r.decision}\n${r.reason}`;
    insertFts.run('claim_review', `${r.claim_id}@${r.created_at}`, sectionId, reviewsArtifact, ftsText);
  }

  // Gate result
  const gate = await readGateResult(packPath, sectionId, warnings, files);
  if (gate) {
    const gateArtifact = relPath(packPath, join(packPath, 'audits', `${sectionId}-gate.json`));
    const gateText = files.get(join(packPath, 'audits', `${sectionId}-gate.json`))!;
    recordArtifact('gate_json', gateArtifact, gateText);
    insertGateResult.run(
      gate.section_id,
      gate.verdict,
      gate.synthesis_eligible ? 1 : 0,
      JSON.stringify(gate.failures),
      JSON.stringify(gate.warnings),
      JSON.stringify(gate.blocking_reasons),
      JSON.stringify(gate.waivers_applied),
      JSON.stringify(gate.next_actions),
      gateArtifact,
      gate.checked_at,
      now,
    );
    counts.gateResults += 1;
    const ftsText = `${gate.verdict}\n${gate.summary}\n${gate.blocking_reasons.join('\n')}\n${gate.next_actions.join('\n')}`;
    insertFts.run('gate_result', sectionId, sectionId, gateArtifact, ftsText);
  }

  // Fetch receipts (filtered to this section by section_id field)
  const fetchLogAbs = join(packPath, 'evidence', 'fetch-log.jsonl');
  if (fetchText !== undefined) {
    const text = fetchText;
    recordArtifact('fetch_log_jsonl', relPath(packPath, fetchLogAbs), text);
  }
  for (const receipt of allReceipts.filter((r) => r.section_id === sectionId)) {
    insertFetchReceipt.run(
      receipt.receipt_id,
      receipt.source_id,
      receipt.section_id,
      receipt.status,
      receipt.fetch_outcome,
      receipt.content_type,
      receipt.sha256,
      receipt.fetched_at,
      receipt.raw_text_path,
      relPath(packPath, fetchLogAbs),
      now,
    );
    counts.fetchReceipts += 1;
    const ftsText = `${receipt.fetch_outcome} ${receipt.requested_url} ${receipt.title ?? ''} ${receipt.fetch_error ?? ''}`;
    insertFts.run('fetch_receipt', receipt.receipt_id, sectionId, relPath(packPath, fetchLogAbs), ftsText);
  }
}

const ROLLUP_FILES: Array<{ filename: string; recordType: 'pack_audit' | 'audit_rollup'; recordId: string }> = [
  { filename: 'pack-audit.json', recordType: 'pack_audit', recordId: 'pack_audit' },
  { filename: 'orphan-claims.json', recordType: 'audit_rollup', recordId: 'orphan-claims' },
  { filename: 'stale-sources.json', recordType: 'audit_rollup', recordId: 'stale-sources' },
  { filename: 'weak-sources.json', recordType: 'audit_rollup', recordId: 'weak-sources' },
  { filename: 'unresolved-contradictions.json', recordType: 'audit_rollup', recordId: 'unresolved-contradictions' },
  { filename: 'scope-widening-risks.json', recordType: 'audit_rollup', recordId: 'scope-widening-risks' },
  { filename: 'source-diversity-gaps.json', recordType: 'audit_rollup', recordId: 'source-diversity-gaps' },
  { filename: 'synthesis-readiness.json', recordType: 'audit_rollup', recordId: 'synthesis-readiness' },
];

async function indexPackAuditRollups(
  db: Database.Database,
  packPath: string,
  _now: string,
  warnings: IndexBuildWarning[],
): Promise<void> {
  // Pre-read all available rollup files into memory before mutating SQLite so
  // an unreadable file never wipes prior rollup rows outside a transaction.
  const loaded: Array<{
    recordType: 'pack_audit' | 'audit_rollup';
    recordId: string;
    rel: string;
    text: string | null;
  }> = [];

  for (const f of ROLLUP_FILES) {
    const rel = `audits/${f.filename}`;
    const abs = join(packPath, 'audits', f.filename);
    if (!existsSync(abs)) {
      loaded.push({ recordType: f.recordType, recordId: f.recordId, rel, text: null });
      continue;
    }
    try {
      const text = await readFile(abs, 'utf8');
      loaded.push({ recordType: f.recordType, recordId: f.recordId, rel, text });
    } catch (err) {
      warnings.push({
        kind: 'unreadable_audit_rollup',
        path: rel,
        reason: err instanceof Error ? err.message : String(err),
      });
      // Leave prior rollup row intact in facts_fts on read failure.
    }
  }

  const deleteFts = db.prepare(
    `DELETE FROM facts_fts WHERE record_type = ? AND record_id = ?`,
  );
  const insertFts = db.prepare(
    `INSERT INTO facts_fts(record_type, record_id, section_id, artifact_path, text)
     VALUES (?, ?, ?, ?, ?)`,
  );

  db.transaction(() => {
    for (const entry of loaded) {
      deleteFts.run(entry.recordType, entry.recordId);
      if (entry.text !== null) {
        insertFts.run(
          entry.recordType,
          entry.recordId,
          null,
          entry.rel,
          entry.text.slice(0, 24_000),
        );
      }
    }
  })();
}

export async function build(options: IndexBuildOptions): Promise<IndexBuildSummary> {
  const packPath = options.packPath ? resolve(options.packPath) : process.cwd();
  if (!existsSync(join(packPath, 'research.yaml'))) throw new PackNotFoundError(packPath);
  const research = ResearchYamlSchema.parse(yamlParse(await readFile(join(packPath, 'research.yaml'), 'utf8')));

  const targets: string[] = options.sectionId
    ? [options.sectionId]
    : options.all
      ? research.sections.map((s) => s.id)
      : research.sections.map((s) => s.id);

  if (targets.length === 0) {
    throw new Error('No sections to index. Add at least one section to the pack.');
  }

  const db = openIndexDb({ packPath });
  const now = new Date().toISOString();
  const counts: IndexBuildSummary = {
    packPath,
    dbPath: indexDbPath(packPath),
    sectionsIndexed: 0,
    sources: 0,
    claims: 0,
    contradictions: 0,
    reviewFindings: 0,
    claimReviews: 0,
    gateResults: 0,
    fetchReceipts: 0,
    artifacts: 0,
    warnings: [],
  };

  try {
    const allCards = await readSourceCards(packPath, counts.warnings);
    const files = new Map<string, string>();
    const allOverrides = await tryReadJsonl<SourceCardOverride>(
      packPath,
      'evidence/source-card-overrides.jsonl',
      (r) => SourceCardOverrideSchema.parse(r),
      counts.warnings,
      files,
    );
    const overridesText = files.get(join(packPath, 'evidence', 'source-card-overrides.jsonl'));
    const allReceipts = await tryReadJsonl<FetchReceipt>(
      packPath, 'evidence/fetch-log.jsonl', r => FetchReceiptSchema.parse(r), counts.warnings, files,
    );
    const fetchText = files.get(join(packPath, 'evidence/fetch-log.jsonl'));
    for (const sid of targets) {
      // B-A-002 — per-section try/catch. One bad section must not block
      // healthy sections from indexing. Per-line and per-file recovery in
      // tryReadJsonl + readSourceCards already absorbs the common malformed-
      // artifact paths; this outer catch is the backstop for anything that
      // bubbles up (SQL prepare/run errors, unexpected I/O errors against
      // the section directory). We push a structured `section_index_failed`
      // warning and move on.
      try {
        // This connection belongs exclusively to this build. Use explicit SQL
        // because better-sqlite3 transaction callbacks cannot await file I/O.
        const pending = { ...counts };
        db.exec('BEGIN');
        await indexSection({ db, packPath, research, sectionId: sid, now, counts: pending,
          allCards, allOverrides, overridesText, allReceipts, fetchText });
        db.exec('COMMIT');
        Object.assign(counts, pending);
        counts.sectionsIndexed += 1;
      } catch (err) {
        if (db.inTransaction) db.exec('ROLLBACK');
        counts.warnings.push({
          kind: 'section_index_failed',
          section_id: sid,
          reason: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
    }
    await indexPackAuditRollups(db, packPath, now, counts.warnings);
  } finally {
    db.close();
  }

  return counts;
}
