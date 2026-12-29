import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readFile, writeFile, appendFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';

import { init } from '../../src/intake/index.js';
import { add as sectionAdd } from '../../src/sections/index.js';
import { handoff as coworkHandoff } from '../../src/cowork/index.js';
import { workspace as synthWorkspace } from '../../src/synth/index.js';
import { audit } from '../../src/audit/index.js';
import { freeze } from '../../src/freeze/index.js';
import { publish, verifyPack } from '../../src/pack/publish/index.js';
import { PackManifestSchema } from '../../src/pack/publish/schema.js';
import { ResearchYamlSchema } from '../../src/intake/schema.js';

function sha256Buf(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function createAndFreezeRealPack(
  workDir: string,
  gateVerdict: 'pass' | 'warn' | 'pass_with_waiver' = 'pass',
): Promise<string> {
  const r = await init({
    topic: 'How does a freshly frozen pack verify end-to-end across research-os and research-packs?',
    decision: 'Verify full freeze-to-publish raw-byte hash contract',
    outDir: workDir,
  });
  const packPath = r.packPath;
  await sectionAdd({ id: '01-test', purpose: 'end-to-end verification probe', packPath });

  const sourceId = 'src_aaaaaaaaaaaa';
  const claimId = 'clm_aaaaaaaaaaaa_heuristic_1';

  const cardDir = join(packPath, 'evidence', 'source-cards');
  await mkdir(cardDir, { recursive: true });
  await writeFile(
    join(cardDir, `${sourceId}.json`),
    JSON.stringify(
      {
        source_id: sourceId,
        receipt_id: `rcpt_${sourceId.replace(/^src_/, '')}_1`,
        section_id: '01-test',
        url: 'https://example.com',
        final_url: 'https://example.com',
        fetched_at: '2026-05-06T22:00:00.000Z',
        publisher: 'p1',
        published_at: null,
        title: 'T',
        source_type: 'secondary',
        relevance: 'unknown',
        key_points: [],
        limitations: [],
        asserts: 'A',
        scope: null,
        not: null,
        extracted_by: 'heuristic',
        extracted_at: '2026-05-06T22:00:00.000Z',
      },
      null,
      2,
    ),
    'utf8',
  );
  await appendFile(
    join(packPath, 'sections', '01-test', 'sources.jsonl'),
    JSON.stringify({ source_id: sourceId, added_at: '2026-05-06T22:00:01.000Z' }) + '\n',
    'utf8',
  );
  await appendFile(
    join(packPath, 'evidence', 'fetch-log.jsonl'),
    JSON.stringify({
      receipt_id: `rcpt_${sourceId.replace(/^src_/, '')}_1`,
      source_id: sourceId,
      section_id: '01-test',
      requested_url: 'https://example.com',
      final_url: 'https://example.com',
      status: 200,
      status_text: 'OK',
      content_type: 'text/html',
      fetched_at: '2026-05-06T22:00:00.000Z',
      byte_count: 100,
      sha256: createHash('sha256').update(sourceId).digest('hex'),
      title: 'T',
      raw_text_path: null,
      fetch_outcome: 'ok',
      fetch_error: null,
      extraction_outcome: 'ok',
      extraction_extractor: 'heuristic',
      extraction_error: null,
    }) + '\n',
    'utf8',
  );
  await appendFile(
    join(packPath, 'sections', '01-test', 'claims.jsonl'),
    JSON.stringify({
      claim_id: claimId,
      section_id: '01-test',
      source_ids: [sourceId],
      source_hashes: ['a'.repeat(64)],
      asserts: 'something',
      scope: 'narrow',
      not: 'broad',
      evidence_excerpt: 'literal',
      evidence_location: null,
      confidence: 'low',
      extractor: 'heuristic',
      extraction_method: 'heuristic_key_point',
      created_at: '2026-05-06T22:00:00.000Z',
      review_state: 'candidate',
    }) + '\n',
    'utf8',
  );
  await appendFile(
    join(packPath, 'sections', '01-test', 'claim-reviews.jsonl'),
    JSON.stringify({
      claim_id: claimId,
      decision: 'accepted_for_synthesis',
      reason: 'test',
      finding_ids: [],
      reviewer: 'heuristic',
      review_method: 'heuristic_field_and_grounding_checks',
      created_at: '2026-05-06T22:00:01.000Z',
    }) + '\n',
    'utf8',
  );

  const gate = {
    section_id: '01-test',
    verdict: gateVerdict,
    summary: 'mock',
    checked_at: '2026-05-06T22:00:00.000Z',
    synthesis_eligible: true,
    gate_results: [],
    failures: [],
    warnings: [],
    waivers_applied: [],
    blocking_reasons: [],
    claim_counts: {
      total: 1,
      candidate: 1,
      with_evidence_excerpt: 1,
      with_source_hashes: 1,
      with_scope: 1,
      with_not: 1,
      universal_scope_null: 0,
      orphans: 0,
    },
    source_counts: {
      total: 1,
      primary: 0,
      secondary: 1,
      forum: 0,
      benchmark: 0,
      docs: 0,
      unknown: 0,
      independent_publishers: 1,
      failed_fetches: 0,
      section_primary: 0,
      section_independent_publishers: 1,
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
      scoped_claims: 1,
      with_not_constraint: 1,
      overgen_risks_total: 0,
      overgen_risks_blocking: 0,
    },
    next_actions: [],
  };
  await mkdir(join(packPath, 'audits'), { recursive: true });
  await writeFile(join(packPath, 'audits', '01-test-gate.json'), JSON.stringify(gate, null, 2), 'utf8');

  const yamlPath = join(packPath, 'research.yaml');
  const research = ResearchYamlSchema.parse(yamlParse(await readFile(yamlPath, 'utf8')));
  research.sections[0]!.status = 'gated';
  await writeFile(yamlPath, yamlStringify(research, { lineWidth: 0 }), 'utf8');

  await coworkHandoff({ packPath });
  await synthWorkspace({ packPath });
  await audit({ packPath });

  await writeFile(
    join(packPath, 'synthesis', 'final-report.md'),
    `# Final Report\n\n## Summary\n\nEnd-to-end frozen pack summary.\n\n## Body\n\nThe accepted claim is [claim:${claimId}].\n`,
    'utf8',
  );
  await audit({ packPath });

  const freezeResult = await freeze({ packPath });
  expect(freezeResult.verdict).toBe('frozen');
  return packPath;
}

describe('freeze -> pack publish end-to-end hash contract', () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'research-os-freeze-publish-e2e-'));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it('hashes raw file bytes for pack_audit_hash and handoff_hash and passes publish verification with zero unlisted files', async () => {
    const packPath = await createAndFreezeRealPack(workDir, 'pass_with_waiver');

    const receiptRaw = await readFile(join(packPath, 'audits', 'freeze-receipt.json'), 'utf8');
    const receipt = JSON.parse(receiptRaw) as {
      verdict: string;
      pack_audit_hash: string;
      handoff_hash: string;
      canonical_artifact_hashes: Array<{ path: string; sha256: string; bytes: number }>;
    };

    const packAuditBytes = await readFile(join(packPath, 'audits', 'pack-audit.json'));
    const handoffBytes = await readFile(join(packPath, 'handoffs', 'cowork-handoff.json'));
    const compactPackAuditHash = sha256Buf(
      Buffer.from(JSON.stringify(JSON.parse(packAuditBytes.toString('utf8'))), 'utf8'),
    );
    const compactHandoffHash = sha256Buf(
      Buffer.from(JSON.stringify(JSON.parse(handoffBytes.toString('utf8'))), 'utf8'),
    );

    // P0 regression check: receipt audit digests match raw on-disk file bytes, NOT compact JSON
    expect(receipt.verdict).toBe('frozen');
    expect(receipt.pack_audit_hash).toBe(sha256Buf(packAuditBytes));
    expect(receipt.pack_audit_hash).not.toBe(compactPackAuditHash);
    expect(receipt.handoff_hash).toBe(sha256Buf(handoffBytes));
    expect(receipt.handoff_hash).not.toBe(compactHandoffHash);

    // Complete pack inventory: freeze-receipt.md and supporting audits/handoffs/sections are fingerprinted
    const paths = new Set(receipt.canonical_artifact_hashes.map((h) => h.path));
    expect(paths.has('research.yaml')).toBe(true);
    expect(paths.has('audits/pack-audit.json')).toBe(true);
    expect(paths.has('audits/pack-audit.md')).toBe(true);
    expect(paths.has('audits/freeze-receipt.md')).toBe(true);
    expect(paths.has('handoffs/cowork-handoff.json')).toBe(true);
    expect(paths.has('handoffs/cowork-master.md')).toBe(true);
    expect(paths.has('sections/01-test/brief.md')).toBe(true);

    // Publish and verify
    const pkgDir = join(workDir, 'published', 'e2e-fresh-pack');
    const pub = await publish({
      fromDir: packPath,
      toDir: pkgDir,
      operatorNotes: 'End-to-end operator note.',
    });
    expect(pub.verifyPassed).toBe(true);
    expect(verifyPack(pkgDir).pass).toBe(true);

    // Verify pass_with_waiver flowed cleanly into pack.manifest.json
    const manifest = JSON.parse(await readFile(join(pkgDir, 'pack.manifest.json'), 'utf8'));
    expect(manifest.sections[0].gate).toBe('pass_with_waiver');

    // Verify README has blank line before horizontal rule (not a setext heading)
    const readme = await readFile(join(pkgDir, 'README.md'), 'utf8');
    expect(readme).toContain(
      'See [`docs/how-to-read-this.md`](docs/how-to-read-this.md) for pack-specific reading notes.\n\n---\n\n## Operator notes\n\nEnd-to-end operator note.\n',
    );

    // Optional cross-repo verification when RESEARCH_PACKS_VERIFY_SCRIPT is supplied
    const externalVerifier = process.env.RESEARCH_PACKS_VERIFY_SCRIPT;
    if (externalVerifier && existsSync(externalVerifier)) {
      const stdout = execFileSync(process.execPath, [externalVerifier, pkgDir], {
        encoding: 'utf8',
      });
      expect(stdout).toContain('PASS');
      expect(stdout).toContain('e2e-fresh-pack');
    }
  });

  it('PackManifestSchema rejects mismatched totals.sections and totals.accepted_claims', () => {
    const valid = {
      name: 'test-pack',
      topic: 'A test topic',
      frozen_at: '2026-05-09T12:00:00.000Z',
      research_os_version: '0.16.0',
      sections: [
        { id: '01-test', accepted_claims: 3, gate: 'pass_with_waiver', synthesis_eligible: true },
      ],
      totals: { sections: 1, accepted_claims: 3, dispositioned: 0, unresolved_contradictions: 0 },
      freeze_receipt_sha256: 'a'.repeat(64),
      operator_notes: '',
    };
    expect(PackManifestSchema.safeParse(valid).success).toBe(true);
    expect(
      PackManifestSchema.safeParse({
        ...valid,
        totals: { ...valid.totals, sections: 2 },
      }).success,
    ).toBe(false);
    expect(
      PackManifestSchema.safeParse({
        ...valid,
        totals: { ...valid.totals, accepted_claims: 99 },
      }).success,
    ).toBe(false);
  });
});
