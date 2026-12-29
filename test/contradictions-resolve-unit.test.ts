/**
 * Unit & in-process CLI tests for:
 *   - 20768dc3: src/contradictions/resolve.ts, LlmHeuristicDiscoverProvider,
 *               and in-process reportError() + contradict resolve CLI path
 *   - 5eae0a36: exit code 2 for pack publish & contradict map refusals,
 *               NoUrlsProvidedError hint, missing --preset hint, UPPER_SNAKE
 *               claim rescue error codes, and `help <cmd>` command resolution
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InvalidArgumentError } from 'commander';

import { init } from '../src/intake/index.js';
import { add as sectionAdd } from '../src/sections/index.js';
import { resolve as resolveContradictions } from '../src/contradictions/resolve.js';
import { LlmHeuristicDiscoverProvider } from '../src/discover/providers/llm-heuristic.js';
import { NoUrlsProvidedError, ResearchOSError, SectionNotFoundError } from '../src/errors.js';
import { program, reportError } from '../src/cli.js';

let workDir: string;
let packPath: string;

async function setupSection(sectionId = '01-test'): Promise<string> {
  const r = await init({ topic: 'Contradiction resolve unit test pack', outDir: workDir });
  packPath = r.packPath;
  await sectionAdd({ id: sectionId, purpose: 'Probe resolve behavior', packPath });
  return join(packPath, 'sections', sectionId);
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'research-os-resolve-unit-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  await rm(workDir, { recursive: true, force: true });
});

describe('20768dc3 — src/contradictions/resolve.ts unit tests', () => {
  it('rejects mutually exclusive all=true and non-empty contradictionIds', async () => {
    await setupSection();
    await expect(
      resolveContradictions({
        sectionId: '01-test',
        packPath,
        all: true,
        contradictionIds: ['cnt_111111111111_heuristic'],
        status: 'resolved',
        reason: 'valid reason text',
      }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('rejects reason shorter than 4 chars and missing section', async () => {
    await setupSection();
    await expect(
      resolveContradictions({
        sectionId: '01-test',
        packPath,
        all: true,
        status: 'resolved',
        reason: 'abc',
      }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);

    await expect(
      resolveContradictions({
        sectionId: '99-missing',
        packPath,
        all: true,
        status: 'resolved',
        reason: 'valid reason text',
      }),
    ).rejects.toBeInstanceOf(SectionNotFoundError);
  });

  it('emits structured warnings for malformed JSONL lines and skips unknown IDs', async () => {
    const sectionDir = await setupSection();
    await writeFile(
      join(sectionDir, 'contradictions.jsonl'),
      [
        JSON.stringify({ contradiction_id: 'cnt_111111111111_heuristic', status: 'unresolved' }),
        '{not valid json',
        JSON.stringify({ no_id: true }),
      ].join('\n') + '\n',
      'utf8',
    );
    await writeFile(
      join(sectionDir, 'contradiction-resolutions.jsonl'),
      'broken-ledger-line\n',
      'utf8',
    );

    const res = await resolveContradictions({
      sectionId: '01-test',
      packPath,
      contradictionIds: ['cnt_111111111111_heuristic', 'cnt_unknown'],
      status: 'resolved',
      reason: 'confirmed with primary evidence',
      resolvedBy: 'alice',
    });

    expect(res.applied).toBe(1);
    expect(res.skipped).toBe(1);
    expect(res.warnings.length).toBe(3);
    expect(res.warnings[0]?.line).toBe(2);
    expect(res.warnings[1]?.line).toBe(3);
    expect(res.warnings[2]?.path).toContain('contradiction-resolutions.jsonl');
  });

  it('preserves trailing newline when appending to a non-empty ledger lacking one and honors latest-wins', async () => {
    const sectionDir = await setupSection();
    await writeFile(
      join(sectionDir, 'contradictions.jsonl'),
      [
        JSON.stringify({ contradiction_id: 'cnt_111111111111_heuristic', status: 'unresolved' }),
        JSON.stringify({ contradiction_id: 'cnt_222222222222_heuristic', status: 'unresolved' }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Seed existing ledger WITHOUT a trailing newline marking cnt_111111111111 already resolved
    const existingLine = JSON.stringify({
      contradiction_id: 'cnt_111111111111_heuristic',
      status: 'resolved',
      reason: 'already done earlier',
      resolved_at: '2026-05-15T00:00:00.000Z',
      resolved_by: 'operator',
    });
    const ledgerPath = join(sectionDir, 'contradiction-resolutions.jsonl');
    await writeFile(ledgerPath, existingLine, 'utf8'); // intentionally no '\n'

    // Resolve --all: should only apply to cnt_222222222222 (cnt_111111111111 is already resolved)
    const res = await resolveContradictions({
      sectionId: '01-test',
      packPath,
      all: true,
      status: 'preserved',
      reason: 'genuine conflict preserved deliberately',
    });

    expect(res.applied).toBe(1);
    expect(res.skipped).toBe(0);
    expect(res.warnings).toEqual([]);

    const raw = await readFile(ledgerPath, 'utf8');
    const lines = raw.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(() => lines.map((l) => JSON.parse(l))).not.toThrow();
    const second = JSON.parse(lines[1]!) as { contradiction_id: string; status: string };
    expect(second.contradiction_id).toBe('cnt_222222222222_heuristic');
    expect(second.status).toBe('preserved');
  });
});

describe('20768dc3 — LlmHeuristicDiscoverProvider unit tests', () => {
  const input = {
    sectionId: '01-test',
    sectionPurpose: 'Explore durable storage',
    query: 'SQLite WAL durability',
    targetCount: 3,
  };

  it('available() matches exact model, family prefix, HTTP error, and network failure', async () => {
    const okProvider = new LlmHeuristicDiscoverProvider({
      host: 'http://ollama.local:11434',
      model: 'hermes3:8b',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ models: [{ name: 'hermes3:8b' }] }), {
          status: 200,
        })) as unknown as typeof fetch,
    });
    expect(await okProvider.available()).toBe(true);

    const familyProvider = new LlmHeuristicDiscoverProvider({
      host: 'http://ollama.local:11434',
      model: 'hermes3',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ models: [{ name: 'hermes3:latest' }] }), {
          status: 200,
        })) as unknown as typeof fetch,
    });
    expect(await familyProvider.available()).toBe(true);

    const httpFail = new LlmHeuristicDiscoverProvider({
      fetchImpl: (async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
    });
    expect(await httpFail.available()).toBe(false);

    const netFail = new LlmHeuristicDiscoverProvider({
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
    });
    expect(await netFail.available()).toBe(false);
  });

  it('propose() handles valid proposals, filtering, HTTP errors, invalid JSON, missing array, and timeouts', async () => {
    const good = new LlmHeuristicDiscoverProvider({
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                candidates: [
                  {
                    url: 'https://sqlite.org/wal.html',
                    title: 'Write-Ahead Logging',
                    publisher: 'SQLite',
                    source_type_guess: 'docs',
                    why_relevant: 'Primary specification of WAL mode.',
                    rank: 1,
                  },
                  {
                    url: 'https://example.org/other',
                    title: 'Other',
                    publisher: '   ',
                    source_type_guess: 'invalid_type',
                    why_relevant: 'Secondary context.',
                  },
                  { url: '', title: 'Missing URL', why_relevant: 'Skip me' },
                  null,
                ],
              }),
            },
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    const okRes = await good.propose(input);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.proposals).toHaveLength(2);
      expect(okRes.proposals[0]?.source_type_guess).toBe('docs');
      expect(okRes.proposals[1]?.publisher).toBeNull();
      expect(okRes.proposals[1]?.source_type_guess).toBe('unknown');
      expect(okRes.proposals[1]?.rank).toBe(2);
    }

    const httpErr = new LlmHeuristicDiscoverProvider({
      fetchImpl: (async () => new Response('err', { status: 500 })) as unknown as typeof fetch,
    });
    expect(await httpErr.propose(input)).toEqual({ ok: false, error: 'Ollama HTTP 500' });

    const badJson = new LlmHeuristicDiscoverProvider({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ response: '{bad' }), { status: 200 })) as unknown as typeof fetch,
    });
    expect(await badJson.propose(input)).toEqual({
      ok: false,
      error: 'Ollama response was not valid JSON',
    });

    const missingArr = new LlmHeuristicDiscoverProvider({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ response: '{"other": 1}' }), { status: 200 })) as unknown as typeof fetch,
    });
    expect(await missingArr.propose(input)).toEqual({
      ok: false,
      error: 'Ollama response did not contain a candidates array',
    });

    const abortErr = new LlmHeuristicDiscoverProvider({
      timeoutMs: 10,
      fetchImpl: (async (_u: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(new Error('Aborted')));
        })) as unknown as typeof fetch,
    });
    const abortRes = await abortErr.propose(input);
    expect(abortRes.ok).toBe(false);
  });
});

describe('20768dc3 + 5eae0a36 — reportError() and in-process CLI contracts', () => {
  it('reportError() maps ResearchOSError codes, MALFORMED_DATA_FILE, overrideExitCode, and plain/unknown errors', () => {
    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((c: unknown) => {
      stderrChunks.push(String(c));
      return true;
    }) as never);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code}`);
    }) as never);

    expect(() => reportError(new ResearchOSError('bad input', 'PACK_EXISTS', 'try --force'))).toThrow('EXIT:1');
    expect(stderrChunks.join('')).toContain('PACK_EXISTS: bad input');
    expect(stderrChunks.join('')).toContain('hint: try --force');

    expect(() => reportError(new ResearchOSError('corrupt', 'MALFORMED_DATA_FILE'))).toThrow('EXIT:2');
    expect(() => reportError(new ResearchOSError('refused', 'PACK_NOT_FOUND'), 2)).toThrow('EXIT:2');
    expect(() => reportError(new Error('plain err'))).toThrow('EXIT:1');
    expect(() => reportError('non-error')).toThrow('EXIT:1');
    expect(exitSpy).toHaveBeenCalledTimes(5);
  });

  it('NoUrlsProvidedError mentions --approved and points to handbook/workflow without broken #gather anchor', () => {
    const err = new NoUrlsProvidedError();
    expect(err.message).toContain('--approved');
    expect(err.hint).toBe('See handbook/workflow.');
  });

  it('CLI help <cmd> prints Commander help for registered commands and keeps topic help intact', async () => {
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => {
      out.push(String(c));
      return true;
    }) as never);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    await program.parseAsync(['node', 'research-os', 'help', 'init']);
    expect(out.join('')).toContain('Usage: research-os init');

    out.length = 0;
    await program.parseAsync(['node', 'research-os', 'help', 'discover', 'run']);
    expect(out.join('')).toContain('Usage: research-os discover run');
    expect(out.join('')).toContain('--query');
  });

  it('CLI contradict resolve rejects --all combined with --id with exit 1', async () => {
    await setupSection();
    const stderr: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((c: unknown) => {
      stderr.push(String(c));
      return true;
    }) as never);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code}`);
    }) as never);

    await expect(
      program.parseAsync([
        'node',
        'research-os',
        'contradict',
        'resolve',
        '01-test',
        '--pack',
        packPath,
        '--all',
        '--id',
        'cnt_111111111111_heuristic',
        '--status',
        'resolved',
        '--reason',
        'mutually exclusive check',
      ]),
    ).rejects.toThrow('EXIT:1');
    expect(stderr.join('')).toContain('mutually exclusive');
  });

  it('CLI pack publish refusal exits 2 and review --preset missing points to review_profiles', async () => {
    await setupSection();
    const stderr: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((c: unknown) => {
      stderr.push(String(c));
      return true;
    }) as never);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code}`);
    }) as never);

    // pack publish refusal on unfrozen pack exits 2
    await expect(
      program.parseAsync([
        'node',
        'research-os',
        'pack',
        'publish',
        '--from',
        packPath,
        '--to',
        join(workDir, 'published'),
      ]),
    ).rejects.toThrow('EXIT:2');
    expect(stderr.join('')).toContain('PACK_NOT_FOUND');

    // review --preset missing directs to review_profiles (not `review --profile`)
    stderr.length = 0;
    await expect(
      program.parseAsync([
        'node',
        'research-os',
        'review',
        '01-test',
        '--pack',
        packPath,
        '--preset',
        'nonexistent-preset',
      ]),
    ).rejects.toThrow('EXIT:1');
    expect(stderr.join('')).toContain('review_profiles');
    expect(stderr.join('')).not.toContain('research-os review --profile');
  });

  it('CLI claim rescue emits UPPER_SNAKE_CASE R012_CLAIM_NOT_FOUND code', async () => {
    const sectionDir = await setupSection();
    await writeFile(join(sectionDir, 'claims.jsonl'), '', 'utf8');
    const stderr: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((c: unknown) => {
      stderr.push(String(c));
      return true;
    }) as never);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code}`);
    }) as never);

    await expect(
      program.parseAsync([
        'node',
        'research-os',
        'claim',
        'rescue',
        '01-test',
        '--pack',
        packPath,
        '--claim-id',
        'clm_000000000000_ollama_intern_1',
        '--decline',
        '--reason',
        'missing claim test',
      ]),
    ).rejects.toThrow('EXIT:1');
    expect(stderr.join('')).toContain('R012_CLAIM_NOT_FOUND');
  });
});
