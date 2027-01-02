import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, appendFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { init } from '../src/intake/index.js';
import { add as sectionAdd } from '../src/sections/index.js';
import {
  build,
  query,
  exportRepoKnowledge,
  openIndexDb,
  indexDbPath,
  IndexSchemaMismatchError,
  SCHEMA_VERSION,
} from '../src/indexer/index.js';
import {
  parseJsonStringArray,
  parseJsonUnknownArray,
  parseRescueEligibilityCheck,
  parseSourceRow,
} from '../src/indexer/row-parsers.js';
import { ResearchOSError } from '../src/errors.js';

let workDir: string;
let packPath: string;

async function setupPack(): Promise<void> {
  const r = await init({
    topic: 'SQLite indexer schema alignment, overrides, and validation',
    outDir: workDir,
  });
  packPath = r.packPath;
  await sectionAdd({ id: '01-test', purpose: 'Indexer schema alignment probe', packPath });
}

async function addSourceCard(args: {
  source_id: string;
  publisher: string | null;
  source_type: string;
  title?: string;
}): Promise<void> {
  const cardDir = join(packPath, 'evidence', 'source-cards');
  await mkdir(cardDir, { recursive: true });
  const card = {
    source_id: args.source_id,
    receipt_id: `rcpt_${args.source_id.replace(/^src_/, '')}_1`,
    section_id: '01-test',
    url: `https://example.org/${args.source_id}`,
    final_url: `https://example.org/${args.source_id}`,
    fetched_at: '2026-05-06T22:00:00.000Z',
    publisher: args.publisher,
    published_at: '2025-12-01T00:00:00.000Z',
    title: args.title ?? `Title ${args.source_id}`,
    source_type: args.source_type,
    relevance: 'high',
    key_points: [`keypoint for ${args.source_id}`],
    limitations: [],
    asserts: `${args.source_id} asserts source evidence`,
    scope: null,
    not: null,
    extracted_by: 'heuristic',
    extracted_at: '2026-05-06T22:00:00.000Z',
  };
  await writeFile(join(cardDir, `${args.source_id}.json`), JSON.stringify(card), 'utf8');
  await appendFile(
    join(packPath, 'sections', '01-test', 'sources.jsonl'),
    JSON.stringify({ source_id: args.source_id, added_at: '2026-05-06T22:00:01.000Z' }) + '\n',
    'utf8',
  );
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'research-os-idx-schema-val-'));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

