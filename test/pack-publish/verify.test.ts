import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync, copyFileSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { verifyPack } from '../../src/pack/publish/verify.js';
import { createTinyPack } from './helpers.js';
import { generateReadme } from '../../src/pack/publish/readme.js';
import { deriveManifest } from '../../src/pack/publish/manifest.js';
import { copyDir } from '../../src/pack/publish/copy.js';
import type { PackManifest } from '../../src/pack/publish/schema.js';

/** Build a minimal valid package directory from a tiny frozen pack */
function buildPackage(
  baseDir: string,
  packDir: string,
  manifest: PackManifest,
  finalReport = readFileSync(join(packDir, 'synthesis/final-report.md'), 'utf8'),
): void {
  // pack/ ← copy of frozen pack
  copyDir(packDir, join(baseDir, 'pack'));

  // synthesis/
  const synthDir = join(baseDir, 'synthesis');
  mkdirSync(synthDir, { recursive: true });
  for (const name of ['final-report.md', 'decision-brief.md']) {
    copyFileSync(join(packDir, 'synthesis', name), join(synthDir, name));
  }

  // pack.manifest.json
  writeFileSync(join(baseDir, 'pack.manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  // README.md
  writeFileSync(join(baseDir, 'README.md'), generateReadme(manifest, finalReport), 'utf8');
}

let outerTmp: string;

beforeEach(() => {
  outerTmp = mkdtempSync(join(tmpdir(), 'ros-test-verify-'));
});

afterEach(() => {
  rmSync(outerTmp, { recursive: true, force: true });
});

describe('verifyPack', () => {
  it.each(['synthesis/final-report.md', 'pack/research.yaml', 'pack/audits/pack-audit.json', '.extra'])(
    'rejects changed or added package content in %s', rel => {
      const source = join(outerTmp, 'source');
      const dest = join(outerTmp, 'package');
      mkdirSync(source);
      createTinyPack(source);
      buildPackage(dest, source, deriveManifest(source, 'test-package'));
      expect(verifyPack(dest).pass).toBe(true);
      writeFileSync(join(dest, rel), 'updated');
      expect(verifyPack(dest).pass).toBe(false);
    });

  it.each(['empty', 'path', 'audit', 'config', 'verdict', 'failing_check', 'compact_audit_hash', 'missing_handoff_hash'])(
    'rejects a rehashed receipt with invalid %s',
    kind => {
      const source = join(outerTmp, 'source');
      const dest = join(outerTmp, 'package');
      mkdirSync(source);
      createTinyPack(source);
      const manifest = deriveManifest(source, 'test-package');
      const file = join(source, 'audits/freeze-receipt.json');
      const receipt = JSON.parse(readFileSync(file, 'utf8'));
      if (kind === 'config') receipt.canonical_artifact_hashes = receipt.canonical_artifact_hashes
        .filter((h: { path: string }) => h.path !== 'research.yaml');
      if (kind === 'empty') receipt.canonical_artifact_hashes = [];
      if (kind === 'path') receipt.canonical_artifact_hashes[0].path = '/sample.txt';
      if (kind === 'audit') receipt.pack_audit_hash = '0'.repeat(64);
      if (kind === 'verdict') receipt.verdict = 'refused';
      if (kind === 'failing_check') {
        receipt.integrity_checks = [{ name: 'pack_audit_ready', passed: false, detail: 'failed' }];
      }
      if (kind === 'compact_audit_hash') {
        const compact = JSON.stringify(JSON.parse(readFileSync(join(source, 'audits/pack-audit.json'), 'utf8')));
        receipt.pack_audit_hash = createHash('sha256').update(compact).digest('hex');
      }
      if (kind === 'missing_handoff_hash') {
        delete receipt.handoff_hash;
      }
      const bytes = JSON.stringify(receipt);
      writeFileSync(file, bytes);
      buildPackage(dest, source, { ...manifest,
        freeze_receipt_sha256: createHash('sha256').update(bytes).digest('hex') });
      expect(verifyPack(dest).pass).toBe(false);
    },
  );

  it('rejects a tampered README.md that diverges from deterministic output', () => {
    const packDir = join(outerTmp, 'source-pack');
    const pkgDir = join(outerTmp, 'package');
    mkdirSync(packDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });

    createTinyPack(packDir);
    const manifest: PackManifest = deriveManifest(packDir, 'test-package');
    buildPackage(pkgDir, packDir, manifest);
    writeFileSync(join(pkgDir, 'README.md'), '# Tampered README\n', 'utf8');

    const result = verifyPack(pkgDir);
    expect(result.pass).toBe(false);
    expect(result.reason).toMatch(/README\.md/);
  });

  it('returns PASS for a valid published package', () => {
    const packDir = join(outerTmp, 'source-pack');
    const pkgDir = join(outerTmp, 'package');
    mkdirSync(packDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });

    createTinyPack(packDir);

    const manifest: PackManifest = deriveManifest(packDir, 'test-package');
    buildPackage(pkgDir, packDir, manifest);

    const result = verifyPack(pkgDir);
    expect(result.pass).toBe(true);
    expect(result.artifactsVerified).toBeGreaterThan(0);
  });

  it('fails when pack/audits/freeze-receipt.json is missing', () => {
    const packDir = join(outerTmp, 'source-pack');
    const pkgDir = join(outerTmp, 'package');
    mkdirSync(packDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });

    createTinyPack(packDir);
    const manifest: PackManifest = deriveManifest(packDir, 'test-package');
    buildPackage(pkgDir, packDir, manifest);

    // Remove the receipt from the package
    rmSync(join(pkgDir, 'pack/audits/freeze-receipt.json'));

    const result = verifyPack(pkgDir);
    expect(result.pass).toBe(false);
    expect(result.reason).toMatch(/freeze-receipt/);
  });

  it('fails when synthesis/final-report.md is missing', () => {
    const packDir = join(outerTmp, 'source-pack');
    const pkgDir = join(outerTmp, 'package');
    mkdirSync(packDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });

    createTinyPack(packDir);
    const manifest: PackManifest = deriveManifest(packDir, 'test-package');
    buildPackage(pkgDir, packDir, manifest);
    rmSync(join(pkgDir, 'synthesis/final-report.md'));

    const result = verifyPack(pkgDir);
    expect(result.pass).toBe(false);
    expect(result.reason).toMatch(/final-report/);
  });

  it('fails when pack.manifest.json is missing', () => {
    const packDir = join(outerTmp, 'source-pack');
    const pkgDir = join(outerTmp, 'package');
    mkdirSync(packDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });

    createTinyPack(packDir);
    const manifest: PackManifest = deriveManifest(packDir, 'test-package');
    buildPackage(pkgDir, packDir, manifest);
    rmSync(join(pkgDir, 'pack.manifest.json'));

    const result = verifyPack(pkgDir);
    expect(result.pass).toBe(false);
  });

  it('fails when freeze_receipt_sha256 in manifest does not match actual file', () => {
    const packDir = join(outerTmp, 'source-pack');
    const pkgDir = join(outerTmp, 'package');
    mkdirSync(packDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });

    createTinyPack(packDir);
    const manifest: PackManifest = deriveManifest(packDir, 'test-package');
    buildPackage(pkgDir, packDir, manifest);

    // Tamper with the receipt after writing manifest (hash now wrong)
    writeFileSync(
      join(pkgDir, 'pack/audits/freeze-receipt.json'),
      '{"tampered": true}\n',
      'utf8',
    );

    const result = verifyPack(pkgDir);
    expect(result.pass).toBe(false);
    expect(result.reason).toMatch(/hash mismatch/i);
  });

  it('fails when a fingerprinted artifact has been modified', () => {
    const packDir = join(outerTmp, 'source-pack');
    const pkgDir = join(outerTmp, 'package');
    mkdirSync(packDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });

    createTinyPack(packDir);
    const manifest: PackManifest = deriveManifest(packDir, 'test-package');
    buildPackage(pkgDir, packDir, manifest);

    // Tamper with a fingerprinted artifact (claim-reviews.jsonl)
    writeFileSync(
      join(pkgDir, 'pack/sections/01-test/claim-reviews.jsonl'),
      '{"tampered": true}\n',
      'utf8',
    );

    const result = verifyPack(pkgDir);
    expect(result.pass).toBe(false);
    expect(result.reason).toMatch(/Hash mismatch/);
  });
});
