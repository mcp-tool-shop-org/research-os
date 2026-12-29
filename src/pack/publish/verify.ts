import { packPathFor } from '../path.js';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, readdirSync, lstatSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { PackManifestSchema } from './schema.js';
import { generateReadme } from './readme.js';
import { SYNTHESIS_FILES } from '../../freeze/run.js';

// Inline admission-contract verifier matching research-packs/scripts/verify-pack.mjs
// (plus structured `mismatchedFile` reporting and PUBLISH_GENERATED_PATHS
// orphan-artifact checks). Contract invariants are tested in
// test/pack-publish/contract-parity.test.ts and test/pack-publish/verify.test.ts.

const REQUIRED_FILES = [
  'pack/audits/freeze-receipt.json',
  'synthesis/final-report.md',
  'synthesis/decision-brief.md',
  'pack.manifest.json',
  'README.md',
];

export interface VerifyResult {
  pass: boolean;
  reason?: string;
  name?: string;
  artifactsVerified?: number;
  softWarnings?: string[];
  // C2-011: when a fingerprinted artifact fails the re-hash check (or is
  // missing from disk), the relative path of the offending file. The
  // `reason` field already names it in a human-readable string, but C1
  // needs a structured handle to attach to error.details without parsing
  // the prose. Populated on:
  //   - "Fingerprinted artifact missing: pack/<path>"
  //   - "Hash mismatch for pack/<path>"
  //   - "Orphan artifact(s) present in pack: <first>, ..."
  // Path is in POSIX form (forward slashes) to match how freeze-receipt.json
  // stores paths.
  mismatchedFile?: string;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/**
 * D-001 part 2: walk `root` recursively and return every file path it contains,
 * as POSIX-style paths relative to `root` (forward slashes — matches the style
 * of `freeze-receipt.json` `path` fields) including hidden entries.
 */
function walkFiles(root: string): string[] {
  const out: string[] = [];
  function recurse(dir: string): void {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const stat = lstatSync(full);
      const isDir = stat.isDirectory();
      if (!isDir && !stat.isFile()) throw new Error('Unsupported package entry');
      if (isDir) {
        recurse(full);
      } else {
        const rel = relative(root, full).split(sep).join('/');
        out.push(rel);
      }
    }
  }
  recurse(root);
  return out;
}

/**
 * Files at the published-package root that are produced by `pack publish`
 * itself rather than fingerprinted in `freeze-receipt.json`. Synthesis
 * paths are sourced from the canonical `SYNTHESIS_FILES` constant in
 * `src/freeze/run.ts` so this list stays in lockstep with what `freeze`
 * writes (single source of truth — do not hardcode synthesis paths here).
 *
 * Exported so regression tests can assert the single-source-of-truth
 * invariant (SYNTHESIS_FILES ⊂ PUBLISH_GENERATED_PATHS). This module is
 * internal to research-os; no public API stability concern.
 */
export const PUBLISH_GENERATED_PATHS = new Set<string>([
  ...SYNTHESIS_FILES,
  'pack.manifest.json',
  'README.md',
  'docs/how-to-read-this.md',
  // freeze-receipt.json lives under pack/ — included for parity with
  // research-packs/scripts/verify-pack.mjs ignore set.
  'pack/audits/freeze-receipt.json',
]);

export function verifyPack(packageDir: string): VerifyResult {
  try {
    return verifyContents(packageDir);
  } catch (error) {
    return { pass: false, reason: error instanceof Error ? error.message : 'Invalid package' };
  }
}

