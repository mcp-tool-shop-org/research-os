/**
 * Automated drift-prevention tests for:
 *   - 6df92cc0: Handbook YAML & JSON config examples pass strict runtime Zod schemas
 *   - b6915802: Documented `research-os` commands match live Commander tree,
 *               reference.md documents all registered leaf commands and env vars
 *   - 5eae0a36: recovery.md documents `reason` and all 14 FreezeReasonCode values
 *   - fd9944fd: package.json runtime deps (no @types/*), engines.node >= 22.12,
 *               and ci.yml matrix covers release.yml Node version
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse as yamlParse } from 'yaml';
import type { Command } from 'commander';

import { program } from '../src/cli.js';
import { AuditConfigSchema } from '../src/intake/schema.js';
import { SourceCardOverrideSchema } from '../src/sources/source-card-overrides-schema.js';
import { FreezeReasonCodeSchema } from '../src/freeze/schema.js';

const REPO_ROOT = join(__dirname, '..');

function extractFencedBlocks(markdown: string): Array<{ lang: string; content: string }> {
  const blocks: Array<{ lang: string; content: string }> = [];
  const re = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    blocks.push({ lang: (m[1] ?? '').trim().toLowerCase(), content: m[2] ?? '' });
  }
  return blocks;
}

function collectLeafCommands(cmd: Command, prefix: string[] = []): string[] {
  const sub = cmd.commands;
  if (sub.length === 0) {
    return prefix.length > 0 ? [prefix.join(' ')] : [];
  }
  const out: string[] = [];
  for (const child of sub) {
    out.push(...collectLeafCommands(child, [...prefix, child.name()]));
  }
  return out;
}

function findCommand(root: Command, tokens: string[]): { cmd: Command; consumed: number } | null {
  let current: Command = root;
  let consumed = 0;
  for (const tok of tokens) {
    if (tok.startsWith('-') || tok.startsWith('<') || tok.startsWith('[')) break;
    const next = current.commands.find(
      (c) => c.name() === tok || c.aliases().includes(tok),
    );
    if (!next) break;
    current = next;
    consumed += 1;
  }
  return consumed > 0 ? { cmd: current, consumed } : null;
}

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const s = statSync(full);
    if (s.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('6df92cc0 — handbook config snippets pass strict Zod validation', () => {
  const auditDocPath = join(
    REPO_ROOT,
    'site/src/content/docs/handbook/source-card-audit.md',
  );

  it('validates the audit.severity_thresholds YAML block against AuditConfigSchema', () => {
    const md = readFileSync(auditDocPath, 'utf8');
    const yamlBlocks = extractFencedBlocks(md).filter(
      (b) => b.lang === 'yaml' || b.lang === 'yml',
    );
    expect(yamlBlocks.length).toBeGreaterThanOrEqual(1);

    for (const block of yamlBlocks) {
      const parsed = yamlParse(block.content) as { audit?: unknown };
      expect(parsed).toBeTruthy();
      expect(parsed.audit).toBeDefined();
      const result = AuditConfigSchema.safeParse(parsed.audit);
      if (!result.success) {
        throw new Error(
          `Handbook YAML block failed strict AuditConfigSchema:\n${JSON.stringify(result.error.issues, null, 2)}`,
        );
      }
    }
  });

  it('validates every JSON override snippet (object and array) against SourceCardOverrideSchema', () => {
    const md = readFileSync(auditDocPath, 'utf8');
    const jsonBlocks = extractFencedBlocks(md).filter((b) => b.lang === 'json');
    expect(jsonBlocks.length).toBeGreaterThanOrEqual(5);

    let validatedEntries = 0;
    for (const block of jsonBlocks) {
      const parsed: unknown = JSON.parse(block.content);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        const res = SourceCardOverrideSchema.safeParse(item);
        if (!res.success) {
          throw new Error(
            `Handbook JSON override snippet failed SourceCardOverrideSchema:\n${JSON.stringify(item, null, 2)}\n${JSON.stringify(res.error.issues, null, 2)}`,
          );
        }
        validatedEntries += 1;
      }
    }
    expect(validatedEntries).toBeGreaterThanOrEqual(6);
  });
});

describe('b6915802 — CLI docs and help parity against live Commander tree', () => {
  const referencePath = join(REPO_ROOT, 'site/src/content/docs/handbook/reference.md');

  it('review --help names review-promote (not "review promote")', () => {
    const reviewCmd = program.commands.find((c) => c.name() === 'review');
    expect(reviewCmd).toBeDefined();
    const helpText = reviewCmd!.helpInformation();
    expect(helpText).toContain('review-promote');
    expect(helpText).not.toContain("'review promote'");
  });

  it('reference.md documents all registered leaf commands', () => {
    const refMd = readFileSync(referencePath, 'utf8');
    const leaves = collectLeafCommands(program);
    expect(leaves.length).toBeGreaterThanOrEqual(32);

    const missing = leaves.filter((leaf) => !refMd.includes(`research-os ${leaf}`));
    expect(missing).toEqual([]);
  });

  it('reference.md documents all OLLAMA_* and RESEARCH_OS_* env vars read in src/', () => {
    const refMd = readFileSync(referencePath, 'utf8');
    const srcFiles = walkTsFiles(join(REPO_ROOT, 'src'));
    const envVars = new Set<string>();
    const re = /\b((?:OLLAMA|RESEARCH_OS)_[A-Z0-9_]+)\b/g;
    for (const f of srcFiles) {
      const content = readFileSync(f, 'utf8');
      if (!content.includes('process.env') && !content.includes('OLLAMA_INTERN_MCP_BIN')) continue;
      for (const line of content.split(/\r?\n/)) {
        if (!line.includes('process.env') && !line.includes('env.OLLAMA_INTERN_MCP_BIN')) continue;
        let m: RegExpExecArray | null;
        while ((m = re.exec(line)) !== null) {
          envVars.add(m[1]!);
        }
      }
    }
    expect(envVars.size).toBeGreaterThanOrEqual(13);
    const missing = Array.from(envVars).filter((v) => !refMd.includes(v));
    expect(missing).toEqual([]);
  });

  it('key documented CLI invocations across README, handbook, and site-config use valid subcommands and flags', () => {
    const filesToCheck = [
      join(REPO_ROOT, 'README.md'),
      join(REPO_ROOT, 'site/src/site-config.ts'),
      join(REPO_ROOT, 'site/src/content/docs/handbook/getting-started.md'),
      join(REPO_ROOT, 'site/src/content/docs/handbook/reference.md'),
      join(REPO_ROOT, 'site/src/content/docs/handbook/operator-playbook.md'),
    ];

    const failures: string[] = [];
    for (const file of filesToCheck) {
      const raw = readFileSync(file, 'utf8');
      // Join shell line-continuations (`\` at EOL) before scanning command lines
      const joined = raw.replace(/\\\r?\n\s*/g, ' ');
      const lines = joined.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        // Match fenced shell invocations or site-config strings starting with research-os
        const m = /^\s*(?:[A-Z0-9_]+=\S+\s+)*research-os\s+(.+)$/.exec(line);
        if (!m) continue;
        const rest = m[1]!.replace(/\s+#.*$/, '').trim();
        if (!rest || rest.startsWith('--version') || rest.startsWith('--help')) continue;
        const tokens = rest.split(/\s+/);
        const found = findCommand(program, tokens);
        if (!found) {
          failures.push(`${file}:${i + 1} unknown command: research-os ${rest}`);
          continue;
        }
        const { cmd, consumed } = found;
        // Validate every --long-flag on the line is registered on cmd
        const knownFlags = new Set<string>();
        for (const opt of cmd.options) {
          if (opt.long) knownFlags.add(opt.long);
          if (opt.short) knownFlags.add(opt.short);
        }
        knownFlags.add('--help');
        knownFlags.add('-h');
        for (const tok of tokens.slice(consumed)) {
          const clean = tok.replace(/^\[|\]$/g, '').replace(/[.,;`'"]+$/, '');
          if (clean.startsWith('--') && /^--[a-z0-9-]+$/.test(clean)) {
            if (!knownFlags.has(clean)) {
              failures.push(
                `${file}:${i + 1} unknown flag ${clean} for "research-os ${tokens.slice(0, consumed).join(' ')}"`,
              );
            }
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('recovery.md names the refusal field `reason` and documents all FreezeReasonCode values', () => {
    const md = readFileSync(
      join(REPO_ROOT, 'site/src/content/docs/handbook/recovery.md'),
      'utf8',
    );
    expect(md).not.toContain('`reason_message`');
    for (const code of FreezeReasonCodeSchema.options) {
      expect(md).toContain(code);
    }
  });
});

describe('fd9944fd — manifest, dependency, and CI Node-matrix hygiene', () => {
  it('places no @types/* packages in runtime dependencies and declares engines.node >= 22.12', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      engines?: { node?: string };
      scripts?: Record<string, string>;
    };
    const runtimeDeps = Object.keys(pkg.dependencies ?? {});
    const runtimeTypes = runtimeDeps.filter((d) => d.startsWith('@types/'));
    expect(runtimeTypes).toEqual([]);
    expect(pkg.devDependencies?.['@types/better-sqlite3']).toBeDefined();
    expect(pkg.engines?.node).toBe('>=22.12');
    expect(pkg.scripts?.pretest).toContain('build');
  });

  it('tests the release.yml Node version inside ci.yml and does not ignore handbook markdown on push', () => {
    const ciText = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    const releaseText = readFileSync(
      join(REPO_ROOT, '.github/workflows/release.yml'),
      'utf8',
    );
    const releaseNodeMatch = /node-version:\s*["']?(\d+)["']?/.exec(releaseText);
    expect(releaseNodeMatch).not.toBeNull();
    const releaseMajor = Number(releaseNodeMatch![1]);

    const ciMatrixMatch = /node-version:\s*\[([^\]]+)\]/.exec(ciText);
    expect(ciMatrixMatch).not.toBeNull();
    const ciMajors = ciMatrixMatch![1]!
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n));
    expect(ciMajors).toContain(22);
    expect(ciMajors).toContain(releaseMajor);

    // Handbook markdown changes must not be skipped on push to main
    expect(ciText).not.toContain("'**/*.md'");
    expect(existsSync(join(REPO_ROOT, '.github/workflows/codeql.yml'))).toBe(false);
  });

  it('every bare non-node package import in src/ is declared in dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    const declared = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
    ]);

    const srcFiles = walkTsFiles(join(REPO_ROOT, 'src'));
    const undeclared: string[] = [];
    const importRe = /^(?:import|export)\s+(?:type\s+)?(?:[^'"`;]+\s+from\s+)?['"]([^'"]+)['"]/gm;
    const dynamicImportRe = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
    for (const f of srcFiles) {
      // Strip block and line comments so prose containing "import ... from '...'" is ignored
      const text = readFileSync(f, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      for (const re of [importRe, dynamicImportRe]) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text)) !== null) {
          const spec = m[1] ?? '';
          if (!spec || spec.startsWith('.') || spec.startsWith('node:')) continue;
          const pkgName = spec.startsWith('@')
            ? spec.split('/').slice(0, 2).join('/')
            : spec.split('/')[0]!;
          if (!declared.has(pkgName)) {
            undeclared.push(`${f}: ${pkgName}`);
          }
        }
      }
    }
    expect(undeclared).toEqual([]);
  });
});