describe('f53a0123 — ClaimSchema fields and excluded claim filtering', () => {
  it('stores all ClaimSchema fields, excludes frame_excluded claims from FTS & export, and keeps rescued claims', async () => {
    await setupPack();
    await addSourceCard({
      source_id: 'src_aaaaaaaaaaaa',
      publisher: 'Example Research',
      source_type: 'primary',
    });

    const admittedClaim = {
      claim_id: 'clm_aaaaaaaaaaaa_heuristic_1',
      section_id: '01-test',
      source_ids: ['src_aaaaaaaaaaaa'],
      source_hashes: ['a'.repeat(64)],
      asserts: 'Admitted claim about quantum_admitted_token',
      scope: 'controlled benchmark',
      not: 'untested workloads',
      evidence_excerpt_ids: ['ex_aaaaaaaaaaaa_0001'],
      evidence_excerpt: 'Literal excerpt for admitted claim',
      evidence_location: 'section 2, para 3',
      confidence: 'high',
      extractor: 'ollama-intern',
      extraction_method: 'ollama_intern_propositional',
      created_at: '2026-05-10T10:00:00.000Z',
      review_state: 'accepted',
      frame_excluded: false,
    };

    const excludedClaim = {
      claim_id: 'clm_aaaaaaaaaaaa_heuristic_2',
      section_id: '01-test',
      source_ids: ['src_aaaaaaaaaaaa'],
      source_hashes: ['b'.repeat(64)],
      asserts: 'Off-topic claim containing leaked_excluded_token',
      scope: 'unrelated domain',
      not: null,
      evidence_excerpt_ids: ['ex_aaaaaaaaaaaa_0002'],
      evidence_excerpt: 'Off-topic excerpt leaked_excluded_token',
      evidence_location: 'footer',
      confidence: 'low',
      extractor: 'ollama-intern',
      extraction_method: 'ollama_intern_propositional',
      created_at: '2026-05-10T10:01:00.000Z',
      review_state: 'candidate',
      frame_excluded: true,
      frame_exclusion_reason: 'off_topic',
      frame_exclusion_rationale: 'Does not address section purpose',
      rescue_status: 'ineligible_for_rescue',
      rescue_eligibility_check: { peer_count: 1, threshold: 2, passed: false },
    };

    const rescuedClaim = {
      claim_id: 'clm_aaaaaaaaaaaa_heuristic_3',
      section_id: '01-test',
      source_ids: ['src_aaaaaaaaaaaa'],
      source_hashes: ['c'.repeat(64)],
      asserts: 'Rescued moderator claim about rescued_claim_token',
      scope: 'secondary moderator',
      not: 'primary effect',
      evidence_excerpt_ids: ['ex_aaaaaaaaaaaa_0003'],
      evidence_excerpt: 'Literal excerpt for rescued claim',
      evidence_location: 'appendix A',
      confidence: 'medium',
      extractor: 'ollama-intern',
      extraction_method: 'ollama_intern_propositional',
      created_at: '2026-05-10T10:02:00.000Z',
      review_state: 'reviewed',
      frame_excluded: false,
      rescue_status: 'rescued_by_operator',
      rescue_eligibility_check: { peer_count: 2, threshold: 2, passed: true },
      rescue_boundary: 'Cite only with rescue_boundary_token constraint',
    };

    await writeFile(
      join(packPath, 'sections', '01-test', 'claims.jsonl'),
      [admittedClaim, excludedClaim, rescuedClaim].map((c) => JSON.stringify(c)).join('\n') + '\n',
      'utf8',
    );

    const summary = await build({ packPath, all: true });
    expect(summary.claims).toBe(3);

    // 1. SQLite claims table stores all newer ClaimSchema fields accurately.
    const db = openIndexDb({ packPath, readonly: true });
    try {
      const exclRow = db
        .prepare(`SELECT * FROM claims WHERE claim_id = ?`)
        .get('clm_aaaaaaaaaaaa_heuristic_2') as Record<string, unknown>;
      expect(exclRow.frame_excluded).toBe(1);
      expect(exclRow.frame_exclusion_reason).toBe('off_topic');
      expect(exclRow.frame_exclusion_rationale).toBe('Does not address section purpose');
      expect(exclRow.rescue_status).toBe('ineligible_for_rescue');
      expect(JSON.parse(String(exclRow.rescue_eligibility_check_json))).toEqual({
        peer_count: 1,
        threshold: 2,
        passed: false,
      });
      expect(JSON.parse(String(exclRow.source_hashes_json))).toEqual(['b'.repeat(64)]);
      expect(JSON.parse(String(exclRow.evidence_excerpt_ids_json))).toEqual(['ex_aaaaaaaaaaaa_0002']);
      expect(exclRow.evidence_location).toBe('footer');
      expect(exclRow.created_at).toBe('2026-05-10T10:01:00.000Z');
    } finally {
      db.close();
    }

    // 2. Search queries return admitted & rescued claims (including rescue_boundary),
    //    and never leak excluded claims.
    expect(query({ packPath, term: 'quantum_admitted_token' }).totalHits).toBe(1);
    expect(query({ packPath, term: 'rescued_claim_token' }).totalHits).toBe(1);
    expect(query({ packPath, term: 'rescue_boundary_token' }).totalHits).toBe(1);
    expect(query({ packPath, term: 'leaked_excluded_token' }).totalHits).toBe(0);

    // 3. Defense-in-depth: even if an excluded claim row is manually inserted into
    //    facts_fts, query() still filters it out (both with and without recordType).
    const wdb = new Database(indexDbPath(packPath));
    try {
      wdb
        .prepare(
          `INSERT INTO facts_fts(record_type, record_id, section_id, artifact_path, text)
           VALUES ('claim', 'clm_aaaaaaaaaaaa_heuristic_2', '01-test', 'sections/01-test/claims.jsonl', 'leaked_excluded_token')`,
        )
        .run();
    } finally {
      wdb.close();
    }
    expect(query({ packPath, term: 'leaked_excluded_token' }).totalHits).toBe(0);
    expect(
      query({ packPath, term: 'leaked_excluded_token', recordType: 'claim' }).totalHits,
    ).toBe(0);

    // 4. Knowledge export omits excluded claim and preserves new ClaimSchema metadata.
    const exp = await exportRepoKnowledge({ packPath });
    expect(exp.byType['research_os.claim']).toBe(2);
    const lines = (await readFile(exp.outPath, 'utf8')).trim().split('\n');
    const claimFacts = lines
      .map((l) => JSON.parse(l) as { fact_type: string; id: string; text: string; metadata: Record<string, unknown> })
      .filter((f) => f.fact_type === 'research_os.claim');

    expect(claimFacts.map((f) => f.id).sort()).toEqual([
      'clm_aaaaaaaaaaaa_heuristic_1',
      'clm_aaaaaaaaaaaa_heuristic_3',
    ]);

    const exportedAdmitted = claimFacts.find((f) => f.id === 'clm_aaaaaaaaaaaa_heuristic_1')!;
    expect(exportedAdmitted.metadata.source_hashes).toEqual(['a'.repeat(64)]);
    expect(exportedAdmitted.metadata.evidence_excerpt_ids).toEqual(['ex_aaaaaaaaaaaa_0001']);
    expect(exportedAdmitted.metadata.evidence_location).toBe('section 2, para 3');
    expect(exportedAdmitted.metadata.created_at).toBe('2026-05-10T10:00:00.000Z');
    expect(exportedAdmitted.metadata.frame_excluded).toBe(false);

    const exportedRescued = claimFacts.find((f) => f.id === 'clm_aaaaaaaaaaaa_heuristic_3')!;
    expect(exportedRescued.metadata.rescue_status).toBe('rescued_by_operator');
    expect(exportedRescued.metadata.rescue_eligibility_check).toEqual({
      peer_count: 2,
      threshold: 2,
      passed: true,
    });
    expect(exportedRescued.metadata.rescue_boundary).toBe(
      'Cite only with rescue_boundary_token constraint',
    );
    expect(exportedRescued.text).toContain('rescue_boundary_token');
  });
});

