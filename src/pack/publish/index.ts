import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join, basename, dirname, resolve } from 'node:path';
import { emitProgress } from '../../util/progress.js';
import { deriveManifest } from './manifest.js';
import { generateReadme } from './readme.js';
import { generateHowToReadScaffold } from './how-to-read.js';
import { copyDir } from './copy.js';
import { verifyPack } from './verify.js';
import { ResearchOSError } from '../../errors.js';
import type { PublishInput, PublishResult } from './types.js';

// Source pack files that must exist before publish begins.
const REQUIRED_SOURCE_FILES = [
  'research.yaml',
  'audits/freeze-receipt.json',
  'audits/pack-audit.json',
  'synthesis/final-report.md',
  'synthesis/decision-brief.md',
];

export async function publish(input: PublishInput): Promise<PublishResult> {
  const fromDir = resolve(input.fromDir);
  const toDir = resolve(input.toDir);
  const packageName = basename(toDir);
  const warnings: string[] = [];

  // 1. Validate source pack has required files
  // C1-004: structured error with closest existing code (PACK_NOT_FOUND) —
  // the source pack is incomplete (a required file is absent). See
  // closeout escalation note: PACK_NOT_FOUND broadened from "research.yaml
  // missing" to "any required pack artifact missing" for v1.0 release.
  for (const rel of REQUIRED_SOURCE_FILES) {
    if (!existsSync(join(fromDir, rel))) {
      throw new ResearchOSError(
        `Source pack missing required file: ${rel} (pack: ${fromDir})`,
        'PACK_NOT_FOUND',
        `Run \`research-os freeze\` before publish to produce the required artifact. See handbook/pack-publish.md.`,
      );
    }
  }

  // 2. Refuse if freeze-refusal artifacts exist (pack did not freeze cleanly)
  // C1-005: structured error. SYNTHESIS_NOT_READY conveys "pack is in a
  // non-publishable state" (closest existing code). See escalation note.
  if (
    existsSync(join(fromDir, 'audits/freeze-refusal.json')) ||
    existsSync(join(fromDir, 'audits/freeze-refusal.md'))
  ) {
    throw new ResearchOSError(
      `Source pack has freeze-refusal artifacts — pack did not freeze cleanly (pack: ${fromDir})`,
      'SYNTHESIS_NOT_READY',
      `Resolve the blocking reasons in audits/freeze-refusal.{json,md}, then re-run \`research-os freeze\`. See handbook/pack-publish.md.`,
    );
  }

  // 3. Check target: refuse if non-empty without --force.
  //    Do NOT delete toDir here — manifest validation, dry-run, and staged
  //    verifyPack() must all succeed before any existing target is replaced.
  if (existsSync(toDir)) {
    const entries = readdirSync(toDir);
    if (entries.length > 0 && !input.force) {
      // C1-006: first-encounter --force hint must communicate the
      // recursive-replace consequence. Canonical sentence (Stage C
      // Phase 3 Theme 1): see also cli.ts --force option description
      // and handbook/pack-publish.md.
      throw new ResearchOSError(
        `Target directory already exists and is non-empty: ${toDir}`,
        'PACK_EXISTS',
        `Pass --force to overwrite. --force clears and replaces the target package directory. Do not keep hand-authored files inside generated package output. See handbook/pack-publish.md.`,
      );
    }
  }

  // 4. Derive manifest early — fail fast on bad pack state before writing anything.
  //    Manifest derivation surfaces F-36 legacy-mismatch warnings via the
  //    shared warnings array; refusals throw.
  const manifest = deriveManifest(fromDir, packageName, input.operatorNotes ?? '', warnings);

  // 5. Dry-run: print plan without writing or modifying target
  if (input.dryRun) {
    const finalReportPath = join(fromDir, 'synthesis/final-report.md');
    const finalReport = existsSync(finalReportPath)
      ? readFileSync(finalReportPath, 'utf8')
      : '';
    const readme = generateReadme(manifest, finalReport);
    return {
      packageName,
      filesWritten: [],
      warnings: ['dry-run: no files written'],
      verifyPassed: false,
      dryRun: true,
      dryRunManifest: manifest,
      dryRunReadme: readme,
    };
  }

  // 6. Stage output in a sibling directory on the same filesystem so an
  //    existing target is never wiped or left half-written on failure.
  const parentDir = dirname(toDir);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = mkdtempSync(join(parentDir, `.${packageName}.stage-`));
  let backupDir: string | null = null;

  const filesWritten: string[] = [];

  try {
    // 7. Copy entire frozen pack to <stage>/pack/
    // C2-010: phase marker. Large packs (200+ artifacts) copy for several
    // seconds with no output; this tells the operator copy is in progress.
    emitProgress('Copying pack files...');
    const packTarget = join(stageDir, 'pack');
    const packFileCount = copyDir(fromDir, packTarget);
    filesWritten.push(`pack/ (${packFileCount} files)`);

    // 8. Copy synthesis/ to <stage>/synthesis/ (Lane 1 accessibility)
    const synthSrc = join(fromDir, 'synthesis');
    if (existsSync(synthSrc)) {
      const synthTarget = join(stageDir, 'synthesis');
      const synthFileCount = copyDir(synthSrc, synthTarget);
      filesWritten.push(`synthesis/ (${synthFileCount} files)`);
    } else {
      warnings.push(
        'No synthesis/ directory in source pack — Lane 1 synthesis files not written',
      );
    }

    // 9. Write pack.manifest.json
    writeFileSync(
      join(stageDir, 'pack.manifest.json'),
      JSON.stringify(manifest, null, 2) + '\n',
      'utf8',
    );
    filesWritten.push('pack.manifest.json');

    // 10. Generate README.md from final-report.md + manifest
    const finalReportPath = join(fromDir, 'synthesis/final-report.md');
    const finalReport = existsSync(finalReportPath) ? readFileSync(finalReportPath, 'utf8') : '';
    const readme = generateReadme(manifest, finalReport);
    writeFileSync(join(stageDir, 'README.md'), readme, 'utf8');
    filesWritten.push('README.md');

    // 11. Provision docs/how-to-read-this.md scaffold
    const docsDir = join(stageDir, 'docs');
    mkdirSync(docsDir, { recursive: true });
    const howToReadPath = join(docsDir, 'how-to-read-this.md');
    const scaffold = generateHowToReadScaffold(manifest);
    writeFileSync(howToReadPath, scaffold, 'utf8');
    filesWritten.push('docs/how-to-read-this.md');

    // 12. Run inline admission-contract verification on the staged directory
    // BEFORE touching any existing target directory.
    // C2-010: phase marker. verify-pack re-hashes every fingerprinted artifact
    // (can take several seconds on large packs); emit one stderr line before
    // it starts so the operator does not interpret the gap as a hang.
    emitProgress('Verifying pack artifacts...');
    const verifyResult = verifyPack(stageDir);
    for (const w of verifyResult.softWarnings ?? []) warnings.push(w);

    if (!verifyResult.pass) {
      // C1-007: structured error. verifyResult.reason already includes the
      // mismatched file path (verify.ts emits "Fingerprinted artifact missing:
      // pack/<rel>" / "Hash mismatch for pack/<rel>" / orphan-artifact list),
      // so C2-011 progress integration can pluck the path for stderr framing.
      // PACK_PARSE_ERROR is the closest existing code for "pack failed
      // structural verification".
      throw new ResearchOSError(
        `Pack verification FAILED during staging — the target directory was not modified. ${verifyResult.reason} (target: ${toDir})`,
        'PACK_PARSE_ERROR',
        `The staging directory was cleaned up without modifying ${toDir}. Inspect the source pack for the artifact named in the failure detail above and re-run \`research-os freeze\` upstream if needed. See handbook/pack-publish.md and handbook/recovery.md.`,
      );
    }

    // 13. Swap verified staging directory into toDir atomically (backup-and-restore
    //     when replacing an existing directory so a rename failure restores prior output).
    if (existsSync(toDir)) {
      backupDir = join(
        parentDir,
        `.${packageName}.backup-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      );
      await rename(toDir, backupDir);
      try {
        await rename(stageDir, toDir);
      } catch (swapErr) {
        await rename(backupDir, toDir).catch(() => {});
        backupDir = null;
        throw swapErr;
      }
      await rm(backupDir, { recursive: true, force: true });
      backupDir = null;
    } else {
      await rename(stageDir, toDir);
    }
  } finally {
    if (existsSync(stageDir)) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
    if (backupDir && existsSync(backupDir)) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    packageName,
    filesWritten,
    warnings,
    verifyPassed: true,
    dryRun: false,
  };
}

export { verifyPack } from './verify.js';
export { deriveManifest } from './manifest.js';
export { generateReadme } from './readme.js';
export { generateHowToReadScaffold } from './how-to-read.js';
export type { PublishInput, PublishResult } from './types.js';
export type { PackManifest } from './schema.js';
