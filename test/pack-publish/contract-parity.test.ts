/**
 * Pack-publish admission-contract golden-fixture tests (1a5b2192).
 *
 * Verifies PackManifestSchema, generateReadme, and verifyPack invariants
 * across valid, pass_with_waiver, preserved_contradiction_records, CRLF
 * normalization, tampered receipt/audit hashes, non-frozen verdicts,
 * failing integrity checks, duplicate fingerprints, README drift, and
 * orphan files.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { PackManifestSchema } from '../../src/pack/publish/schema.js';
import { generateReadme } from '../../src/pack/publish/readme.js';
import { publish, verifyPack } from '../../src/pack/publish/index.js';
import { createTinyPack } from './helpers.js';

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'ros-contract-parity-'));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

describe('PackManifestSchema contract', () => {
  const validManifest = {
    name: 'sample-pack',
    topic: 'Sample research topic for contract verification',
    frozen_at: '2026-05-15T12:00:00.000Z',
    research_os_version: '0.16.1',
    sections: [
      { id: '01-test', accepted_claims: 3, gate: 'pass_with_waiver', synthesis_eligible: true },
    ],
    totals: {
      sections: 1,
      accepted_claims: 3,
      dispositioned: 1,
      unresolved_contradictions: 0,
      preserved_contradiction_records: 2,
    },
    freeze_receipt_sha256: 'a'.repeat(64),
    operator_notes: '',
  };

  it('accepts pass_with_waiver gate verdicts and preserved_contradiction_records', () => {
    const parsed = PackManifestSchema.safeParse(validManifest);
    expect(parsed.success).toBe(true);
  });

  it('rejects totals.sections mismatch and totals.accepted_claims mismatch', () => {
    expect(
      PackManifestSchema.safeParse({
        ...validManifest,
        totals: { ...validManifest.totals, sections: 2 },
      }).success,
    ).toBe(false);
    expect(
      PackManifestSchema.safeParse({
        ...validManifest,
        totals: { ...validManifest.totals, accepted_claims: 99 },
      }).success,
    ).toBe(false);
  });

  it('rejects non-64-hex freeze_receipt_sha256 digests', () => {
    expect(
      PackManifestSchema.safeParse({
        ...validManifest,
        freeze_receipt_sha256: 'not-a-sha256',
      }).success,
    ).toBe(false);
  });
});

describe('generateReadme determinism', () => {
  it('produces identical LF output across LF and CRLF final-report inputs', () => {
    const manifest = PackManifestSchema.parse({
      name: 'crlf-pack',
      topic: 'Determinism check',
      frozen_at: '2026-05-15T00:00:00.000Z',
      research_os_version: '0.16.1',
      sections: [
        { id: '01-core', accepted_claims: 4, gate: 'pass', synthesis_eligible: true },
      ],
      totals: {
        sections: 1,
        accepted_claims: 4,
        dispositioned: 0,
        unresolved_contradictions: 1,
      },
      freeze_receipt_sha256: 'b'.repeat(64),
      operator_notes: 'Operator note line',
    });

    const lf = '# Report\n\n## Summary\n\nLine one.\nLine two.\n\n## Body\n\nDetails.\n';
    const crlf = lf.replace(/\n/g, '\r\n');
    const outLf = generateReadme(manifest, lf);
    const outCrlf = generateReadme(manifest, crlf);
    expect(outCrlf).toBe(outLf);
    expect(outLf).toContain('## Operator notes\n\nOperator note line\n');
    expect(outLf).toContain('1 unresolved contradictions');
  });
});

describe('verifyPack golden-fixture negative checks', () => {
  async function publishFixture(name = 'pkg'): Promise<string> {
    const src = join(tmp, `src-${name}`);
    const pkg = join(tmp, name);
    mkdirSync(src, { recursive: true });
    createTinyPack(src);
    const res = await publish({ fromDir: src, toDir: pkg });
    expect(res.verifyPassed).toBe(true);
    return pkg;
  }

  it('fails on non-frozen receipt verdict', async () => {
    const pkg = await publishFixture();
    const receiptPath = join(pkg, 'pack/audits/freeze-receipt.json');
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    receipt.verdict = 'refused';
    const updatedReceipt = JSON.stringify(receipt, null, 2);
    writeFileSync(receiptPath, updatedReceipt, 'utf8');
    const manifestPath = join(pkg, 'pack.manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.freeze_receipt_sha256 = sha256(updatedReceipt);
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    const res = verifyPack(pkg);
    expect(res.pass).toBe(false);
    expect(res.reason).toContain('verdict must be "frozen"');
  });

  it('fails on failing integrity_checks entry', async () => {
    const pkg = await publishFixture();
    const receiptPath = join(pkg, 'pack/audits/freeze-receipt.json');
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    receipt.integrity_checks = [{ name: 'citation_check', passed: false, detail: 'bad' }];
    const updatedReceipt = JSON.stringify(receipt, null, 2);
    writeFileSync(receiptPath, updatedReceipt, 'utf8');
    const manifestPath = join(pkg, 'pack.manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.freeze_receipt_sha256 = sha256(updatedReceipt);
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    const res = verifyPack(pkg);
    expect(res.pass).toBe(false);
    expect(res.reason).toContain('Failing integrity check');
  });

  it('fails on duplicate fingerprint entry', async () => {
    const pkg = await publishFixture();
    const receiptPath = join(pkg, 'pack/audits/freeze-receipt.json');
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    receipt.canonical_artifact_hashes.push(receipt.canonical_artifact_hashes[0]);
    const updatedReceipt = JSON.stringify(receipt, null, 2);
    writeFileSync(receiptPath, updatedReceipt, 'utf8');
    const manifestPath = join(pkg, 'pack.manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.freeze_receipt_sha256 = sha256(updatedReceipt);
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    const res = verifyPack(pkg);
    expect(res.pass).toBe(false);
    expect(res.reason).toContain('Duplicate fingerprint');
  });

  it('fails on README mismatch and orphan artifact', async () => {
    const pkg = await publishFixture();
    writeFileSync(join(pkg, 'README.md'), '# Modified\n', 'utf8');
    const readmeRes = verifyPack(pkg);
    expect(readmeRes.pass).toBe(false);
    expect(readmeRes.mismatchedFile).toBe('README.md');

    const pkg2 = await publishFixture('pkg2');
    writeFileSync(join(pkg2, 'pack/ORPHAN.txt'), 'stray', 'utf8');
    const orphanRes = verifyPack(pkg2);
    expect(orphanRes.pass).toBe(false);
    expect(orphanRes.reason).toContain('Orphan artifact');
  });
});