function verifyContents(packageDir: string): VerifyResult {
  // Step 1: Check admission-contract files
  for (const rel of REQUIRED_FILES) {
    const full = packPathFor(packageDir, rel);
    if (!existsSync(full)) {
      return { pass: false, reason: `MISSING required file: ${rel}` };
    }
  }

  // Step 2: Parse and validate pack.manifest.json
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(readFileSync(join(packageDir, 'pack.manifest.json'), 'utf8'));
  } catch (e) {
    return { pass: false, reason: `pack.manifest.json parse error: ${(e as Error).message}` };
  }
  const parsed = PackManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join(', ');
    return { pass: false, reason: `pack.manifest.json schema violation: ${issues}` };
  }
  const m = parsed.data;

  // Step 3: Verify freeze_receipt_sha256 matches actual file
  const receiptPath = join(packageDir, 'pack/audits/freeze-receipt.json');
  const actualReceiptHash = sha256File(receiptPath);
  if (actualReceiptHash !== m.freeze_receipt_sha256) {
    return {
      pass: false,
      reason:
        `freeze-receipt.json hash mismatch.\n  manifest: ${m.freeze_receipt_sha256}\n  actual:   ${actualReceiptHash}`,
      name: m.name,
    };
  }

  // Step 4: Parse freeze receipt and re-verify all fingerprinted artifacts
  let receipt: {
    verdict?: unknown;
    integrity_checks?: unknown;
    pack_audit_hash?: unknown;
    handoff_hash?: unknown;
    canonical_artifact_hashes?: Array<{ path: string; sha256: string }>;
    synthesis_hashes?: Array<{ path: string; sha256: string }>;
  };
  try {
    const parsedReceipt: unknown = JSON.parse(readFileSync(receiptPath, 'utf8'));
    if (parsedReceipt === null || typeof parsedReceipt !== 'object' || Array.isArray(parsedReceipt)) {
      return { pass: false, reason: 'freeze-receipt.json must be a JSON object', name: m.name };
    }
    receipt = parsedReceipt as typeof receipt;
  } catch (e) {
    return {
      pass: false,
      reason: `freeze-receipt.json parse error: ${(e as Error).message}`,
      name: m.name,
    };
  }

  if (receipt.verdict !== 'frozen') {
    return {
      pass: false,
      reason: `freeze-receipt.json verdict must be "frozen" (got ${JSON.stringify(receipt.verdict)})`,
      name: m.name,
    };
  }
  if (receipt.integrity_checks !== undefined) {
    if (!Array.isArray(receipt.integrity_checks)) {
      return { pass: false, reason: 'freeze-receipt.json integrity_checks must be an array', name: m.name };
    }
    for (const check of receipt.integrity_checks) {
      if (
        check === null ||
        typeof check !== 'object' ||
        Array.isArray(check) ||
        (check as { passed?: unknown }).passed !== true
      ) {
        const checkName =
          check && typeof check === 'object' && 'name' in check
            ? String((check as { name?: unknown }).name)
            : 'unknown';
        return {
          pass: false,
          reason: `Failing integrity check in freeze-receipt.json: ${checkName}`,
          name: m.name,
        };
      }
    }
  }

  if (!Array.isArray(receipt.canonical_artifact_hashes) || !receipt.canonical_artifact_hashes.length ||
      !Array.isArray(receipt.synthesis_hashes) || !receipt.synthesis_hashes.length) {
    return { pass: false, reason: 'Missing fingerprints', name: m.name };
  }
  const allFingerprints = [
    ...(receipt.canonical_artifact_hashes ?? []),
    ...(receipt.synthesis_hashes ?? []),
  ];

  let verified = 0;
  const covered = new Set<string>(['audits/freeze-receipt.json']);
  const softWarnings: string[] = [];
  for (const entry of allFingerprints) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { pass: false, reason: 'Invalid fingerprint entry in freeze-receipt.json', name: m.name };
    }
    if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      return {
        pass: false,
        reason: `Invalid sha256 digest for pack/${String(entry.path)}`,
        name: m.name,
      };
    }
    const artifactPath = packPathFor(packageDir, 'pack/' + entry.path);
    if (!existsSync(artifactPath)) {
      // C2-011: surface the offending path as a structured field so the
      // caller can attach it to error details without parsing `reason`.
      return {
        pass: false,
        reason: `Fingerprinted artifact missing: pack/${entry.path}`,
        name: m.name,
        mismatchedFile: `pack/${entry.path}`,
      };
    }
    const actualHash = sha256File(artifactPath);
    if (actualHash !== entry.sha256) {
      return {
        pass: false,
        reason: `Hash mismatch for pack/${entry.path}.\n  receipt: ${entry.sha256}\n  actual:  ${actualHash}`,
        name: m.name,
        mismatchedFile: `pack/${entry.path}`,
      };
    }
    if (covered.has(entry.path)) {
      return { pass: false, reason: `Duplicate fingerprint: ${entry.path}`, name: m.name };
    }
    covered.add(entry.path);
    verified++;
  }

  if (!receipt.canonical_artifact_hashes.some(h => h.path === 'research.yaml')) {
    return { pass: false, reason: 'Missing configuration fingerprint', name: m.name };
  }
  for (const rel of SYNTHESIS_FILES) {
    const fingerprint = receipt.synthesis_hashes.find(h => h.path === rel);
    const path = packPathFor(packageDir, rel);
    if (!fingerprint && !existsSync(path)) continue;
    if (!fingerprint || !existsSync(path) || sha256File(path) !== fingerprint.sha256) {
      return { pass: false, reason: 'Hash mismatch for ' + rel, name: m.name, mismatchedFile: rel };
    }
  }
  for (const [field, packRel, rel] of [
    ['pack_audit_hash', 'audits/pack-audit.json', 'pack/audits/pack-audit.json'],
    ['handoff_hash', 'handoffs/cowork-handoff.json', 'pack/handoffs/cowork-handoff.json'],
  ] as const) {
    const expected = receipt[field];
    const file = packPathFor(packageDir, rel);
    if (
      typeof expected !== 'string' ||
      !/^[a-f0-9]{64}$/.test(expected) ||
      !covered.has(packRel) ||
      !existsSync(file) ||
      sha256File(file) !== expected
    ) {
      return { pass: false, reason: 'Audit hash mismatch for ' + rel, name: m.name, mismatchedFile: rel };
    }
  }

  const actualReadme = readFileSync(join(packageDir, 'README.md'), 'utf8').replaceAll('\r\n', '\n');
  const expectedReadme = generateReadme(
    m,
    readFileSync(join(packageDir, 'synthesis/final-report.md'), 'utf8'),
  );
  if (actualReadme !== expectedReadme) {
    return {
      pass: false,
      reason: 'README.md does not match deterministic output of generateReadme',
      name: m.name,
      mismatchedFile: 'README.md',
    };
  }

  // Step 5: D-001 part 2 — orphan-artifact detection. A "stale-artifact
  // leak" can survive a `pack publish --force` if the target directory had
  // files from a previous publish that the new pack doesn't write — the
  // receipt hash check + per-fingerprint hash check both PASS (they only
  // verify files-listed-exist-and-match, not the inverse) so a dirty package
  // ships silently. Compare on-disk file set against fingerprinted set
  // (plus the publish-generated allowlist) and FAIL on any extras.
  const fingerprintedPackRelative = new Set<string>(
    allFingerprints.map((e) => `pack/${e.path.replace(/\\/g, '/')}`),
  );
  const allOnDisk = walkFiles(packageDir);
  const orphans: string[] = [];
  for (const rel of allOnDisk) {
    if (PUBLISH_GENERATED_PATHS.has(rel)) continue;
    if (fingerprintedPackRelative.has(rel)) continue;
    orphans.push(rel);
  }
  if (orphans.length > 0) {
    const preview = orphans.slice(0, 5).join(', ');
    const more = orphans.length > 5 ? ` (+${orphans.length - 5} more)` : '';
    return {
      pass: false,
      reason: `Orphan artifact(s) present in pack: ${preview}${more}`,
      name: m.name,
    };
  }

  return { pass: true, name: m.name, artifactsVerified: verified, softWarnings };
}
