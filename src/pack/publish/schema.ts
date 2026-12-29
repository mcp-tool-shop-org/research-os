import { z } from 'zod';
import { VerdictSchema } from '../../gates/schema.js';

// TypeScript contract matching research-packs/scripts/manifest-schema.mjs.
// Golden-fixture contract invariants (including pass_with_waiver and
// preserved_contradiction_records) are enforced in
// test/pack-publish/contract-parity.test.ts.

export const SectionSummarySchema = z.object({
  id: z.string().min(1),
  accepted_claims: z.number().int().min(0),
  gate: VerdictSchema,
  synthesis_eligible: z.boolean(),
});

export const TotalsSchema = z.object({
  sections: z.number().int().min(1),
  accepted_claims: z.number().int().min(0),
  dispositioned: z.number().int().min(0),
  unresolved_contradictions: z.number().int().min(0),
  preserved_contradiction_records: z.number().int().min(0).optional(),
});

export const PackManifestSchema = z
  .object({
    name: z.string().min(1),
    topic: z.string().min(1),
    frozen_at: z.string().datetime(),
    research_os_version: z.string().min(1),
    sections: z.array(SectionSummarySchema).min(1),
    totals: TotalsSchema,
    freeze_receipt_sha256: z.string().regex(/^[a-f0-9]{64}$/, 'Must be a 64-char hex sha256'),
    operator_notes: z.string().default(''),
  })
  .superRefine((data, ctx) => {
    if (data.totals.sections !== data.sections.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['totals', 'sections'],
        message: `totals.sections (${data.totals.sections}) must equal sections.length (${data.sections.length})`,
      });
    }
    const sectionAcceptedSum = data.sections.reduce((sum, s) => sum + s.accepted_claims, 0);
    if (data.totals.accepted_claims !== sectionAcceptedSum) {
      ctx.addIssue({
        code: 'custom',
        path: ['totals', 'accepted_claims'],
        message: `totals.accepted_claims (${data.totals.accepted_claims}) must equal sum of sections[].accepted_claims (${sectionAcceptedSum})`,
      });
    }
  });

export type PackManifest = z.infer<typeof PackManifestSchema>;
export type SectionSummary = z.infer<typeof SectionSummarySchema>;
export type Totals = z.infer<typeof TotalsSchema>;
