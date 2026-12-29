import type { ContradictionResolution } from '../contradictions/resolution-schema.js';
import type { ClaimReview } from '../review/schema.js';
import { getEffectiveDecisionMap } from '../closure-ledger/effective-accepted.js';

/**
 * Latest-status-wins effective contradiction status map derived from a
 * section's `contradiction-resolutions.jsonl` entries (4ddc7d84).
 */
export function buildEffectiveStatuses(
  resolutions: readonly ContradictionResolution[] | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!resolutions || resolutions.length === 0) return map;
  const sorted = [...resolutions].sort((a, b) => a.resolved_at.localeCompare(b.resolved_at));
  for (const r of sorted) map.set(r.contradiction_id, r.status);
  return map;
}

/**
 * Latest-decision-wins map from `claim_id` to `ClaimReview` delegating to
 * the canonical closure-ledger join (4ddc7d84).
 */
export function latestDecisionByClaim(
  reviews: readonly ClaimReview[],
): Map<string, ClaimReview> {
  return getEffectiveDecisionMap(reviews as ClaimReview[]);
}
