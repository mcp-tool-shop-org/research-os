import type { HandoffMode } from './schema.js';

export interface HandoffOptions {
  packPath?: string;
}

export interface HandoffSummary {
  packId: string;
  packTopic: string;
  mode: HandoffMode;
  synthesisAllowed: boolean;
  jsonPath: string;
  markdownPath: string;
  warnings: string[];
  acceptedCount: number;
  repairCount: number;
  blockedCount: number;
}
