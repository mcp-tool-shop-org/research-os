import type { FreezeReceiptPayload, FreezeRefusalPayload } from './schema.js';

export interface CitationCoverage {
  cited_claim_ids: string[];
  uncited_accepted_claim_ids: string[];
  unknown_citations: string[];
  citations_to_repair: string[];
  citations_to_rejected: string[];
}

export interface FreezeOptions {
  packPath?: string;
}

export interface FreezeSummary {
  packPath: string;
  verdict: 'frozen' | 'refused';
  jsonPath: string;
  markdownPath: string;
  receiptPayload: FreezeReceiptPayload | null;
  refusalPayload: FreezeRefusalPayload | null;
  reasonsCount: number;
  citedClaimCount: number;
  uncitedAcceptedClaimCount: number;
}
