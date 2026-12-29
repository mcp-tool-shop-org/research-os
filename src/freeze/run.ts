import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';

import { PackNotFoundError } from '../errors.js';
import { ResearchYamlSchema, type ResearchYaml } from '../intake/schema.js';
import {
  PackAuditPayloadSchema,
  type PackAuditPayload,
} from '../audit/schema.js';
import {
  CoworkHandoffPayloadSchema,
  type CoworkHandoffPayload,
} from '../cowork/schema.js';
import { CrossSectionMapSchema } from '../synth/schema.js';
import { ClaimSchema } from '../claims/schema.js';
import { ClaimReviewSchema, type ClaimReview } from '../review/schema.js';
import {
  findIncompatibleDecisions,
  getEffectiveDecisionMap,
} from '../closure-ledger/effective-accepted.js';
import { COPY_EXCLUDED_DIRS } from '../pack/publish/copy.js';

import { hashArtifact, pass, type CheckContext } from './checks.js';
import {
  extractClaimCitations,
  extractWaiverDisclosures,
  isWellFormedClaimId,
} from './citations.js';
import { renderFreezeReceiptMarkdown, renderFreezeRefusalMarkdown } from './markdown.js';
import {
  FreezeReceiptPayloadSchema,
  FreezeRefusalPayloadSchema,
  type ArtifactHash,
  type FreezeReasonCode,
  type FreezeReceiptPayload,
  type FreezeRefusalPayload,
  type FreezeRefusalReason,
  type IntegrityCheck,
} from './schema.js';
import type {
  FreezeOptions,
  FreezeSummary,
} from './types.js';

const REQUIRED_PACK_ARTIFACTS = ['research.yaml', 'audits/pack-audit.json', 'handoffs/cowork-handoff.json'];
/**
 * Canonical list of synthesis files written by freeze and copied to the
 * top-level published package directory. Imported by `src/pack/publish/
 * verify.ts` to keep its orphan-detection allowlist in lockstep with what
 * freeze emits. DO NOT duplicate this list elsewhere.
 */
export const SYNTHESIS_FILES = [
  'synthesis/cross-section-map.json',
  'synthesis/cross-section-map.md',
  'synthesis/decision-brief.md',
  'synthesis/working-report.md',
  'synthesis/final-report.md',
];

const SYNTHESIS_FILE_SET = new Set<string>(SYNTHESIS_FILES);
const FREEZE_OUTPUT_EXCLUDED = new Set<string>([
  'audits/freeze-receipt.json',
  'audits/freeze-receipt.md',
  'audits/freeze-refusal.json',
  'audits/freeze-refusal.md',
]);

async function collectCanonicalArtifactPaths(packPath: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && COPY_EXCLUDED_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith('.')) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        if (SYNTHESIS_FILE_SET.has(rel)) continue;
        if (FREEZE_OUTPUT_EXCLUDED.has(rel)) continue;
        out.push(rel);
      }
    }
  }
  await walk(packPath, '');
  out.sort();
  return out;
}

function packId(research: ResearchYaml): string {
  const fingerprint = `${research.topic}|${research.created_at}`;
  let hash = 0;
  for (let i = 0; i < fingerprint.length; i += 1) {
    hash = Math.imul(31, hash) + fingerprint.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash).toString(16).padStart(12, '0').slice(-12);
}

