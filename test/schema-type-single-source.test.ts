/**
 * Guard & unit tests for:
 *   - 770775f7: Single-source Zod z.infer types for audit, freeze, gates, cowork
 *               (waived/waiver_reason preserved, reason_records,
 *               malformed_jsonl_warnings, cowork defaults, no duplicate schema
 *               declarations in types.ts)
 *   - 4ddc7d84: Unified CallToolClient (zero `as unknown as` MCP casts in src/),
 *               parseMcpExtractEnvelope, src/util/text.ts, src/util/ledger.ts,
 *               dead barrels removed
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  WeakSourceRowSchema,
  SourceDiversityGapRowSchema,
} from '../src/audit/index.js';
import {
  FreezeRefusalPayloadSchema,
  type FreezeRefusalPayload,
} from '../src/freeze/index.js';
import {
  SectionGateResultSchema,
  type SectionGateResult,
} from '../src/gates/index.js';
import {
  CoworkHandoffPayloadSchema,
  type CoworkHandoffPayload,
} from '../src/cowork/index.js';
import {
  extractMcpToolResponse,
  parseMcpExtractEnvelope,
} from '../src/mcp/envelope.js';
import { asTrimmedString, countWords } from '../src/util/text.js';
import { buildEffectiveStatuses, latestDecisionByClaim } from '../src/util/ledger.js';
import { mapWithConcurrency, resolveBoundedConcurrency } from '../src/util/concurrency.js';

const REPO_ROOT = join(__dirname, '..');

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walkTs(full, out);
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('770775f7 — single-source Zod z.infer schemas and drift guard', () => {
  it('WeakSourceRowSchema and SourceDiversityGapRowSchema preserve waived and waiver_reason', () => {
    const weak = WeakSourceRowSchema.parse({
      reason: 'low_independent_publishers',
      section_id: '01-test',
      details: 'single canonical publisher',
      evidence_ids: ['src_1'],
      artifact_path: 'audits/01-test-gate.json',
      waived: true,
      waiver_reason: 'canonical protocol section',
    });
    expect(weak.waived).toBe(true);
    expect(weak.waiver_reason).toBe('canonical protocol section');

    const gap = SourceDiversityGapRowSchema.parse({
      reason: 'low_section_publisher_count',
      section_id: '01-test',
      details: 'single canonical publisher',
      evidence_ids: ['src_1'],
      waived: true,
      waiver_reason: 'canonical protocol section',
    });
    expect(gap.waived).toBe(true);
    expect(gap.waiver_reason).toBe('canonical protocol section');
  });

  it('FreezeRefusalPayload, SectionGateResult, and CoworkHandoffPayload exported from barrels match z.infer', () => {
    const refusal: FreezeRefusalPayload = FreezeRefusalPayloadSchema.parse({
      pack_id: 'pack-1',
      pack_topic: 'Topic',
      checked_at: '2026-05-15T00:00:00.000Z',
      verdict: 'refused',
      reasons: ['audit not ready'],
      blocking_reasons: ['audit not ready'],
      reason_records: [
        { reason_code: 'FREEZE_PACK_AUDIT_NOT_READY', reason: 'audit not ready', blocking: true },
      ],
      missing_artifacts: [],
      invalid_artifacts: [],
      next_actions: [],
      would_freeze: false,
    });
    expect(refusal.reason_records).toHaveLength(1);

    const gate: SectionGateResult = SectionGateResultSchema.parse({
      section_id: '01-test',
      verdict: 'pass',
      summary: 'ok',
      checked_at: '2026-05-15T00:00:00.000Z',
      synthesis_eligible: true,
      gate_results: [],
      failures: [],
      warnings: [],
      waivers_applied: [],
      blocking_reasons: [],
      claim_counts: {
        total: 0,
        candidate: 0,
        with_evidence_excerpt: 0,
        with_source_hashes: 0,
        with_scope: 0,
        with_not: 0,
        universal_scope_null: 0,
        orphans: 0,
      },
      source_counts: {
        total: 0,
        primary: 0,
        secondary: 0,
        forum: 0,
        benchmark: 0,
        docs: 0,
        unknown: 0,
        independent_publishers: 0,
        failed_fetches: 0,
      },
      contradiction_counts: { total: 0, unresolved: 0, blocking: 0, by_type: {} },
      freshness_summary: {
        policy_required: false,
        max_source_age_months: null,
        stale_source_policy: 'warn',
        stale_count: 0,
        unknown_date_count: 0,
      },
      scope_integrity_summary: {
        universal_claims: 0,
        scoped_claims: 0,
        with_not_constraint: 0,
        overgen_risks_total: 0,
        overgen_risks_blocking: 0,
      },
      next_actions: [],
    });
    expect(gate.malformed_jsonl_warnings).toEqual([]);

    const handoff: CoworkHandoffPayload = CoworkHandoffPayloadSchema.parse({
      pack_id: 'p1',
      pack_topic: 'Topic',
      generated_at: '2026-05-15T00:00:00.000Z',
      mode: 'repair_required',
      synthesis_allowed: false,
      summary: 'needs repair',
      sections: [
        {
          section_id: '01-test',
          purpose: 'probe',
          status: 'draft',
          has_gate_run: false,
          has_review_run: false,
          gate_verdict: null,
          synthesis_eligible: false,
          accepted_claim_ids: [],
          repair_claim_ids: [],
          rejected_claim_ids: [],
          candidate_claims_total: 0,
          unresolved_contradiction_ids: [],
          blocking_reasons: [],
          blocking_contradictions_unresolved: 0,
        },
      ],
      accepted_claim_ids: [],
      repair_claim_ids: [],
      blocked_claim_ids: [],
      unresolved_contradiction_ids: [],
      waivers: [],
      gate_verdicts: [],
      review_decisions: [],
      recommended_next_actions: [],
      allowed_write_paths: [],
      forbidden_actions: [],
      index_status: 'missing',
      warnings: [],
    });
    expect(handoff.frame_excluded_claim_ids).toEqual([]);
    expect(handoff.sections[0]?.active_blockers).toEqual([]);
  });

  it('reconciled modules (audit, freeze, gates, cowork) have zero duplicate schema type declarations in types.ts', () => {
    for (const mod of ['audit', 'freeze', 'gates', 'cowork']) {
      const schemaSrc = readFileSync(join(REPO_ROOT, 'src', mod, 'schema.ts'), 'utf8');
      const typesSrc = readFileSync(join(REPO_ROOT, 'src', mod, 'types.ts'), 'utf8');

      const schemaTypes = new Set<string>();
      for (const m of schemaSrc.matchAll(/export\s+type\s+([A-Za-z0-9_]+)\s*=/g)) {
        schemaTypes.add(m[1]!);
      }
      expect(schemaTypes.size).toBeGreaterThan(0);

      const duplicated: string[] = [];
      for (const m of typesSrc.matchAll(/export\s+(?:interface|type)\s+([A-Za-z0-9_]+)/g)) {
        if (schemaTypes.has(m[1]!)) duplicated.push(`${mod}/types.ts:${m[1]!}`);
      }
      expect(duplicated).toEqual([]);
    }
  });
});

describe('4ddc7d84 — MCP client unification, envelope parser, dead files, and shared utils', () => {
  it('removes dead barrels and eliminates `as unknown as` MCP client casts across src/', () => {
    expect(existsSync(join(REPO_ROOT, 'src/sources/extractor.ts'))).toBe(false);
    expect(existsSync(join(REPO_ROOT, 'src/synth/prose/index.ts'))).toBe(false);
    expect(
      readFileSync(join(REPO_ROOT, 'src/claims/extractors/index.ts'), 'utf8'),
    ).not.toContain('void OllamaInternClaimExtractor');

    const mcpCastHits: string[] = [];
    for (const f of walkTs(join(REPO_ROOT, 'src'))) {
      const text = readFileSync(f, 'utf8');
      for (const line of text.split(/\r?\n/)) {
        if (/as\s+unknown\s+as\s+(?:CallToolClient|CriticCallToolClient|ProseCallToolClient)/.test(line)) {
          mcpCastHits.push(`${f}: ${line.trim()}`);
        }
      }
    }
    expect(mcpCastHits).toEqual([]);
  });

  it('parseMcpExtractEnvelope and extractMcpToolResponse handle valid and malformed inputs', () => {
    const ok = parseMcpExtractEnvelope(
      JSON.stringify({ result: { ok: true, data: { label: 'supports_section' } }, model: 'hermes3:8b' }),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.envelope.model).toBe('hermes3:8b');

    const badJson = parseMcpExtractEnvelope('{not json', 'custom invalid json');
    expect(badJson).toEqual({ ok: false, error: 'custom invalid json' });

    const nonObj = parseMcpExtractEnvelope('42');
    expect(nonObj.ok).toBe(false);

    expect(extractMcpToolResponse({ isError: true, content: [{ text: 'boom' }] })).toMatchObject({
      isError: true,
    });
    expect(extractMcpToolResponse(null)).toEqual({});
  });

  it('shared text, ledger, and concurrency helpers work across edge cases', async () => {
    expect(asTrimmedString('  hi  ')).toBe('hi');
    expect(asTrimmedString('   ')).toBeNull();
    expect(asTrimmedString(123)).toBeNull();

    expect(countWords('  one   two\nthree ')).toBe(3);
    expect(countWords('   ')).toBe(0);

    expect(buildEffectiveStatuses(undefined).size).toBe(0);
    const statuses = buildEffectiveStatuses([
      {
        contradiction_id: 'cnt_1',
        status: 'preserved',
        reason: 'earlier',
        resolved_at: '2026-05-15T01:00:00Z',
        resolved_by: 'op',
      },
      {
        contradiction_id: 'cnt_1',
        status: 'resolved',
        reason: 'later',
        resolved_at: '2026-05-15T02:00:00Z',
        resolved_by: 'op',
      },
    ]);
    expect(statuses.get('cnt_1')).toBe('resolved');

    const decisions = latestDecisionByClaim([
      {
        claim_id: 'c1',
        decision: 'rejected',
        reason: 'first',
        finding_ids: [],
        reviewer: 'heuristic',
        review_method: 'm',
        created_at: '2026-05-15T01:00:00Z',
      },
      {
        claim_id: 'c1',
        decision: 'accepted_for_synthesis',
        reason: 'second',
        finding_ids: [],
        reviewer: 'heuristic',
        review_method: 'm',
        created_at: '2026-05-15T02:00:00Z',
      },
    ]);
    expect(decisions.get('c1')?.decision).toBe('accepted_for_synthesis');

    expect(await mapWithConcurrency([], 4, async (x) => x)).toEqual([]);
    expect(await mapWithConcurrency([1, 2, 3], 1, async (x) => x * 2)).toEqual([2, 4, 6]);
    expect(resolveBoundedConcurrency(undefined, '8', 4)).toBe(8);
    expect(resolveBoundedConcurrency(undefined, '999', 4, 1, 16)).toBe(16);
    expect(resolveBoundedConcurrency(undefined, 'bad', 4)).toBe(4);
    expect(resolveBoundedConcurrency(3, '8', 4)).toBe(3);
  });
});
