import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function hexLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const n = Number.parseInt(clean, 16);
  const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = hexLuminance(fg);
  const l2 = hexLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractFocusBrd(css: string, selector: string): string {
  const idx = css.indexOf(selector);
  expect(idx, `selector not found: ${selector}`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', idx);
  const close = css.indexOf('}', open);
  const block = css.slice(open + 1, close);
  const match = /--ec-focusBrd\s*:\s*(#[0-9a-fA-F]{6})\s*;/.exec(block);
  expect(match, `missing --ec-focusBrd hex in ${selector}`).not.toBeNull();
  return match![1]!;
}

describe('site Expressive Code keyboard focus ring contrast (WCAG 2.2 SC 1.4.11 & 2.4.7)', () => {
  const css = readFileSync(join(ROOT, 'site', 'src', 'styles', 'starlight-custom.css'), 'utf8');

  it('overrides --ec-focusBrd with >= 3.0:1 contrast in dark mode', () => {
    const darkRoot = extractFocusBrd(css, ':root:not([data-theme="light"]) {');
    const darkEc = extractFocusBrd(css, 'html:root:not([data-theme="light"]) .expressive-code:not([data-theme="light"])');
    expect(darkRoot).toBe(darkEc);
    // Against Starlight Expressive Code Night Owl dark (#011627) and dark page surface (#09090b)
    expect(contrastRatio(darkEc, '#011627')).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio(darkEc, '#09090b')).toBeGreaterThanOrEqual(3.0);
  });

  it('overrides --ec-focusBrd with >= 3.0:1 contrast in light mode', () => {
    const lightRoot = extractFocusBrd(css, ':root[data-theme="light"] {');
    const lightEc = extractFocusBrd(css, 'html:root[data-theme="light"] .expressive-code:not([data-theme="dark"])');
    expect(lightRoot).toBe(lightEc);
    // Against Starlight Expressive Code Night Owl light (#fbfbfb) and white surface (#ffffff)
    expect(contrastRatio(lightEc, '#fbfbfb')).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio(lightEc, '#ffffff')).toBeGreaterThanOrEqual(3.0);
  });

  it('applies visible focus-visible outline using --ec-focusBrd on Expressive Code pre elements', () => {
    expect(css).toContain('.expressive-code pre:focus-visible');
    expect(css).toContain('outline: 3px solid var(--ec-focusBrd);');
  });
});