function fileSha256Of(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

interface RefusalContext {
  reasons: string[];
  blockingReasons: string[];
  missingArtifacts: string[];
  invalidArtifacts: Array<{ path: string; error: string }>;
  // B-C-003: structured records that pair the human prose with a stable
  // reason_code. Downstream consumers (buildRefusalNextActions, future
  // MCP/CLI rendering) switch on reason_code instead of substring-matching
  // prose.
  reasonRecords: FreezeRefusalReason[];
}

// B-C-003: noteRefusal now requires a reason_code. Each call site passes the
// stable code that classifies WHICH gate failed; prose still flows through
// reasons[]/blocking_reasons[] verbatim for legacy consumers.
function noteRefusal(
  ctx: RefusalContext,
  reason_code: FreezeReasonCode,
  reason: string,
  blocking = true,
): void {
  ctx.reasons.push(reason);
  if (blocking) ctx.blockingReasons.push(reason);
  ctx.reasonRecords.push({ reason_code, reason, blocking });
}

async function tryReadJson<T>(
  packPath: string,
  rel: string,
  parse: (raw: unknown) => T,
  invalid: Array<{ path: string; error: string }>,
): Promise<T | null> {
  const abs = join(packPath, rel);
  if (!existsSync(abs)) return null;
  try {
    return parse(JSON.parse(await readFile(abs, 'utf8')));
  } catch (err) {
    invalid.push({ path: rel, error: err instanceof Error ? err.message : 'parse error' });
    return null;
  }
}

export async function freeze(options: FreezeOptions): Promise<FreezeSummary> {
  const packPath = options.packPath ? resolve(options.packPath) : process.cwd();
  const yamlPath = join(packPath, 'research.yaml');
  if (!existsSync(yamlPath)) throw new PackNotFoundError(packPath);

  const refusal: RefusalContext = {
    reasons: [],
    blockingReasons: [],
    missingArtifacts: [],
    invalidArtifacts: [],
    reasonRecords: [],
  };
  let research: ResearchYaml;
  try {
    research = ResearchYamlSchema.parse(yamlParse(await readFile(yamlPath, 'utf8')));
  } catch (err) {
    refusal.invalidArtifacts.push({ path: 'research.yaml', error: err instanceof Error ? err.message : 'parse error' });
    return writeRefusal({
      packPath,
      pid: 'unknown',
      topic: 'unknown',
      refusal,
    });
  }

  const pid = packId(research);

  // Required artifacts presence
  for (const rel of REQUIRED_PACK_ARTIFACTS) {
    if (!existsSync(join(packPath, rel))) {
      refusal.missingArtifacts.push(rel);
      noteRefusal(
        refusal,
        'FREEZE_MISSING_REQUIRED_ARTIFACT',
        `Required artifact missing: ${rel}.`,
      );
    }
  }
  for (const rel of SYNTHESIS_FILES) {
    if (!existsSync(join(packPath, rel))) {
      refusal.missingArtifacts.push(rel);
      noteRefusal(
        refusal,
        'FREEZE_MISSING_SYNTHESIS_ARTIFACT',
        `Synthesis artifact missing: ${rel}. Run \`research-os synth workspace\` after the pack reaches synthesis_ready.`,
      );
    }
  }

  const packAudit = await tryReadJson<PackAuditPayload>(
    packPath,
    'audits/pack-audit.json',
    (r) => PackAuditPayloadSchema.parse(r),
    refusal.invalidArtifacts,
  );
  const handoff = await tryReadJson<CoworkHandoffPayload>(
    packPath,
    'handoffs/cowork-handoff.json',
    (r) => CoworkHandoffPayloadSchema.parse(r),
    refusal.invalidArtifacts,
  );
  const crossSectionMap = await tryReadJson(
    packPath,
    'synthesis/cross-section-map.json',
    (r) => CrossSectionMapSchema.parse(r),
    refusal.invalidArtifacts,
  );

  if (refusal.invalidArtifacts.length > 0) {
    for (const ia of refusal.invalidArtifacts) {
      noteRefusal(
        refusal,
        'FREEZE_MALFORMED_ARTIFACT',
        `Canonical artifact failed to parse: ${ia.path}: ${ia.error}`,
      );
    }
  }

  if (packAudit && packAudit.verdict !== 'ready_for_synthesis') {
    noteRefusal(
      refusal,
      'FREEZE_PACK_AUDIT_NOT_READY',
      `Pack audit verdict is "${packAudit.verdict}", not "ready_for_synthesis".`,
    );
  }
  if (handoff && handoff.mode !== 'synthesis_ready') {
    noteRefusal(
      refusal,
      'FREEZE_HANDOFF_NOT_READY',
      `Cowork handoff mode is "${handoff.mode}", not "synthesis_ready".`,
    );
  }

  // Citation analysis
  const finalReportAbs = join(packPath, 'synthesis/final-report.md');
  const decisionBriefAbs = join(packPath, 'synthesis/decision-brief.md');
  const workingReportAbs = join(packPath, 'synthesis/working-report.md');
  let finalReportText = '';
  let decisionBriefText = '';
  let workingReportText = '';
  if (existsSync(finalReportAbs)) finalReportText = await readFile(finalReportAbs, 'utf8');
  if (existsSync(decisionBriefAbs)) decisionBriefText = await readFile(decisionBriefAbs, 'utf8');
  if (existsSync(workingReportAbs)) workingReportText = await readFile(workingReportAbs, 'utf8');

  // Defense in depth: read live claims + claim-reviews directly rather than
  // trusting the cross-section-map snapshot. If reviews changed after synth
  // workspace ran, we want to catch it at freeze.
  const livePackClaimIds = new Set<string>();
  const liveLatestDecisionByClaim = new Map<string, string>();
  // A-FREEZE-001: record how many invalidArtifacts existed before the live
  // read loop so we can convert ONLY the newly-added ones into refusals after
  // the loop (the earlier 182-190 loop already converted the canonical-artifact
  // ones; converting again would double-count).
  const invalidArtifactsBeforeLiveRead = refusal.invalidArtifacts.length;
  for (const section of research.sections) {
    const claimsFile = join(packPath, 'sections', section.id, 'claims.jsonl');
    if (existsSync(claimsFile)) {
      const text = await readFile(claimsFile, 'utf8');
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const c = ClaimSchema.parse(JSON.parse(line));
          livePackClaimIds.add(c.claim_id);
        } catch (err) {
          refusal.invalidArtifacts.push({
            path: `sections/${section.id}/claims.jsonl`,
            error: err instanceof Error ? err.message : 'parse error',
          });
        }
      }
    }
    const reviewsFile = join(packPath, 'sections', section.id, 'claim-reviews.jsonl');
    if (existsSync(reviewsFile)) {
      const text = await readFile(reviewsFile, 'utf8');
      const reviews: ClaimReview[] = [];
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          reviews.push(ClaimReviewSchema.parse(JSON.parse(line)));
        } catch (err) {
          refusal.invalidArtifacts.push({
            path: `sections/${section.id}/claim-reviews.jsonl`,
            error: err instanceof Error ? err.message : 'parse error',
          });
        }
      }
      // A-FREEZE-002: same-timestamp conflicting decisions are unresolvable
      // under latest-decision-wins. Detect them with the canonical helper and
      // refuse — otherwise freeze emits a receipt that `pack publish` (which
      // runs the identical check, see src/pack/publish/manifest.ts) rejects.
      const conflicts = findIncompatibleDecisions(reviews);
      if (conflicts.length > 0) {
        const first = conflicts[0]!;
        const others =
          conflicts.length > 1
            ? ` (${conflicts.length - 1} other claim_id(s) similarly affected)`
            : '';
        noteRefusal(
          refusal,
          'FREEZE_INCOMPATIBLE_REVIEW_DECISIONS',
          `Section ${section.id}: claim-reviews.jsonl has incompatible review decisions for claim_id=${first.claim_id} at the same timestamp ${first.created_at} (decisions: ${first.decisions.join(', ')})${others}.`,
        );
      }
      // A-FREEZE-002: resolve via the canonical last-wins-on-tie join rather
      // than an inline duplicate so freeze and pack publish agree.
      const decisionMap = getEffectiveDecisionMap(reviews);
      for (const [cid, r] of decisionMap) {
        liveLatestDecisionByClaim.set(cid, r.decision);
      }
    }
  }

  // A-FREEZE-001: the canonical-artifact loop at ~182 ran BEFORE the live
  // reads, so corrupt-but-uncited live claims.jsonl / claim-reviews.jsonl lines
  // pushed above never became refusals — the pack froze silently. Convert any
  // newly-added invalidArtifacts into FREEZE_MALFORMED_ARTIFACT refusals here.
  for (let i = invalidArtifactsBeforeLiveRead; i < refusal.invalidArtifacts.length; i += 1) {
    const ia = refusal.invalidArtifacts[i]!;
    noteRefusal(
      refusal,
      'FREEZE_MALFORMED_ARTIFACT',
      `Canonical artifact failed to parse: ${ia.path}: ${ia.error}`,
    );
  }

  const acceptedClaimIds: string[] = [];
  for (const [cid, decision] of liveLatestDecisionByClaim) {
    if (decision === 'accepted_for_synthesis') acceptedClaimIds.push(cid);
  }
  acceptedClaimIds.sort();

  const allClaimIds = livePackClaimIds;
  const repairOrRejected = new Set<string>();
  for (const [cid, decision] of liveLatestDecisionByClaim) {
    if (decision === 'rejected' || decision.startsWith('needs_')) {
      repairOrRejected.add(cid);
    }
  }

  const citationsInFinal = extractClaimCitations(finalReportText);
  const citationsInBrief = extractClaimCitations(decisionBriefText);
  const citationsInWorking = extractClaimCitations(workingReportText);
  const allCitedSet = new Set<string>([...citationsInFinal, ...citationsInBrief, ...citationsInWorking]);
  const allCited = Array.from(allCitedSet);

  // A-FREEZE-003: a captured citation whose id is not a well-formed claim_id
  // (e.g. [claim:see-above], [claim:typo]) slips past every other refusal
  // filter (which all gate on isWellFormedClaimId) and would be written
  // verbatim into the receipt's cited_claim_ids. Flag it as its own refusal
  // and exclude it from the receipt's cited list.
  //
  // Exception: `clm_...` (literal ellipsis) is the synth-workspace scaffold's
  // instructional placeholder ("Cite accepted_claim_ids inline as
  // `[claim:clm_...]`") emitted into decision-brief.md / working-report.md. It
  // is template chrome, never a real citation attempt, so it must not block
  // freeze. See src/synth/markdown.ts.
  const SCAFFOLD_CITATION_PLACEHOLDER = 'clm_...';
  const malformedCitations = allCited.filter(
    (c) => !isWellFormedClaimId(c) && c !== SCAFFOLD_CITATION_PLACEHOLDER,
  );
  // cited_claim_ids carries only well-formed ids (placeholder + malformed both
  // excluded — neither resolves to a real claim).
  const wellFormedCited = allCited.filter((c) => isWellFormedClaimId(c));
  if (malformedCitations.length > 0) {
    noteRefusal(
      refusal,
      'FREEZE_MALFORMED_CITATION',
      `Synthesis contains malformed [claim:...] citation(s) whose id is not a well-formed claim_id: ${malformedCitations.join(', ')}.`,
    );
  }

  const unknownCitations = allCited.filter((c) => isWellFormedClaimId(c) && !allClaimIds.has(c));
  const repairCitations = allCited.filter((c) => repairOrRejected.has(c));
  const uncitedAccepted = acceptedClaimIds.filter((c) => !allCitedSet.has(c));

  if (existsSync(finalReportAbs) && finalReportText.trim().length > 0) {
    if (citationsInFinal.length === 0 && acceptedClaimIds.length > 0) {
      noteRefusal(
        refusal,
        'FREEZE_FINAL_REPORT_NO_CITATIONS',
        'final-report.md contains no [claim:...] citations even though accepted claims exist.',
      );
    }
  }
  if (unknownCitations.length > 0) {
    noteRefusal(
      refusal,
      'FREEZE_UNKNOWN_CLAIM_CITED',
      `Synthesis cites unknown claim_id(s) not present in the pack: ${unknownCitations.join(', ')}.`,
    );
  }
  if (repairCitations.length > 0) {
    noteRefusal(
      refusal,
      'FREEZE_REPAIR_CLAIM_CITED',
      `Synthesis cites claim(s) that are in repair or rejected state: ${repairCitations.join(', ')}.`,
    );
  }

  // F-C002: cite-allowed = accepted only. A claim that exists in claims.jsonl
  // but has NO review record (or has a non-terminal decision) is neither
  // "unknown" nor "repair/rejected" — it slips past the prior two refusals.
  // The new check fires strictly more restrictively: well-formed, known-claim,
  // not in repair/rejected, AND not in the accepted set. The "accepted" set
  // matches the canonical effective-accepted contract (see
  // src/closure-ledger/effective-accepted.ts).
  const acceptedClaimIdSet = new Set(acceptedClaimIds);
  const unacceptedCitations = allCited.filter(
    (c) =>
      isWellFormedClaimId(c) &&
      allClaimIds.has(c) &&
      !repairOrRejected.has(c) &&
      !acceptedClaimIdSet.has(c),
  );
  if (unacceptedCitations.length > 0) {
    noteRefusal(
      refusal,
      'FREEZE_UNACCEPTED_CITED',
      `Synthesis cites claim(s) that have no acceptance decision (cite-allowed = accepted only): ${unacceptedCitations.join(', ')}.`,
    );
  }

  // Disclosure check: every unresolved contradiction must appear in decision-brief.md OR final-report.md
  const unresolvedContradictionRefs: FreezeReceiptPayload['unresolved_contradictions'] = [];
  if (crossSectionMap) {
    for (const c of crossSectionMap.cross_section_contradictions) {
      if (c.status !== 'unresolved') continue;
      const disclosedIn: string[] = [];
      if (decisionBriefText.includes(c.contradiction_id)) disclosedIn.push('synthesis/decision-brief.md');
      if (finalReportText.includes(c.contradiction_id)) disclosedIn.push('synthesis/final-report.md');
      if (disclosedIn.length === 0) {
        noteRefusal(
          refusal,
          'FREEZE_UNRESOLVED_CONTRADICTION_UNDISCLOSED',
          `Unresolved contradiction ${c.contradiction_id} not disclosed in decision-brief.md or final-report.md.`,
        );
      }
      unresolvedContradictionRefs.push({
        contradiction_id: c.contradiction_id,
        section_id: c.sections.join(','),
        type: c.type,
        severity: c.severity,
        status: c.status,
        disclosed_in: disclosedIn,
      });
    }
  }

  // Waiver disclosure
  const waiversDisclosed: FreezeReceiptPayload['waivers_disclosed'] = [];
  if (handoff) {
    for (const w of handoff.waivers) {
      const disclosedInBrief = extractWaiverDisclosures(decisionBriefText, [w]);
      const disclosedInFinal = extractWaiverDisclosures(finalReportText, [w]);
      const disclosedIn: string[] = [];
      if (disclosedInBrief.length > 0) disclosedIn.push('synthesis/decision-brief.md');
      if (disclosedInFinal.length > 0) disclosedIn.push('synthesis/final-report.md');
      if (disclosedIn.length === 0) {
        noteRefusal(
          refusal,
          'FREEZE_WAIVER_UNDISCLOSED',
          `Waiver "${w.family}.${w.applied_to}" is not disclosed in decision-brief.md or final-report.md.`,
        );
      }
      waiversDisclosed.push({
        family: w.family,
        applied_to: w.applied_to,
        reason: w.reason,
        compensating_controls: w.compensating_controls,
        disclosed_in: disclosedIn,
      });
    }
  }

  // Section status — every section must have a gate audit on file
  for (const section of research.sections) {
    if (!existsSync(join(packPath, 'audits', `${section.id}-gate.json`))) {
      noteRefusal(
        refusal,
        'FREEZE_MISSING_GATE',
        `Section ${section.id} has no gate result on file.`,
      );
      refusal.missingArtifacts.push(`audits/${section.id}-gate.json`);
    }
  }

  // If we have refusal reasons, write the refusal artifact and return
  if (refusal.reasons.length > 0) {
    return writeRefusal({
      packPath,
      pid,
      topic: research.topic,
      refusal,
    });
  }

  // PASS PATH
  // Compute integrity checks
  const checks: IntegrityCheck[] = [];
  const ctx: CheckContext = {
    packPath,
    invalidArtifacts: [],
    missingArtifacts: [],
  };

  const synthesisHashes: ArtifactHash[] = [];
  for (const rel of SYNTHESIS_FILES) {
    const h = await hashArtifact(ctx, rel);
    if (h) synthesisHashes.push(h);
  }

  const canonicalPaths = await collectCanonicalArtifactPaths(packPath);

  const canonicalHashes: ArtifactHash[] = [];
  for (const rel of canonicalPaths) {
    const h = await hashArtifact(ctx, rel);
    if (h) canonicalHashes.push(h);
  }

  const packAuditEntry = canonicalHashes.find((h) => h.path === 'audits/pack-audit.json');
  const handoffEntry = canonicalHashes.find((h) => h.path === 'handoffs/cowork-handoff.json');
  if (!packAuditEntry) throw new Error('Missing audits/pack-audit.json fingerprint');
  if (!handoffEntry) throw new Error('Missing handoffs/cowork-handoff.json fingerprint');
  const packAuditHash = packAuditEntry.sha256;
  const handoffHash = handoffEntry.sha256;

  // Section summaries
  const sections = research.sections.map((s) => {
    const handoffSection = handoff?.sections.find((hs) => hs.section_id === s.id);
    return {
      section_id: s.id,
      status: 'frozen',
      accepted_claims: handoffSection?.accepted_claim_ids.length ?? 0,
      sources: 0, // populated below if cross-section-map has data
      contradictions: handoffSection?.unresolved_contradiction_ids.length ?? 0,
    };
  });

  const frozenAt = new Date().toISOString();
  // Update research.yaml: frozen_at + bump section statuses to 'frozen'
  const frozenResearch: ResearchYaml = {
    ...research,
    frozen_at: frozenAt,
    sections: research.sections.map((s) => ({ ...s, status: 'frozen' as const })),
  };
  const frozenYaml = yamlStringify(frozenResearch, { lineWidth: 0 });
  const config = canonicalHashes.find((h) => h.path === 'research.yaml');
  if (!config) throw new Error('Missing configuration fingerprint');
  config.sha256 = fileSha256Of(frozenYaml);
  config.bytes = Buffer.byteLength(frozenYaml, 'utf8');

  checks.push(pass('pack_audit_ready', `pack-audit verdict=${packAudit?.verdict}`));
  checks.push(pass('handoff_synthesis_ready', `cowork-handoff mode=${handoff?.mode}`));
  checks.push(pass('synthesis_workspace_present', `${synthesisHashes.length}/${SYNTHESIS_FILES.length} synthesis files hashed`));
  checks.push(
    pass(
      'final_report_cites_accepted_claims_only',
      `${citationsInFinal.length} citation(s); 0 unknown, 0 repair/rejected`,
    ),
  );
  checks.push(
    pass(
      'unresolved_contradictions_disclosed',
      `${unresolvedContradictionRefs.length} contradiction(s) checked`,
    ),
  );
  checks.push(pass('waivers_disclosed', `${waiversDisclosed.length} waiver(s) checked`));
  checks.push(pass('canonical_artifacts_fingerprinted', `${canonicalHashes.length + 1} artifact(s) hashed`));

  const receiptBase = {
    pack_id: pid,
    pack_topic: research.topic,
    frozen_at: frozenAt,
    verdict: 'frozen' as const,
    pack_audit_hash: packAuditHash,
    handoff_hash: handoffHash,
    synthesis_hashes: synthesisHashes,
    canonical_artifact_hashes: canonicalHashes,
    accepted_claim_ids: acceptedClaimIds,
    // A-FREEZE-003: only well-formed claim_ids reach the receipt; malformed
    // citations have already forced a refusal above, so on the PASS path this
    // equals allCited.
    cited_claim_ids: wellFormedCited,
    uncited_accepted_claim_ids: uncitedAccepted,
    unresolved_contradictions: unresolvedContradictionRefs,
    waivers_disclosed: waiversDisclosed,
    sections,
    source_count: canonicalHashes.filter(
      (h) => h.path.startsWith('evidence/source-cards/') && h.path.endsWith('.json'),
    ).length,
    claim_count: acceptedClaimIds.length,
    contradiction_count: unresolvedContradictionRefs.length,
    review_finding_count: 0,
    gate_result_count: research.sections.filter((s) => existsSync(join(packPath, 'audits', `${s.id}-gate.json`))).length,
    integrity_checks: checks,
  };

  const draftReceipt: FreezeReceiptPayload = FreezeReceiptPayloadSchema.parse(receiptBase);
  const receiptMarkdown = renderFreezeReceiptMarkdown(draftReceipt);

  await writeFile(yamlPath, frozenYaml, 'utf8');

  const auditsDir = join(packPath, 'audits');
  await mkdir(auditsDir, { recursive: true });
  // Remove any stale refusal from a previous run
  for (const stale of ['freeze-refusal.json', 'freeze-refusal.md']) {
    const p = join(auditsDir, stale);
    if (existsSync(p)) await unlink(p);
  }
  const jsonPath = join(auditsDir, 'freeze-receipt.json');
  const mdPath = join(auditsDir, 'freeze-receipt.md');
  await writeFile(mdPath, receiptMarkdown, 'utf8');

  const receiptMdHash = await hashArtifact(ctx, 'audits/freeze-receipt.md');
  if (!receiptMdHash) throw new Error('Missing audits/freeze-receipt.md fingerprint');
  const finalCanonicalHashes = [...canonicalHashes, receiptMdHash].sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  const receipt: FreezeReceiptPayload = FreezeReceiptPayloadSchema.parse({
    ...receiptBase,
    canonical_artifact_hashes: finalCanonicalHashes,
  });
  await writeFile(jsonPath, JSON.stringify(receipt, null, 2), 'utf8');

  return {
    packPath,
    verdict: 'frozen',
    jsonPath,
    markdownPath: mdPath,
    receiptPayload: receipt,
    refusalPayload: null,
    reasonsCount: 0,
    citedClaimCount: allCited.length,
    uncitedAcceptedClaimCount: uncitedAccepted.length,
  };
}