describe('f53a0123 — source-card overrides applied during builds', () => {
  it('applies latest-wins publisher and source_type overrides to SQLite, FTS, and exports', async () => {
    await setupPack();
    await addSourceCard({
      source_id: 'src_aaaaaaaaaaaa',
      publisher: 'OldUnoverriddenPub',
      source_type: 'secondary',
    });
    await addSourceCard({
      source_id: 'src_bbbbbbbbbbbb',
      publisher: 'PubToNullOut',
      source_type: 'forum',
    });

    const overrides = [
      JSON.stringify({
        source_id: 'src_aaaaaaaaaaaa',
        url: 'https://example.org/src_aaaaaaaaaaaa',
        previous_source_type: 'secondary',
        new_source_type: 'docs',
        previous_publisher: 'OldUnoverriddenPub',
        new_publisher: 'IntermediatePub',
        reason: 'initial reclassification',
        operator: 'tester',
        created_at: '2026-05-07T01:00:00.000Z',
        pack_version: '0.16.3',
      }),
      JSON.stringify({
        source_id: 'src_aaaaaaaaaaaa',
        url: 'https://example.org/src_aaaaaaaaaaaa',
        previous_source_type: 'docs',
        new_source_type: 'primary',
        previous_publisher: 'IntermediatePub',
        new_publisher: 'CanonicalOverridePub',
        reason: 'verified primary publisher',
        operator: 'tester',
        created_at: '2026-05-07T02:00:00.000Z',
        pack_version: '0.16.3',
      }),
      JSON.stringify({
        source_id: 'src_bbbbbbbbbbbb',
        url: 'https://example.org/src_bbbbbbbbbbbb',
        previous_publisher: 'PubToNullOut',
        new_publisher: null,
        reason: 'unknown publisher',
        operator: 'tester',
        created_at: '2026-05-07T02:00:00.000Z',
        pack_version: '0.16.3',
      }),
      '{malformed override line',
    ];

    await writeFile(
      join(packPath, 'evidence', 'source-card-overrides.jsonl'),
      overrides.join('\n') + '\n',
      'utf8',
    );

    const summary = await build({ packPath, all: true });
    expect(summary.sources).toBe(2);
    expect(
      summary.warnings.some(
        (w) =>
          w.kind === 'malformed_jsonl' &&
          w.path === 'evidence/source-card-overrides.jsonl' &&
          w.line === 4,
      ),
    ).toBe(true);

    // Search reflects overridden publisher and does not leak old publisher
    expect(query({ packPath, term: 'CanonicalOverridePub', recordType: 'source' }).totalHits).toBe(1);
    expect(query({ packPath, term: 'OldUnoverriddenPub', recordType: 'source' }).totalHits).toBe(0);

    // Export reflects overridden metadata
    const exp = await exportRepoKnowledge({ packPath });
    const lines = (await readFile(exp.outPath, 'utf8')).trim().split('\n');
    const sourceFacts = lines
      .map((l) => JSON.parse(l) as { fact_type: string; id: string; metadata: Record<string, unknown> })
      .filter((f) => f.fact_type === 'research_os.source');

    const srcA = sourceFacts.find((f) => f.id === 'src_aaaaaaaaaaaa')!;
    expect(srcA.metadata.publisher).toBe('CanonicalOverridePub');
    expect(srcA.metadata.source_type).toBe('primary');

    const srcB = sourceFacts.find((f) => f.id === 'src_bbbbbbbbbbbb')!;
    expect(srcB.metadata.publisher).toBeNull();
    expect(srcB.metadata.source_type).toBe('forum');
  });
});

