import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';

import { slugify } from '../src/intake/scaffold.js';
import { ResearchYamlSchema } from '../src/intake/schema.js';
import { stripHtmlTags, removeHtmlElements } from '../src/util/html-text.js';
import { chunkRawText } from '../src/sources/excerpts/chunk.js';
import { parseUrlsFileText, dedupeAndValidate } from '../src/sources/url-input.js';
import { isPrivateOrLoopbackAddress } from '../src/sources/url-safety.js';
import { classifySourceType } from '../src/sources/source-type-classifier.js';
import { normalizeOllamaHost } from '../src/sources/extractors/ollama-intern.js';
import { ClaimSchema } from '../src/claims/schema.js';
import { FetchReceiptSchema, SourceCardSchema } from '../src/sources/schema.js';

describe('property-based fuzzing (fast-check)', () => {
  it('slugify produces bounded, dash-trimmed ASCII slugs for arbitrary strings', () => {
    fc.assert(
      fc.property(fc.string(), (input) => {
        const out = slugify(input);
        expect(out.length).toBeGreaterThanOrEqual(1);
        expect(out.length).toBeLessThanOrEqual(60);
        expect(out).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      }),
      { numRuns: 300 },
    );
  });

  it('slugify stays fast and dash-trimmed on adversarial dash-heavy strings', () => {
    const dashHeavyArb = fc
      .array(fc.constantFrom('-', 'a', '0', ' ', '\u0301', '!'), { minLength: 0, maxLength: 500 })
      .map((parts) => parts.join(''));

    fc.assert(
      fc.property(dashHeavyArb, (input) => {
        const out = slugify(input);
        expect(out.startsWith('-')).toBe(false);
        expect(out.endsWith('-')).toBe(false);
        expect(out).not.toContain('--');
        expect(out.length).toBeLessThanOrEqual(60);
      }),
      { numRuns: 300 },
    );
  });

  it('stripHtmlTags and removeHtmlElements never throw on arbitrary HTML fragments', () => {
    const htmlFragArb = fc
      .array(
        fc.constantFrom('<', '>', '</', '<script>', '</script>', '<style>', '</style>', '<p>', '</p>', 'text', '&amp;', ' '),
        { minLength: 0, maxLength: 100 },
      )
      .map((parts) => parts.join(''));

    fc.assert(
      fc.property(htmlFragArb, (raw) => {
        const noScripts = removeHtmlElements(raw, ['script', 'style']);
        const stripped = stripHtmlTags(noScripts);
        expect(typeof stripped).toBe('string');
      }),
      { numRuns: 300 },
    );
  });

  it('chunkRawText keeps draft invariants and exact cleaned slices', () => {
    const textArb = fc.oneof(
      fc.string({ maxLength: 1500 }),
      fc
        .array(
          fc.constantFrom('<p>', '</p>', '<div>', '<br/>', '<script>x</script>', 'Sentence one. ', 'Another sentence! ', 'word ', '\n\n'),
          { minLength: 1, maxLength: 80 },
        )
        .map((parts) => parts.join('')),
    );

    fc.assert(
      fc.property(textArb, (raw) => {
        const { cleaned, drafts } = chunkRawText(raw);
        expect(typeof cleaned).toBe('string');
        for (const d of drafts) {
          expect(d.text.length).toBeGreaterThanOrEqual(30);
          expect(d.text.length).toBeLessThanOrEqual(800);
          expect(d.char_start).toBeGreaterThanOrEqual(0);
          expect(d.char_end).toBeGreaterThanOrEqual(d.char_start);
          expect(d.char_end).toBeLessThanOrEqual(cleaned.length);
          expect(cleaned.slice(d.char_start, d.char_end)).toBe(d.text);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('parseUrlsFileText strips comments/blanks and trims all entries', () => {
    fc.assert(
      fc.property(fc.array(fc.string(), { maxLength: 50 }), (lines) => {
        const text = lines.join('\n');
        const parsed = parseUrlsFileText(text);
        for (const entry of parsed) {
          expect(entry.length).toBeGreaterThan(0);
          expect(entry.startsWith('#')).toBe(false);
          expect(entry).toBe(entry.trim());
        }
      }),
      { numRuns: 200 },
    );
  });

  it('dedupeAndValidate partitions URLs cleanly and yields unique canonical http(s) URLs', () => {
    const urlCandidateArb = fc.oneof(
      fc.webUrl(),
      fc.string(),
      fc.constantFrom(
        'https://EXAMPLE.COM:443/a#frag',
        'https://example.com/a',
        'http://example.com:80/b#top',
        'ftp://example.com/c',
        'javascript:alert(1)',
      ),
    );

    fc.assert(
      fc.property(fc.array(urlCandidateArb, { maxLength: 30 }), (candidates) => {
        const { valid, invalid } = dedupeAndValidate(candidates);
        expect(new Set(valid).size).toBe(valid.length);
        expect(valid.length + invalid.length).toBeLessThanOrEqual(candidates.length);
        for (const v of valid) {
          const parsed = new URL(v);
          expect(['http:', 'https:']).toContain(parsed.protocol);
          expect(parsed.hash).toBe('');
        }
      }),
      { numRuns: 200 },
    );
  });

  it('isPrivateOrLoopbackAddress always flags RFC1918, loopback, link-local, and 0/8 IPv4', () => {
    const octet = fc.integer({ min: 0, max: 255 });
    fc.assert(
      fc.property(octet, octet, octet, (b, c, d) => {
        expect(isPrivateOrLoopbackAddress(`127.${b}.${c}.${d}`)).toBe(true);
        expect(isPrivateOrLoopbackAddress(`10.${b}.${c}.${d}`)).toBe(true);
        expect(isPrivateOrLoopbackAddress(`0.${b}.${c}.${d}`)).toBe(true);
        expect(isPrivateOrLoopbackAddress(`192.168.${c}.${d}`)).toBe(true);
        expect(isPrivateOrLoopbackAddress(`169.254.${c}.${d}`)).toBe(true);
      }),
      { numRuns: 200 },
    );

    fc.assert(
      fc.property(fc.integer({ min: 16, max: 31 }), octet, octet, (b, c, d) => {
        expect(isPrivateOrLoopbackAddress(`172.${b}.${c}.${d}`)).toBe(true);
      }),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(fc.string(), (arbitrary) => {
        expect(typeof isPrivateOrLoopbackAddress(arbitrary)).toBe('boolean');
      }),
      { numRuns: 200 },
    );
  });

  it('classifySourceType never throws and returns valid precedence levels', () => {
    fc.assert(
      fc.property(fc.oneof(fc.webUrl(), fc.string()), (url) => {
        const res = classifySourceType({ url });
        expect(['primary', 'docs', 'forum', 'secondary', 'unknown']).toContain(res.source_type);
        expect([2, 3, 4, 5, 6]).toContain(res.precedence_level);
        expect(typeof res.rule_hint).toBe('string');
      }),
      { numRuns: 200 },
    );
  });

  it('normalizeOllamaHost never throws and strips trailing slashes', () => {
    fc.assert(
      fc.property(fc.string(), (host) => {
        const out = normalizeOllamaHost(host);
        expect(typeof out).toBe('string');
        expect(out.endsWith('/')).toBe(false);
        expect(/^https?:\/\//i.test(out)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it('Zod schemas fail safely on arbitrary JSON inputs without throwing', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (val) => {
        expect(() => ResearchYamlSchema.safeParse(val)).not.toThrow();
        expect(() => ClaimSchema.safeParse(val)).not.toThrow();
        expect(() => FetchReceiptSchema.safeParse(val)).not.toThrow();
        expect(() => SourceCardSchema.safeParse(val)).not.toThrow();
      }),
      { numRuns: 200 },
    );
  });
});
