import { z } from 'zod';

import { ResearchOSError } from '../errors.js';
import type { QueryHit } from './types.js';

const nullableString = z
  .string()
  .nullable()
  .optional()
  .transform((v) => v ?? null);

const nullableNumber = z
  .number()
  .nullable()
  .optional()
  .transform((v) => v ?? null);

export const RecordTypeSchema = z.enum([
  'section',
  'source',
  'claim',
  'contradiction',
  'review_finding',
  'claim_review',
  'gate_result',
  'fetch_receipt',
  'pack_audit',
  'audit_rollup',
]);

const QueryRowSchema = z.object({
  record_type: RecordTypeSchema,
  record_id: z.string(),
  section_id: nullableString,
  artifact_path: z.string(),
  snippet: z
    .string()
    .nullable()
    .optional()
    .transform((v) => v ?? ''),
  rank: z.number(),
});

const SourceRowSchema = z.object({
  source_id: z.string(),
  section_id: nullableString,
  url: nullableString,
  publisher: nullableString,
  source_type: nullableString,
  relevance: nullableString,
  asserts: nullableString,
  scope: nullableString,
  not_field: nullableString,
  fetched_at: nullableString,
  published_at: nullableString,
  artifact_path: z.string(),
});

const ClaimRowSchema = z.object({
  claim_id: z.string(),
  section_id: z.string(),
  source_ids_json: nullableString,
  source_hashes_json: nullableString,
  asserts: nullableString,
  scope: nullableString,
  not_field: nullableString,
  evidence_excerpt_ids_json: nullableString,
  evidence_excerpt: nullableString,
  evidence_location: nullableString,
  confidence: nullableString,
  extractor: nullableString,
  extraction_method: nullableString,
  created_at: nullableString,
  review_state: nullableString,
  frame_excluded: nullableNumber,
  frame_exclusion_reason: nullableString,
  frame_exclusion_rationale: nullableString,
  rescue_status: nullableString,
  rescue_eligibility_check_json: nullableString,
  rescue_boundary: nullableString,
  artifact_path: z.string(),
});

const ContradictionRowSchema = z.object({
  contradiction_id: z.string(),
  section_id: z.string(),
  type: nullableString,
  severity: nullableString,
  status: nullableString,
  overlap_assessment: nullableString,
  claim_ids_json: nullableString,
  source_ids_json: nullableString,
  summary: nullableString,
  detector: nullableString,
  artifact_path: z.string(),
});

const ReviewFindingRowSchema = z.object({
  finding_id: z.string(),
  section_id: z.string(),
  category: nullableString,
  severity: nullableString,
  claim_ids_json: nullableString,
  source_ids_json: nullableString,
  summary: nullableString,
  required_action: nullableString,
  reviewer: nullableString,
  artifact_path: z.string(),
});

const GateResultRowSchema = z.object({
  section_id: z.string(),
  verdict: nullableString,
  synthesis_eligible: nullableNumber,
  blocking_reasons_json: nullableString,
  waivers_json: nullableString,
  next_actions_json: nullableString,
  artifact_path: z.string(),
  checked_at: nullableString,
});

const RescueEligibilityCheckSchema = z.object({
  peer_count: z.number().int().nonnegative(),
  threshold: z.number().int().positive(),
  passed: z.boolean(),
});

export type ValidatedSourceRow = z.infer<typeof SourceRowSchema>;
export type ValidatedClaimRow = z.infer<typeof ClaimRowSchema>;
export type ValidatedContradictionRow = z.infer<typeof ContradictionRowSchema>;
export type ValidatedReviewFindingRow = z.infer<typeof ReviewFindingRowSchema>;
export type ValidatedGateResultRow = z.infer<typeof GateResultRowSchema>;
export type RescueEligibilityCheck = z.infer<typeof RescueEligibilityCheckSchema>;

function parseRow<T>(table: string, schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const detail = result.error.issues
      .map((i) => `${i.path.join('.') || '<row>'}: ${i.message}`)
      .join('; ');
    throw new ResearchOSError(
      `Invalid SQLite row in ${table}: ${detail}`,
      'INDEX_ROW_INVALID',
      `Rebuild the SQLite index with \`research-os index build --all\`. See handbook/recovery.md.`,
    );
  }
  return result.data;
}

export function parseQueryRow(raw: unknown): QueryHit {
  return parseRow('facts_fts', QueryRowSchema, raw);
}

export function parseSourceRow(raw: unknown): ValidatedSourceRow {
  return parseRow('sources', SourceRowSchema, raw);
}

export function parseClaimRow(raw: unknown): ValidatedClaimRow {
  return parseRow('claims', ClaimRowSchema, raw);
}

export function parseContradictionRow(raw: unknown): ValidatedContradictionRow {
  return parseRow('contradictions', ContradictionRowSchema, raw);
}

export function parseReviewFindingRow(raw: unknown): ValidatedReviewFindingRow {
  return parseRow('review_findings', ReviewFindingRowSchema, raw);
}

export function parseGateResultRow(raw: unknown): ValidatedGateResultRow {
  return parseRow('gate_results', GateResultRowSchema, raw);
}

export function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    const checked = z.array(z.string()).safeParse(parsed);
    return checked.success ? checked.data : [];
  } catch {
    return [];
  }
}

export function parseJsonUnknownArray(raw: string | null | undefined): unknown[] {
  if (typeof raw !== 'string' || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function parseRescueEligibilityCheck(
  raw: string | null | undefined,
): RescueEligibilityCheck | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const checked = RescueEligibilityCheckSchema.safeParse(parsed);
    return checked.success ? checked.data : null;
  } catch {
    return null;
  }
}
