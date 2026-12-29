import { appendFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { InvalidArgumentError } from 'commander';

import { SectionNotFoundError } from '../errors.js';
import {
  ContradictionResolutionSchema,
  type ContradictionResolution,
  type ResolutionStatus,
} from './resolution-schema.js';

export interface ResolveOptions {
  sectionId: string;
  packPath: string;
  /** Specific contradiction IDs to resolve. Mutually exclusive with `all`. */
  contradictionIds?: string[];
  /** Resolve all currently-unresolved contradictions in the section. */
  all?: boolean;
  /** Target status — cannot be 'unresolved' (use the candidates file for that default). */
  status: Exclude<ResolutionStatus, 'unresolved'>;
  reason: string;
  resolvedBy?: string;
}

export interface ResolveWarning {
  path: string;
  line: number;
  reason: string;
}

export interface ResolveResult {
  sectionId: string;
  applied: number;
  skipped: number;
  ledgerPath: string;
  warnings: ResolveWarning[];
}

function latestEffectiveStatuses(
  ledgerRelPath: string,
  text: string,
  warnings: ResolveWarning[],
): Map<string, string> {
  const entries: Array<{ contradiction_id: string; status: string; resolved_at: string }> = [];
  const rawLines = text.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        warnings.push({
          path: ledgerRelPath,
          line: i + 1,
          reason: 'expected JSON object in contradiction-resolutions.jsonl',
        });
        continue;
      }
      const obj = parsed as Record<string, unknown>;
      if (
        typeof obj['contradiction_id'] === 'string' &&
        typeof obj['status'] === 'string' &&
        typeof obj['resolved_at'] === 'string'
      ) {
        entries.push({
          contradiction_id: obj['contradiction_id'],
          status: obj['status'],
          resolved_at: obj['resolved_at'],
        });
      } else {
        warnings.push({
          path: ledgerRelPath,
          line: i + 1,
          reason: 'missing required string fields (contradiction_id, status, resolved_at)',
        });
      }
    } catch (err) {
      warnings.push({
        path: ledgerRelPath,
        line: i + 1,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
  entries.sort((a, b) => a.resolved_at.localeCompare(b.resolved_at));
  const map = new Map<string, string>();
  for (const e of entries) map.set(e.contradiction_id, e.status);
  return map;
}

export async function resolve(options: ResolveOptions): Promise<ResolveResult> {
  const { sectionId, packPath, contradictionIds, all, status, reason, resolvedBy = 'operator' } = options;

  if (all && contradictionIds && contradictionIds.length > 0) {
    throw new InvalidArgumentError(
      'contradictionIds and all are mutually exclusive: specify either contradictionIds or all, not both',
    );
  }

  if (reason.length < 4) {
    throw new InvalidArgumentError('reason must be at least 4 characters');
  }

  const sectionDir = join(packPath, 'sections', sectionId);
  if (!existsSync(sectionDir)) {
    throw new SectionNotFoundError(sectionId);
  }

  const candidatesRel = `sections/${sectionId}/contradictions.jsonl`;
  const ledgerRel = `sections/${sectionId}/contradiction-resolutions.jsonl`;
  const candidatesPath = join(sectionDir, 'contradictions.jsonl');
  const ledgerPath = join(sectionDir, 'contradiction-resolutions.jsonl');
  const warnings: ResolveWarning[] = [];

  // Load known contradiction IDs and their candidate statuses
  const candidates: Array<{ contradiction_id: string; status: string }> = [];
  if (existsSync(candidatesPath)) {
    const text = await readFile(candidatesPath, 'utf8');
    const rawLines = text.split(/\r?\n/);
    for (let i = 0; i < rawLines.length; i += 1) {
      const line = rawLines[i]!;
      if (!line.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          warnings.push({
            path: candidatesRel,
            line: i + 1,
            reason: 'expected JSON object in contradictions.jsonl',
          });
          continue;
        }
        const obj = parsed as Record<string, unknown>;
        if (typeof obj['contradiction_id'] === 'string') {
          candidates.push({
            contradiction_id: obj['contradiction_id'],
            status: typeof obj['status'] === 'string' ? obj['status'] : 'unresolved',
          });
        } else {
          warnings.push({
            path: candidatesRel,
            line: i + 1,
            reason: 'missing string field contradiction_id',
          });
        }
      } catch (err) {
        warnings.push({
          path: candidatesRel,
          line: i + 1,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // Load current effective statuses from ledger (latest-wins)
  const existingLedgerText = existsSync(ledgerPath)
    ? await readFile(ledgerPath, 'utf8')
    : null;
  const existingResolutions =
    existingLedgerText !== null
      ? latestEffectiveStatuses(ledgerRel, existingLedgerText, warnings)
      : new Map<string, string>();

  const knownIds = new Set(candidates.map((c) => c.contradiction_id));

  // Determine target IDs
  let targetIds: string[];
  if (all) {
    targetIds = candidates
      .filter((c) => {
        const effective = existingResolutions.get(c.contradiction_id);
        return effective !== undefined ? effective === 'unresolved' : c.status === 'unresolved';
      })
      .map((c) => c.contradiction_id);
  } else {
    targetIds = contradictionIds ?? [];
  }

  const resolvedAt = new Date().toISOString();
  let applied = 0;
  let skipped = 0;
  const lines: string[] = [];

  for (const cid of targetIds) {
    if (!knownIds.has(cid)) {
      skipped++;
      continue;
    }
    const entry: ContradictionResolution = {
      contradiction_id: cid,
      status,
      reason,
      resolved_at: resolvedAt,
      resolved_by: resolvedBy,
    };
    ContradictionResolutionSchema.parse(entry);
    lines.push(JSON.stringify(entry));
    applied++;
  }

  if (lines.length > 0) {
    const needsLeadingNewline =
      existingLedgerText !== null &&
      existingLedgerText.length > 0 &&
      !existingLedgerText.endsWith('\n');
    const prefix = needsLeadingNewline ? '\n' : '';
    await appendFile(ledgerPath, prefix + lines.join('\n') + '\n', 'utf8');
  }

  return { sectionId, applied, skipped, ledgerPath, warnings };
}
