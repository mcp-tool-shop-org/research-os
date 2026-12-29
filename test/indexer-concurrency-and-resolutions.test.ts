/**
 * Regression tests for 8f995b47 — SQLite indexer concurrency, partial-error
 * resilience, and contradiction-resolutions overlay.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { init } from '../src/intake/index.js';
import { add as sectionAdd } from '../src/sections/index.js';
import { build, query, exportRepoKnowledge } from '../src/indexer/index.js';
import { openIndexDb, indexDbPath } from '../src/indexer/db.js';
import { DEFAULT_BUSY_TIMEOUT_MS, SCHEMA_VERSION } from '../src/indexer/schema.js';

let workDir: string;
let packPath: string;

async function setupPack(): Promise<void> {
  const r = await init({ topic: 'Indexer concurrency and resolutions fixture', outDir: workDir });
  packPath = r.packPath;
  await sectionAdd({ id: '01-test', purpose: 'Indexer hardening probe', packPath });
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'research-os-idx-hardening-'));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

describe('8f995b47 — SQLite busy_timeout and in-place schema rebuild', () => {
  it('configures PRAGMA busy_timeout > 0 on both writable and readonly handles', async () => {
    await setupPack();
    const wdb = openIndexDb({ packPath });
    try {
      const wTimeout = wdb.pragma('busy_timeout', { simple: true }) as number;
      expect(wTimeout).toBe(DEFAULT_BUSY_TIMEOUT_MS);
      expect(wTimeout).toBeGreaterThan(0);
    } finally {
      wdb.close();
    }

    const rdb = openIndexDb({ packPath, readonly: true });
    try {
      const rTimeout = rdb.pragma('busy_timeout', { simple: true }) as number;
      expect(rTimeout).toBe(DEFAULT_BUSY_TIMEOUT_MS);
      expect(rTimeout).toBeGreaterThan(0);
    } finally {
      rdb.close();
    }
  });

  it('rebuilds stale schema_version in-place transactionally and recovers corrupt db files', async () => {
    await setupPack();
    const db1 = openIndexDb({ packPath });
    db1.prepare(`INSERT OR REPLACE INTO meta(key, value) VALUES ('marker', 'old')`).run();
    db1.prepare(`INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)`).run(
      String(SCHEMA_VERSION - 1),
    );
    db1.close();

    // Concurrent readonly open + writable open with stale schema rebuild
    const db2 = openIndexDb({ packPath });
    try {
      const marker = db2.prepare(`SELECT value FROM meta WHERE key = 'marker'`).get();
      const ver = db2.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as {
        value?: string;
      };
      expect(marker).toBeUndefined();
      expect(ver?.value).toBe(String(SCHEMA_VERSION));
    } finally {
      db2.close();
    }

    // Corrupt file fallback: overwrite index.sqlite with garbage bytes
    await writeFile(indexDbPath(packPath), 'NOT A SQLITE DATABASE', 'utf8');
    const db3 = openIndexDb({ packPath });
    try {
      const ver = db3.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as {
        value?: string;
      };
      expect(ver?.value).toBe(String(SCHEMA_VERSION));
    } finally {
      db3.close();
    }
  });
});

describe('8f995b47 — partial-error resilience (gate + rollups) and contradiction resolutions', () => {
  it('emits malformed_gate_result warning without rolling back healthy section claims', async () => {
    await setupPack();
    const sectionDir = join(packPath, 'sections', '01-test');
    const claim = {
      claim_id: 'clm_aaaaaaaaaaaa_heuristic_1',
      section_id: '01-test',
      source_ids: ['src_aaaaaaaaaaaa'],
      source_hashes: [createHash('sha256').update('src').digest('hex')],
      asserts: 'Healthy claim survives malformed gate file',
      scope: 'test scope',
      not: 'other scope',
      evidence_excerpt: 'Healthy claim survives malformed gate file',
      evidence_location: null,
      confidence: 'medium',
      extractor: 'heuristic',
      extraction_method: 'heuristic_key_point',
      created_at: '2026-05-15T00:00:00.000Z',
      review_state: 'candidate',
    };
    await writeFile(join(sectionDir, 'claims.jsonl'), JSON.stringify(claim) + '\n', 'utf8');

    // Write invalid JSON to audits/01-test-gate.json
    await mkdir(join(packPath, 'audits'), { recursive: true });
    await writeFile(join(packPath, 'audits', '01-test-gate.json'), '{not valid json', 'utf8');

    const summary = await build({ packPath, all: true });
    expect(summary.sectionsIndexed).toBe(1);
    expect(summary.claims).toBe(1);
    expect(summary.gateResults).toBe(0);
    expect(summary.warnings.some((w) => w.kind === 'malformed_gate_result')).toBe(true);
  });

  it('preserves existing rollup rows in facts_fts when a rollup path is unreadable', async () => {
    await setupPack();
    const auditsDir = join(packPath, 'audits');
    await mkdir(auditsDir, { recursive: true });
    const rollupPath = join(auditsDir, 'weak-sources.json');
    await writeFile(rollupPath, JSON.stringify([{ marker: 'unique_rollup_token_xyz' }]), 'utf8');

    await build({ packPath, all: true });
    const before = query({ packPath, term: 'unique_rollup_token_xyz' });
    expect(before.totalHits).toBe(1);

    // Replace weak-sources.json with a directory so readFile fails with EISDIR
    await rm(rollupPath, { force: true });
    await mkdir(rollupPath);

    const summary = await build({ packPath, all: true });
    expect(summary.warnings.some((w) => w.kind === 'unreadable_audit_rollup')).toBe(true);

    const after = query({ packPath, term: 'unique_rollup_token_xyz' });
    expect(after.totalHits).toBe(1);
  });

  it('overlays contradiction-resolutions.jsonl latest-status-wins into SQLite and exportRepoKnowledge', async () => {
    await setupPack();
    const sectionDir = join(packPath, 'sections', '01-test');
    const contradiction = {
      contradiction_id: 'cnt_111111111111_heuristic',
      section_id: '01-test',
      claim_ids: ['clm_aaaaaaaaaaaa_heuristic_1', 'clm_bbbbbbbbbbbb_heuristic_1'],
      source_ids: ['src_aaaaaaaaaaaa'],
      type: 'direct_conflict',
      summary: 'A conflicts with B',
      scope_analysis: 'overlapping',
      overlap_assessment: 'fully_overlapping',
      severity: 'high',
      confidence: 'high',
      detector: 'heuristic',
      detection_method: 'heuristic_similarity_negation',
      evidence: 'negation',
      status: 'unresolved',
      created_at: '2026-05-15T00:00:00.000Z',
    };
    const resolutions = [
      {
        contradiction_id: 'cnt_111111111111_heuristic',
        status: 'preserved',
        reason: 'earlier note',
        resolved_at: '2026-05-15T01:00:00.000Z',
        resolved_by: 'operator',
      },
      {
        contradiction_id: 'cnt_111111111111_heuristic',
        status: 'resolved',
        reason: 'confirmed resolved by primary source',
        resolved_at: '2026-05-15T02:00:00.000Z',
        resolved_by: 'operator',
      },
    ];
    await writeFile(
      join(sectionDir, 'contradictions.jsonl'),
      JSON.stringify(contradiction) + '\n',
      'utf8',
    );
    await writeFile(
      join(sectionDir, 'contradiction-resolutions.jsonl'),
      resolutions.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );

    await build({ packPath, all: true });

    // Check SQLite row + artifact provenance
    const db = openIndexDb({ packPath, readonly: true });
    try {
      const row = db
        .prepare(`SELECT status FROM contradictions WHERE contradiction_id = ?`)
        .get('cnt_111111111111_heuristic') as { status: string };
      expect(row.status).toBe('resolved');

      const art = db
        .prepare(
          `SELECT artifact_type FROM artifacts WHERE artifact_id = '01-test:contradiction_resolutions_jsonl'`,
        )
        .get() as { artifact_type: string } | undefined;
      expect(art?.artifact_type).toBe('contradiction_resolutions_jsonl');
    } finally {
      db.close();
    }

    // Check exportRepoKnowledge carries effective status
    const exp = await exportRepoKnowledge({ packPath });
    const lines = (await readFile(exp.outPath, 'utf8')).trim().split('\n');
    const exportedCnt = lines
      .map((l) => JSON.parse(l) as { fact_type: string; id: string; metadata: { status: string } })
      .find((f) => f.fact_type === 'research_os.contradiction');
    expect(exportedCnt?.metadata.status).toBe('resolved');
  });
});