describe('f53a0123 — read-only schema-version enforcement', () => {
  it('rejects stale, newer, missing, invalid, and no-meta-table DBs on readonly open, query, and export', async () => {
    await setupPack();
    await build({ packPath, all: true });

    const setStoredVersion = (val: string | null | 'drop-meta') => {
      const db = new Database(indexDbPath(packPath));
      try {
        if (val === 'drop-meta') {
          db.exec('DROP TABLE meta');
        } else if (val === null) {
          db.prepare(`DELETE FROM meta WHERE key = 'schema_version'`).run();
        } else {
          db.prepare(`INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)`).run(
            val,
          );
        }
      } finally {
        db.close();
      }
    };

    // 1. Stale version
    setStoredVersion(String(SCHEMA_VERSION - 1));
    expect(() => openIndexDb({ packPath, readonly: true })).toThrow(IndexSchemaMismatchError);
    expect(() => query({ packPath, term: 'anything' })).toThrow(IndexSchemaMismatchError);
    await expect(exportRepoKnowledge({ packPath })).rejects.toBeInstanceOf(
      IndexSchemaMismatchError,
    );

    // 2. Newer version
    setStoredVersion(String(SCHEMA_VERSION + 1));
    let newerErr: unknown;
    try {
      openIndexDb({ packPath, readonly: true });
    } catch (err) {
      newerErr = err;
    }
    expect(newerErr).toBeInstanceOf(IndexSchemaMismatchError);
    expect((newerErr as IndexSchemaMismatchError).code).toBe('INDEX_SCHEMA_MISMATCH');
    expect((newerErr as IndexSchemaMismatchError).foundVersion).toBe(SCHEMA_VERSION + 1);
    expect((newerErr as IndexSchemaMismatchError).message).toContain('newer than');

    // 3. Missing schema_version key
    setStoredVersion(null);
    let missingErr: unknown;
    try {
      openIndexDb({ packPath, readonly: true });
    } catch (err) {
      missingErr = err;
    }
    expect(missingErr).toBeInstanceOf(IndexSchemaMismatchError);
    expect((missingErr as IndexSchemaMismatchError).foundVersion).toBeNull();
    expect((missingErr as IndexSchemaMismatchError).message).toContain('missing/invalid');

    // 4. Non-numeric schema_version value
    setStoredVersion('not-a-number');
    expect(() => openIndexDb({ packPath, readonly: true })).toThrow(IndexSchemaMismatchError);

    // 5. Missing meta table entirely
    setStoredVersion('drop-meta');
    expect(() => openIndexDb({ packPath, readonly: true })).toThrow(IndexSchemaMismatchError);
  });
});