async function writeRefusal(args: {
  packPath: string;
  pid: string;
  topic: string;
  refusal: RefusalContext;
}): Promise<FreezeSummary> {
  const checkedAt = new Date().toISOString();
  const nextActions = buildRefusalNextActions(args.refusal);
  const payload: FreezeRefusalPayload = FreezeRefusalPayloadSchema.parse({
    pack_id: args.pid,
    pack_topic: args.topic,
    checked_at: checkedAt,
    verdict: 'refused',
    reasons: args.refusal.reasons,
    blocking_reasons: args.refusal.blockingReasons,
    reason_records: args.refusal.reasonRecords,
    missing_artifacts: args.refusal.missingArtifacts,
    invalid_artifacts: args.refusal.invalidArtifacts,
    next_actions: nextActions,
    would_freeze: false,
  });

  const auditsDir = join(args.packPath, 'audits');
  await mkdir(auditsDir, { recursive: true });
  // Remove any stale receipt from a previous successful freeze that has now regressed
  for (const stale of ['freeze-receipt.json', 'freeze-receipt.md']) {
    const p = join(auditsDir, stale);
    if (existsSync(p)) await unlink(p);
  }
  const jsonPath = join(auditsDir, 'freeze-refusal.json');
  const mdPath = join(auditsDir, 'freeze-refusal.md');
  await writeFile(jsonPath, JSON.stringify(payload, null, 2), 'utf8');
  await writeFile(mdPath, renderFreezeRefusalMarkdown(payload), 'utf8');

  return {
    packPath: args.packPath,
    verdict: 'refused',
    jsonPath,
    markdownPath: mdPath,
    receiptPayload: null,
    refusalPayload: payload,
    reasonsCount: payload.reasons.length,
    citedClaimCount: 0,
    uncitedAcceptedClaimCount: 0,
  };
}

