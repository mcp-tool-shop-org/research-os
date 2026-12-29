import type { PackVerdict } from './schema.js';

export interface AuditOptions {
  packPath?: string;
}

export interface AuditSummary {
  packPath: string;
  verdict: PackVerdict;
  synthesisAllowed: boolean;
  filesWritten: string[];
  warnings: string[];
  blockingReasons: string[];
  orphans: number;
  staleSources: number;
  weakSources: number;
  unresolvedContradictions: number;
  scopeWideningRisks: number;
  sourceDiversityGaps: number;
}
