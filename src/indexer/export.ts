import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { PackNotFoundError } from '../errors.js';
import { openIndexDb, indexDbPath } from './db.js';
import { IndexNotBuiltError } from './query.js';
import {
  parseClaimRow,
  parseContradictionRow,
  parseGateResultRow,
  parseJsonStringArray,
  parseJsonUnknownArray,
  parseRescueEligibilityCheck,
  parseReviewFindingRow,
  parseSourceRow,
} from './row-parsers.js';
import type { ExportOptions, ExportSummary } from './types.js';

interface FactRow {
  fact_type: string;
  id: string;
  section_id: string | null;
  text: string;
  artifact_path: string;
  metadata: Record<string, unknown>;
  pack_origin: string;
  exported_at: string;
}

export async function exportRepoKnowledge(options: ExportOptions): Promise<ExportSummary> {
  const packPath = options.packPath ? resolve(options.packPath) : process.cwd();
  if (!existsSync(packPath)) throw new PackNotFoundError(packPath);
  const dbPath = indexDbPath(packPath);
  if (!existsSync(dbPath)) throw new IndexNotBuiltError(dbPath);

  const outPath = options.outPath
    ? resolve(options.outPath)
    : join(packPath, 'evidence', 'repo-knowledge', 'research-os-facts.jsonl');
  await mkdir(dirname(outPath), { recursive: true });

  const db = openIndexDb({ packPath, readonly: true });
  const now = new Date().toISOString();
  const facts: FactRow[] = [];
  const byType: Record<string, number> = {};
  const incr = (t: string): void => {
    byType[t] = (byType[t] ?? 0) + 1;
  };

  try {
    const sources = db.prepare(`SELECT * FROM sources`).all();
    for (const raw of sources) {
      const r = parseSourceRow(raw);
      facts.push({
        fact_type: 'research_os.source',
        id: r.source_id,
        section_id: r.section_id,
        text: [r.asserts, r.scope, r.not_field].filter(Boolean).join(' '),
        artifact_path: r.artifact_path,
        metadata: {
          url: r.url,
          publisher: r.publisher,
          source_type: r.source_type,
          relevance: r.relevance,
          fetched_at: r.fetched_at,
          published_at: r.published_at,
        },
        pack_origin: packPath,
        exported_at: now,
      });
      incr('research_os.source');
    }

    const claims = db
      .prepare(`SELECT * FROM claims WHERE COALESCE(frame_excluded, 0) = 0`)
      .all();
    for (const raw of claims) {
      const r = parseClaimRow(raw);
      const rescueEligibilityCheck = parseRescueEligibilityCheck(
        r.rescue_eligibility_check_json,
      );
      facts.push({
        fact_type: 'research_os.claim',
        id: r.claim_id,
        section_id: r.section_id,
        text: [r.asserts, r.scope, r.not_field, r.evidence_excerpt, r.rescue_boundary]
          .filter(Boolean)
          .join(' '),
        artifact_path: r.artifact_path,
        metadata: {
          source_ids: parseJsonStringArray(r.source_ids_json),
          source_hashes: parseJsonStringArray(r.source_hashes_json),
          evidence_excerpt_ids: parseJsonStringArray(r.evidence_excerpt_ids_json),
          evidence_location: r.evidence_location,
          confidence: r.confidence,
          extractor: r.extractor,
          extraction_method: r.extraction_method,
          created_at: r.created_at,
          review_state: r.review_state,
          frame_excluded: false,
          ...(r.rescue_status !== null ? { rescue_status: r.rescue_status } : {}),
          ...(rescueEligibilityCheck !== null
            ? { rescue_eligibility_check: rescueEligibilityCheck }
            : {}),
          ...(r.rescue_boundary !== null ? { rescue_boundary: r.rescue_boundary } : {}),
        },
        pack_origin: packPath,
        exported_at: now,
      });
      incr('research_os.claim');
    }

    const contradictions = db.prepare(`SELECT * FROM contradictions`).all();
    for (const raw of contradictions) {
      const r = parseContradictionRow(raw);
      facts.push({
        fact_type: 'research_os.contradiction',
        id: r.contradiction_id,
        section_id: r.section_id,
        text: r.summary ?? '',
        artifact_path: r.artifact_path,
        metadata: {
          type: r.type,
          severity: r.severity,
          status: r.status,
          overlap_assessment: r.overlap_assessment,
          claim_ids: parseJsonStringArray(r.claim_ids_json),
          source_ids: parseJsonStringArray(r.source_ids_json),
          detector: r.detector,
        },
        pack_origin: packPath,
        exported_at: now,
      });
      incr('research_os.contradiction');
    }

    const findings = db.prepare(`SELECT * FROM review_findings`).all();
    for (const raw of findings) {
      const r = parseReviewFindingRow(raw);
      facts.push({
        fact_type: 'research_os.review_finding',
        id: r.finding_id,
        section_id: r.section_id,
        text: [r.summary, r.required_action].filter(Boolean).join(' '),
        artifact_path: r.artifact_path,
        metadata: {
          category: r.category,
          severity: r.severity,
          claim_ids: parseJsonStringArray(r.claim_ids_json),
          source_ids: parseJsonStringArray(r.source_ids_json),
          reviewer: r.reviewer,
        },
        pack_origin: packPath,
        exported_at: now,
      });
      incr('research_os.review_finding');
    }

    const gates = db.prepare(`SELECT * FROM gate_results`).all();
    for (const raw of gates) {
      const r = parseGateResultRow(raw);
      const blockingReasons = parseJsonStringArray(r.blocking_reasons_json);
      const waivers = parseJsonUnknownArray(r.waivers_json);
      const nextActions = parseJsonStringArray(r.next_actions_json);
      facts.push({
        fact_type: 'research_os.gate_result',
        id: r.section_id,
        section_id: r.section_id,
        text: [r.verdict, ...blockingReasons].filter(Boolean).join(' '),
        artifact_path: r.artifact_path,
        metadata: {
          verdict: r.verdict,
          synthesis_eligible: r.synthesis_eligible === 1,
          checked_at: r.checked_at,
          blocking_reasons: blockingReasons,
          waivers,
          next_actions: nextActions,
        },
        pack_origin: packPath,
        exported_at: now,
      });
      incr('research_os.gate_result');
    }
  } finally {
    db.close();
  }

  const text = facts.map((f) => JSON.stringify(f)).join('\n') + (facts.length > 0 ? '\n' : '');
  await writeFile(outPath, text, 'utf8');

  return {
    outPath,
    factCount: facts.length,
    byType,
  };
}
