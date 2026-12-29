// Phase 1b-b (v0.8.0): MCP-backed extract-time section-evidence critic.
//
// Per-claim contract:
//   - Caller hands us (sectionPurpose, claim asserts, source metadata) + a
//     live MCPClientHandle that was already opened by the surrounding
//     extractor. We DO NOT spawn a second MCP subprocess; we share the
//     extractor's connection. That keeps a single CLI invocation to one
//     subprocess lifecycle.
//   - We render the locked critic prompt template (see prompt.ts) with the
//     supplied substitutions and call ollama_extract with the locked
//     four-label schema.
//   - On success we return {label, rationale}. On any transport / parse
//     failure we return ok:false with a string error; the caller decides
//     how to log / fail-soft. A claim whose critic call fails is admitted
//     with frame_excluded=false because we cannot prove it off-topic — but
//     we DO surface the per-claim failure to the extraction summary so the
//     operator sees it.
//
// IMPORTANT: the critic runs on EVERY claim, regardless of extract's
// frame_alignment.on_topic value. Extract's frame_alignment is telemetry
// for calibration receipts; it is NEVER a decision input here. Tests
// guard this property.
//
// Tool name: `ollama_extract` (NOT `ollama_classify`). Reason: classify's
// frame contract is a 2-label "on-topic / off-topic" with a sentinel; we
// need a 4-label set plus rationale text. Extract's flexible schema is the
// right surface.

import {
  CRITIC_LABELS,
  CRITIC_RESULT_SCHEMA,
  renderCriticPrompt,
  type CriticLabel,
} from './prompt.js';
import type { CallToolClient } from '../../mcp/client.js';
import {
  extractMcpToolResponse,
  parseMcpExtractEnvelope,
} from '../../mcp/envelope.js';
import { asTrimmedString } from '../../util/text.js';

// Hard imperative the model must obey. Goes in the `hint` parameter so the
// server prepends `\nHint: ${hint}` to the prompt. The rendered template
// itself is the `text` (option β — Question-as-text). Reasoning: the locked
// prompt is a multi-line question, not a thing-being-classified — extract's
// `text` is the most natural slot, and the load-bearing imperative ("Return
// one label" + "must help answer the section purpose") already lives inside
// the template, so the hint stays narrow.
const CRITIC_HINT =
  'Decide whether the claim could be cited as evidence for the section purpose. ' +
  'Pick exactly one label from the enum and write a one-sentence rationale. ' +
  'Do not invent additional labels and do not return prose outside the schema.';

// Alias to canonical CallToolClient in src/mcp/client.ts (4ddc7d84).
export type CriticCallToolClient = CallToolClient;

export interface CriticInput {
  sectionPurpose: string;
  claimAsserts: string;
  sourceTitle?: string | null;
  sourcePublisher?: string | null;
  sourceType?: string | null;
  // Operator override threaded into ollama_extract as the per-call `model`
  // parameter. undefined means "let the MCP server pick its default" — the
  // critic should run on the same model tier as the parent extractor unless
  // the operator pinned an override.
  effectiveModel?: string;
  // R-024 (v0.13.1) — per-call tier-budget override forwarded to
  // ollama-intern-mcp@>=2.6.0 as `tier_budget_ms_override` on this critic's
  // ollama_extract call. The per-claim section-evidence critic is the second
  // of three extract-stage ollama_extract call sites (extractOnePage +
  // runCritic + runRescueCritic) that share the same inner per-tier budget;
  // covering only some of them would leave the named 15s TIER_TIMEOUT
  // reproducible at the uncovered site. undefined preserves byte-identical
  // pre-R-024 behavior (toolArgs omits the field; profile defaults govern).
  tierBudgetMsOverride?: number;
}

export type CriticResult =
  | { ok: true; label: CriticLabel; rationale: string }
  | { ok: false; error: string };

// Type guard so we can assert string-from-JSON is a known label without an
// any-cast. Zod's enum would do the same job; we stay manual to keep this
// module dependency-light.
function isCriticLabel(v: unknown): v is CriticLabel {
  return typeof v === 'string' && (CRITIC_LABELS as readonly string[]).includes(v);
}

// Build the ollama_extract arguments for a single critic call. Exported so
// the request-shape test can assert exact bytes without exercising the full
// runCritic() flow.
export function buildCriticToolArgs(input: CriticInput): Record<string, unknown> {
  const text = renderCriticPrompt({
    sectionPurpose: input.sectionPurpose,
    claimAsserts: input.claimAsserts,
    sourceTitle: input.sourceTitle ?? null,
    sourcePublisher: input.sourcePublisher ?? null,
    sourceType: input.sourceType ?? null,
  });
  const args: Record<string, unknown> = {
    text,
    schema: CRITIC_RESULT_SCHEMA,
    hint: CRITIC_HINT,
  };
  if (input.effectiveModel !== undefined && input.effectiveModel.trim().length > 0) {
    args.model = input.effectiveModel.trim();
  }
  // R-024 (v0.13.1) — forward the per-call tier-budget override to the
  // MCP-side per-tier guardrail. Omitted on default-path runs (preserves
  // byte-identical pre-R-024 behavior).
  if (input.tierBudgetMsOverride !== undefined) {
    args.tier_budget_ms_override = input.tierBudgetMsOverride;
  }
  return args;
}

// Issue one critic call against an already-connected MCP client. The caller
// owns the client lifecycle; we just send a tool request and parse the
// envelope.
export async function runCritic(
  client: CriticCallToolClient,
  input: CriticInput,
): Promise<CriticResult> {
  const toolArgs = buildCriticToolArgs(input);

  let rawResponse: unknown;
  try {
    rawResponse = await client.callTool({ name: 'ollama_extract', arguments: toolArgs });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'MCP callTool failed',
    };
  }

  const response = extractMcpToolResponse(rawResponse);
  if (response.isError) {
    const errText = response.content?.[0]?.text ?? 'MCP tool returned isError';
    return { ok: false, error: errText };
  }

  const textBody = response.content?.[0]?.text;
  if (typeof textBody !== 'string' || textBody.length === 0) {
    return { ok: false, error: 'MCP response had no text content' };
  }

  const parsedEnv = parseMcpExtractEnvelope(textBody, 'MCP response was not valid JSON');
  if (!parsedEnv.ok) {
    return { ok: false, error: parsedEnv.error };
  }

  const result = parsedEnv.envelope.result;
  if (!result || typeof result !== 'object') {
    return { ok: false, error: 'MCP envelope missing result' };
  }
  if (result.ok === false) {
    return { ok: false, error: result.error ?? 'MCP ollama_extract returned ok:false' };
  }
  const data = result.data as Record<string, unknown> | undefined;
  if (!data || typeof data !== 'object') {
    return { ok: false, error: 'MCP envelope missing result.data' };
  }
  if (!isCriticLabel(data.label)) {
    return { ok: false, error: `MCP critic returned invalid label: ${String(data.label)}` };
  }
  const rationale = asTrimmedString(data.rationale);
  if (rationale === null) {
    return { ok: false, error: 'MCP critic returned empty rationale' };
  }
  return { ok: true, label: data.label, rationale };
}