describe('f53a0123 — nullable SQLite columns, malformed JSON, and row validation', () => {
  it('handles nullable and malformed JSON columns in exportRepoKnowledge without crashing', async () => {
    await setupPack();
    await build({ packPath, all: true });

    const db = new Database(indexDbPath(packPath));
    try {
      // Gate row with ALL nullable columns NULL (previously crashed on blocking_reasons_json.join)
      db.prepare(
        `INSERT INTO gate_results(
          section_id, verdict, synthesis_eligible,
          failures_json, warnings_json, blocking_reasons_json, waivers_json, next_actions_json,
          artifact_path, checked_at, indexed_at
        ) VALUES (?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, NULL, ?)`,
      ).run('01-test', 'audits/01-test-gate.json', '2026-05-10T00:00:00.000Z');

      // Gate row with malformed/wrong-type JSON columns
      db.prepare(
        `INSERT INTO gate_results(
          section_id, verdict, synthesis_eligible,
          failures_json, warnings_json, blocking_reasons_json, waivers_json, next_actions_json,
          artifact_path, checked_at, indexed_at
        ) VALUES (?, 'warn', 1, '{bad', '123', '{not-json', '"not-an-array"', '[1, 2]', ?, '2026-05-10T00:00:00.000Z', ?)`,
      ).run('02-malformed', 'audits/02-malformed-gate.json', '2026-05-10T00:00:00.000Z');

      // Claim row with malformed JSON columns & invalid rescue_eligibility_check JSON
      db.prepare(
        `INSERT INTO claims(
          claim_id, section_id, source_ids_json, source_hashes_json, asserts, scope, not_field,
          evidence_excerpt_ids_json, evidence_excerpt, evidence_location, confidence, extractor,
          extraction_method, created_at, review_state, frame_excluded,
          rescue_status, rescue_eligibility_check_json, rescue_boundary,
          artifact_path, indexed_at
        ) VALUES (?, ?, '{bad', 'null', 'asserts text', NULL, NULL, '[42]', 'excerpt text', NULL,
                  NULL, NULL, NULL, NULL, NULL, 0, NULL, '{"wrong":true}', NULL, ?, ?)`,
      ).run(
        'clm_111111111111_heuristic_1',
        '01-test',
        'sections/01-test/claims.jsonl',
        '2026-05-10T00:00:00.000Z',
      );

      // Contradiction & review finding with malformed JSON + NULL summary
      db.prepare(
        `INSERT INTO contradictions(
          contradiction_id, section_id, type, severity, status, overlap_assessment,
          claim_ids_json, source_ids_json, summary, detector, artifact_path, indexed_at
        ) VALUES (?, ?, NULL, NULL, NULL, NULL, 'not-json', '123', NULL, NULL, ?, ?)`,
      ).run(
        'cnt_111111111111_heuristic',
        '01-test',
        'sections/01-test/contradictions.jsonl',
        '2026-05-10T00:00:00.000Z',
      );

      db.prepare(
        `INSERT INTO review_findings(
          finding_id, section_id, category, severity, claim_ids_json, source_ids_json,
          summary, required_action, reviewer, artifact_path, indexed_at
        ) VALUES (?, ?, NULL, NULL, '{bad', 'null', NULL, NULL, NULL, ?, ?)`,
      ).run(
        'fnd_111111111111',
        '01-test',
        'audits/01-test-findings.jsonl',
        '2026-05-10T00:00:00.000Z',
      );
    } finally {
      db.close();
    }

    const exp = await exportRepoKnowledge({ packPath });
    expect(exp.byType['research_os.gate_result']).toBe(2);
    expect(exp.byType['research_os.claim']).toBe(1);
    expect(exp.byType['research_os.contradiction']).toBe(1);
    expect(exp.byType['research_os.review_finding']).toBe(1);

    const facts = (await readFile(exp.outPath, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { fact_type: string; id: string; text: string; metadata: Record<string, unknown> });

    const nullGate = facts.find(
      (f) => f.fact_type === 'research_os.gate_result' && f.id === '01-test',
    )!;
    expect(nullGate.text).toBe('');
    expect(nullGate.metadata.verdict).toBeNull();
    expect(nullGate.metadata.synthesis_eligible).toBe(false);
    expect(nullGate.metadata.blocking_reasons).toEqual([]);
    expect(nullGate.metadata.waivers).toEqual([]);
    expect(nullGate.metadata.next_actions).toEqual([]);

    const badGate = facts.find(
      (f) => f.fact_type === 'research_os.gate_result' && f.id === '02-malformed',
    )!;
    expect(badGate.text).toBe('warn');
    expect(badGate.metadata.synthesis_eligible).toBe(true);
    expect(badGate.metadata.blocking_reasons).toEqual([]);
    expect(badGate.metadata.waivers).toEqual([]);
    expect(badGate.metadata.next_actions).toEqual([]);

    const badClaim = facts.find((f) => f.fact_type === 'research_os.claim')!;
    expect(badClaim.metadata.source_ids).toEqual([]);
    expect(badClaim.metadata.source_hashes).toEqual([]);
    expect(badClaim.metadata.evidence_excerpt_ids).toEqual([]);
    expect(badClaim.metadata.rescue_eligibility_check).toBeUndefined();
  });

  it('throws structured ResearchOSError(INDEX_ROW_INVALID) on structurally corrupt SQLite rows', async () => {
    await setupPack();
    await build({ packPath, all: true });

    const db = new Database(indexDbPath(packPath));
    try {
      db.prepare(
        `INSERT INTO facts_fts(record_type, record_id, section_id, artifact_path, text)
         VALUES ('invalid_record_type', 'id_1', '01-test', 'sections/01-test/x.jsonl', 'corrupt_row_probe')`,
      ).run();
    } finally {
      db.close();
    }

    let caught: unknown;
    try {
      query({ packPath, term: 'corrupt_row_probe' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ResearchOSError);
    expect((caught as ResearchOSError).code).toBe('INDEX_ROW_INVALID');

    expect(() => parseSourceRow({ source_id: 123 })).toThrow(ResearchOSError);
    expect(parseJsonStringArray(null)).toEqual([]);
    expect(parseJsonUnknownArray('')).toEqual([]);
    expect(parseJsonUnknownArray('{bad')).toEqual([]);
    expect(parseRescueEligibilityCheck(undefined)).toBeNull();
    expect(parseRescueEligibilityCheck('{bad')).toBeNull();
  });
});