// B-C-003: stable code → next-action mapping. Switching on reason_code lets
// downstream consumers reason about refusal types without parsing prose. Add
// new codes here when noteRefusal grows a new reason_code value.
const NEXT_ACTION_BY_CODE: Record<FreezeReasonCode, string> = {
  FREEZE_FINAL_REPORT_NO_CITATIONS:
    'Edit synthesis/final-report.md to cite accepted claims via [claim:clm_...] references.',
  FREEZE_UNKNOWN_CLAIM_CITED:
    'Replace any [claim:...] citation in synthesis with a claim_id that exists in the pack.',
  FREEZE_REPAIR_CLAIM_CITED:
    'Remove citations to repair/rejected claims from synthesis or repair them via review.',
  FREEZE_UNACCEPTED_CITED:
    'Remove citations to unaccepted claims from synthesis, or run `research-os review` to accept them first.',
  FREEZE_UNRESOLVED_CONTRADICTION_UNDISCLOSED:
    'Disclose every unresolved contradiction by id in decision-brief.md or final-report.md.',
  FREEZE_WAIVER_UNDISCLOSED:
    'Disclose each active waiver by family.applied_to in decision-brief.md or final-report.md.',
  FREEZE_MISSING_GATE:
    'Run `research-os gate <section>` for any section without a gate audit.',
  FREEZE_MISSING_REQUIRED_ARTIFACT:
    'Run `research-os audit` after addressing repair items; freeze requires verdict=ready_for_synthesis.',
  FREEZE_MISSING_SYNTHESIS_ARTIFACT:
    'Run `research-os synth workspace` to lay out the synthesis area (it refuses unless mode=synthesis_ready).',
  FREEZE_MALFORMED_ARTIFACT:
    'Repair the malformed canonical artifact reported above (zod will not parse a corrupt file).',
  FREEZE_PACK_AUDIT_NOT_READY:
    'Run `research-os audit` after addressing repair items; freeze requires verdict=ready_for_synthesis.',
  FREEZE_HANDOFF_NOT_READY:
    'Run `research-os cowork handoff` after the pack reaches synthesis_ready.',
  FREEZE_INCOMPATIBLE_REVIEW_DECISIONS:
    'Inspect the reported claim-reviews.jsonl rows: multiple rows for the same claim_id at the same created_at disagree on decision. Remove the duplicate row or re-run `research-os review` to overwrite with a fresh decision.',
  FREEZE_MALFORMED_CITATION:
    'Replace any malformed [claim:...] citation in synthesis (e.g. [claim:see-above]) with a well-formed claim_id (clm_...) that exists in the pack.',
};

// B-C-003: derive next-action list from structured reason_records. The
// switch is on the stable reason_code enum, not substring-matching prose.
// Forward-compat: if a refusal record arrives with an unrecognized
// reason_code (post-upgrade payload read by a downgrade), fall back to the
// generic "re-run audit" action rather than dropping it silently.
function buildRefusalNextActions(refusal: RefusalContext): string[] {
  const actions = new Set<string>();
  for (const record of refusal.reasonRecords) {
    if (record.reason_code && record.reason_code in NEXT_ACTION_BY_CODE) {
      actions.add(NEXT_ACTION_BY_CODE[record.reason_code]);
    } else {
      // Forward-compat: unknown code (or absent code from a legacy payload)
      // gets the generic action so the operator still sees a next step.
      actions.add('Re-run `research-os audit` to surface a fresh next-actions list.');
    }
  }
  if (actions.size === 0) {
    actions.add('Re-run `research-os audit` to surface a fresh next-actions list.');
  }
  return Array.from(actions);
}
