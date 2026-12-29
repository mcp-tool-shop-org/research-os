/**
 * Performance & deterministic-concurrency regression tests for:
 *   - 0d731c1c: Review stage scopes raw file reads to legacy claims, runs
 *               bounded concurrent LLM windows & overlaps heuristic pass,
 *               batches JSONL appends in finalizeReview and promote
 *   - 5a2d3c3d: Contradiction mapping runs bounded concurrent pair checks
 *               with deterministic ordering and abort-on-fall-through
 *   - e4863279: Claim extraction runs bounded concurrent runCritic &
 *               runRescueCritic calls and batches per-source ledger appends
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { init } from '../src/intake/index.js';
import { add as sectionAdd } from '../src/sections/index.js';
import { review, promote, OllamaInternReviewer } from '../src/review/index.js';
import { OllamaInternContradictionDetector } from '../src/contradictions/detectors/ollama-intern.js';
import { MCPClaimExtractor } from '../src/claims/extractors/mcp.js';
import { appendRescueLedgerRecords, readRescueLedger } from '../src/claims/rescue-ledger.js';
import { ResearchYamlSchema } from '../src/intake/schema.js';
import type { Claim } from '../src/claims/schema.js';
import type { MCPClientHandle } from '../src/mcp/client.js';

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'research-os-perf-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(workDir, { recursive: true, force: true });
});

function makeClaim(id: string, asserts: string, excerptIds?: string[]): Claim {
  return {
    claim_id: id,
    section_id: '01-test',
    source_ids: ['src_aaaaaaaaaaaa'],
    source_hashes: [createHash('sha256').update(id).digest('hex')],
    asserts,
    scope: 'scoped to test',
    not: 'not universal',
    evidence_excerpt_ids: excerptIds,
    evidence_excerpt: asserts,
    evidence_location: null,
    confidence: 'medium',
    extractor: 'ollama-intern',
    extraction_method: 'mcp_ollama_extract',
    created_at: '2026-05-15T00:00:00.000Z',
    review_state: 'candidate',
  };
}

describe('0d731c1c — review stage raw-read scoping, concurrency, and batched writes', () => {
  it('skips reading raw source files on span-first sections and reads only cited legacy raw files', async () => {
    const { packPath } = await init({ topic: 'Span-first review read scoping', outDir: workDir });
    await sectionAdd({ id: '01-test', purpose: 'Test raw file scoping', packPath });

    // Create a raw text file that would blow up if read unnecessarily (make it a directory!)
    await mkdir(join(packPath, 'evidence', 'raw', 'src_aaaaaaaaaaaa.txt'), { recursive: true });
    await writeFile(
      join(packPath, 'evidence', 'fetch-log.jsonl'),
      JSON.stringify({
        receipt_id: 'rcpt_aaaaaaaaaaaa_1',
        source_id: 'src_aaaaaaaaaaaa',
        section_id: '01-test',
        requested_url: 'https://example.org/a',
        final_url: 'https://example.org/a',
        status: 200,
        status_text: 'OK',
        content_type: 'text/html',
        byte_count: 100,
        sha256: 'a'.repeat(64),
        fetched_at: '2026-05-15T00:00:00.000Z',
        title: 'Example A',
        fetch_outcome: 'ok',
        fetch_error: null,
        raw_text_path: 'evidence/raw/src_aaaaaaaaaaaa.txt',
        extraction_outcome: 'ok',
        extraction_extractor: 'heuristic',
        extraction_error: null,
      }) + '\n',
      'utf8',
    );
    await writeFile(
      join(packPath, 'sections', '01-test', 'claims.jsonl'),
      JSON.stringify(
        makeClaim('clm_aaaaaaaaaaaa_ollama_intern_1', 'Grounded via excerpt id', ['ex_aaaaaaaaaaaa_001']),
      ) + '\n',
      'utf8',
    );

    // If review attempted to read evidence/raw/src_aaaaaaaaaaaa.txt (a directory), readFile would throw EISDIR.
    const summary = await review({
      packPath,
      sectionId: '01-test',
      profile: 'perf-check',
    });
    expect(summary.candidateClaims).toBe(1);

    // Promote batched write produces valid JSONL
    const promoted = await promote({
      packPath,
      sectionId: '01-test',
      profile: 'perf-check',
    });
    expect(promoted.profile).toBe('perf-check');
    const canonicalReviews = await readFile(
      join(packPath, 'sections', '01-test', 'claim-reviews.jsonl'),
      'utf8',
    );
    expect(canonicalReviews.trim().split('\n')).toHaveLength(1);
  });

  it('OllamaInternReviewer executes multiple windows concurrently up to configured limit with deterministic order', async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const claims = Array.from({ length: 6 }, (_, i) =>
      makeClaim(`clm_aaaaaaaaaaa${i}_ollama_intern_1`, `Claim ${i} asserts something`),
    );

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'hermes3:8b' }] }), { status: 200 });
      }
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      const reqBody = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ content: string }>;
      };
      const userMsg = reqBody.messages[1]?.content ?? '';
      const idMatch = /Claim (clm_[a-z0-9_]+):/.exec(userMsg);
      const cid = idMatch?.[1] ?? 'unknown';
      // Reverse delay so later windows finish earlier — output must still be in window order!
      const delayMs = cid.includes('0') ? 35 : cid.includes('2') ? 20 : 5;
      await new Promise((r) => setTimeout(r, delayMs));
      inFlight -= 1;
      return new Response(
        JSON.stringify({
          message: {
            content: JSON.stringify({
              findings: [
                {
                  category: 'scope_widening',
                  severity: 'warn',
                  summary: `Finding for ${cid}`,
                  evidence: 'ev',
                  required_action: 'fix',
                  claim_ids: [cid],
                  source_ids: ['src_aaaaaaaaaaaa'],
                  confidence: 'medium',
                },
              ],
            }),
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const reviewer = new OllamaInternReviewer({
      host: 'http://ollama.test:11434',
      model: 'hermes3:8b',
      claimsPerWindow: 2,
      concurrency: 2,
      fetchImpl,
    });
    const research = ResearchYamlSchema.parse({
      research_os_version: '0.16.1',
      created_at: '2026-05-15T00:00:00.000Z',
      topic: 'Concurrent review window test',
      sections: [{ id: '01-test', purpose: 'probe' }],
    });
    const res = await reviewer.review({
      research,
      section: research.sections[0]!,
      candidateClaims: claims,
      sources: [],
      receipts: [],
      contradictions: [],
      gateResult: null,
      rawTextBySourceId: new Map(),
      briefText: null,
    });

    expect(res.ok).toBe(true);
    expect(peakInFlight).toBe(2);
    if (res.ok) {
      // Deterministic original window order: window 0 (claim 0), window 1 (claim 2), window 2 (claim 4)
      expect(res.drafts.map((d) => d.claim_ids[0])).toEqual([
        'clm_aaaaaaaaaaa0_ollama_intern_1',
        'clm_aaaaaaaaaaa2_ollama_intern_1',
        'clm_aaaaaaaaaaa4_ollama_intern_1',
      ]);
    }
  });
});

describe('5a2d3c3d — contradiction mapping bounded concurrency and abort on fall-through', () => {
  it('caps in-flight LLM pair requests at configured concurrency and preserves deterministic draft order', async () => {
    const shared = 'shared token overlap anchor baseline';
    const claims = Array.from({ length: 5 }, (_, i) =>
      makeClaim(`clm_aaaaaaaaaaa${i}_ollama_intern_1`, `Claim ${i} evaluates ${shared}`),
    );
    let inFlight = 0;
    let peakInFlight = 0;

    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const detector = new OllamaInternContradictionDetector({
        host: 'http://ollama.test:11434',
        model: 'hermes3:8b',
        concurrency: 3,
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.endsWith('/api/tags')) {
            return new Response(JSON.stringify({ models: [{ name: 'hermes3:8b' }] }), {
              status: 200,
            });
          }
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            messages: Array<{ content: string }>;
          };
          const msg = body.messages[1]?.content ?? '';
          const delay = msg.includes('Claim A (clm_aaaaaaaaaaa0') ? 30 : 5;
          await new Promise((r) => setTimeout(r, delay));
          inFlight -= 1;
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  type: 'direct_conflict',
                  summary: `Conflict ${msg.slice(0, 32)}`,
                  scope_analysis: 'same',
                  overlap_assessment: 'fully_overlapping',
                  severity: 'medium',
                  confidence: 'medium',
                  evidence: 'ev',
                }),
              },
            }),
            { status: 200 },
          );
        }) as unknown as typeof fetch,
      });

      const result = await detector.detect(claims);
      expect(result.ok).toBe(true);
      expect(peakInFlight).toBeLessThanOrEqual(3);
      expect(peakInFlight).toBeGreaterThanOrEqual(2);
      if (result.ok) {
        expect(result.drafts.length).toBe(10); // C(5,2)
        // First pair must be (0, 1) despite claim 0 taking longer
        expect(result.drafts[0]?.claim_a.claim_id).toBe('clm_aaaaaaaaaaa0_ollama_intern_1');
        expect(result.drafts[0]?.claim_b.claim_id).toBe('clm_aaaaaaaaaaa1_ollama_intern_1');
      }
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }
  });
});

describe('e4863279 — bounded critic concurrency and batched rescue ledger writes', () => {
  it('caps in-flight runCritic calls at criticConcurrency and preserves deterministic draft order', async () => {
    let criticInFlight = 0;
    let peakCriticInFlight = 0;

    const fakeClient = {
      callTool: async (params: { name: string; arguments: Record<string, unknown> }) => {
        const text = String(params.arguments.text ?? '');
        if (text.includes('EXCERPT LEDGER BEGIN')) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  result: {
                    ok: true,
                    data: {
                      claims: Array.from({ length: 6 }, (_, i) => ({
                        asserts: `Durable storage claim number ${i} about WAL`,
                        scope: 'SQLite WAL',
                        not: 'not MySQL',
                        evidence_excerpt_ids: ['ex_aaaaaaaaaaaa_001'],
                        evidence_location: null,
                        confidence: 'medium',
                      })),
                    },
                  },
                }),
              },
            ],
          };
        }
        // Critic call
        criticInFlight += 1;
        peakCriticInFlight = Math.max(peakCriticInFlight, criticInFlight);
        const delay = text.includes('number 0') ? 30 : 5;
        await new Promise((r) => setTimeout(r, delay));
        criticInFlight -= 1;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                result: {
                  ok: true,
                  data: { label: 'supports_section', rationale: 'Directly relevant.' },
                },
              }),
            },
          ],
        };
      },
    };

    const fakeHandle = {
      connect: async () => fakeClient,
      close: async () => {},
    } as unknown as MCPClientHandle;

    const extractor = new MCPClaimExtractor({
      criticConcurrency: 2,
      handleFactory: () => fakeHandle,
    });

    const res = await extractor.extract({
      sourceCard: {
        source_id: 'src_aaaaaaaaaaaa',
        section_id: '01-test',
        url: 'https://example.org/wal',
        title: 'WAL durability',
        publisher: 'SQLite',
        source_type: 'docs',
        relevance: 'high',
        asserts: 'WAL is durable',
        scope: 'SQLite',
        not: null,
        key_points: [],
        limitations: [],
        fetched_at: '2026-05-15T00:00:00.000Z',
        published_at: null,
        extractor: 'heuristic',
      },
      sourceHash: 'a'.repeat(64),
      excerpts: [
        {
          excerpt_id: 'ex_aaaaaaaaaaaa_001',
          source_id: 'src_aaaaaaaaaaaa',
          ordinal: 1,
          text: 'Durable storage claim about WAL mode in SQLite.',
          location_hint: null,
          char_start: 0,
          char_end: 47,
          sha256: 'a'.repeat(64),
        },
      ],
      framePurpose: 'Evaluate SQLite WAL durability',
      sourceRawText: 'Durable storage claim number 0 1 2 3 4 5 about WAL mode in SQLite.',
    });

    expect(res.ok).toBe(true);
    expect(peakCriticInFlight).toBe(2);
    if (res.ok) {
      expect(res.claims.map((c) => c.asserts)).toEqual(
        Array.from({ length: 6 }, (_, i) => `Durable storage claim number ${i} about WAL`),
      );
      expect(res.criticTally?.supports_section).toBe(6);
    }
  });

  it('appendRescueLedgerRecords validates and flushes multiple records in a single batch', async () => {
    const { packPath } = await init({ topic: 'Batched rescue ledger test', outDir: workDir });
    const records = [1, 2].map((n) => ({
      claim_id: `clm_aaaaaaaaaaaa_ollama_intern_${n}`,
      section_id: '01-test',
      original_exclusion_reason: 'source_content_mismatch' as const,
      eligibility_check: { peer_count: 3, threshold: 2, passed: true },
      rescue_status: 'rescued_by_llm' as const,
      rescue_scope: `Scope ${n}`,
      rescue_reason: `Reason ${n}`,
      rescue_boundary: `Boundary ${n}`,
      rescued_by: 'llm' as const,
      rescued_at: `2026-05-15T00:00:0${n}.000Z`,
      operator: null,
      research_os_version: '0.16.1',
    }));

    await appendRescueLedgerRecords(packPath, records);
    const readBack = await readRescueLedger(packPath);
    expect(readBack).toHaveLength(2);
    expect(readBack[0]?.claim_id).toBe('clm_aaaaaaaaaaaa_ollama_intern_1');
    expect(readBack[1]?.claim_id).toBe('clm_aaaaaaaaaaaa_ollama_intern_2');

    // Empty batch is a clean no-op
    await appendRescueLedgerRecords(packPath, []);
    expect(await readRescueLedger(packPath)).toHaveLength(2);
  });
});
