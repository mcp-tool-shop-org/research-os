import { z } from 'zod';

/**
 * Shared Zod schema for the JSON envelope returned by `ollama_extract` MCP
 * tool calls across claim extraction, critic, rescue critic, synth prose, and
 * recovery advisor. Replaces ad-hoc `JSON.parse(...) as MCPEnvelope` casts.
 */
export const McpExtractResultSchema = z
  .object({
    ok: z.boolean().optional(),
    data: z.unknown().optional(),
    error: z.string().optional(),
    raw: z.string().optional(),
    frame_alignment: z
      .object({
        on_topic: z.boolean().optional(),
        reason: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const McpExtractEnvelopeSchema = z
  .object({
    result: McpExtractResultSchema.optional(),
    model: z.string().optional(),
    model_requested: z.string().optional(),
    fallback_from: z.string().optional(),
    warnings: z.unknown().optional(),
  })
  .passthrough();

export type McpExtractEnvelope = z.infer<typeof McpExtractEnvelopeSchema>;

export const CallToolResponseSchema = z
  .object({
    content: z
      .array(
        z
          .object({
            type: z.string().optional(),
            text: z.string().optional(),
          })
          .passthrough(),
      )
      .optional(),
    isError: z.boolean().optional(),
  })
  .passthrough();

export type CallToolResponse = z.infer<typeof CallToolResponseSchema>;

export function extractMcpToolResponse(response: unknown): CallToolResponse {
  const parsed = CallToolResponseSchema.safeParse(response);
  return parsed.success ? parsed.data : {};
}

export function parseMcpExtractEnvelope(
  text: string,
  invalidJsonMessage = 'MCP response was not valid JSON',
): { ok: true; envelope: McpExtractEnvelope } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: invalidJsonMessage };
  }
  const parsed = McpExtractEnvelopeSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: 'MCP envelope missing result' };
  }
  return { ok: true, envelope: parsed.data };
}
