import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';

describe('release and pack boundaries', () => {
  it('executes the CLI and requires a single pack directory name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pack-test-'));
    try {
      const run = (name: string) => spawnSync(process.execPath,
        ['dist/cli.js', 'init', 'Sample topic', '--name', name, '--out', dir],
        { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
      expect(run('nested/sample').status).toBe(1);
      expect(existsSync(join(dir, 'nested'))).toBe(false);
      expect(run('sample').status).toBe(0);
      expect(existsSync(join(dir, 'sample', 'research.yaml'))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('checks the tag before checkout and version before install, with data outside shell source', () => {
    const workflow = parse(readFileSync('.github/workflows/release.yml', 'utf8'));
    const steps = workflow.jobs.release.steps as { run?: string; id?: string; env?: Record<string, string> }[];
    expect(steps[0]!.env?.TAG).toContain('github.ref_name');
    expect(steps[0]!.run).toContain('[[ "$TAG" =~');
    const verify = steps.findIndex(step => step.id === 'verify');
    expect(verify).toBeGreaterThan(0);
    expect(steps.findIndex(step => step.run?.includes('npm ci --ignore-scripts'))).toBeGreaterThan(verify);
    for (const step of steps) expect(step.run ?? '').not.toContain('$' + '{{');
    if (process.platform === 'linux') {
      for (const [TAG, status] of [['v1.2.3', 0], ['invalid', 1]] as const) {
        const result = spawnSync('bash', ['-ec', steps[0]!.run!], { env: { TAG }, timeout: 3000 });
        expect(result.status).toBe(status);
      }
    }
  });
});
