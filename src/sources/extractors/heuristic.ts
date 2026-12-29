import { readHtml } from '../html.js';
import { URL } from 'node:url';

import type {
  Extractor,
  ExtractionInput,
  ExtractionResult,
  Relevance,
  SourceType,
} from '../types.js';

// Exact match or a true subdomain: 'fakearxiv.org' must not pass for 'arxiv.org'.
function hostIs(host: string, domain: string): boolean {
  return host === domain || host.endsWith('.' + domain);
}

function deriveSourceType(rawUrl: string, finalUrl: string | null): SourceType {
  const u = finalUrl ?? rawUrl;
  let host: string;
  try {
    host = new URL(u).hostname.toLowerCase();
  } catch {
    return 'unknown';
  }
  if (host.startsWith('docs.') || host.endsWith('.readthedocs.io')) return 'docs';
  if (host === 'github.com' && /\/(issues|pull|discussions)\//.test(u)) return 'forum';
  if (hostIs(host, 'news.ycombinator.com') || hostIs(host, 'reddit.com') || hostIs(host, 'stackoverflow.com'))
    return 'forum';
  if (hostIs(host, 'arxiv.org') || hostIs(host, 'semanticscholar.org')) return 'primary';
  if (hostIs(host, 'paperswithcode.com')) return 'benchmark';
  if (hostIs(host, 'anthropic.com') || hostIs(host, 'openai.com') || hostIs(host, 'claude.com'))
    return 'primary';
  return 'secondary';
}

function clean(text: string | undefined | null): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

export class HeuristicExtractor implements Extractor {
  readonly name = 'heuristic' as const;

  async available(): Promise<boolean> {
    return true;
  }

  async extract(input: ExtractionInput): Promise<ExtractionResult> {
    if (!input.rawText) {
      return { ok: false, error: 'No raw text available for extraction' };
    }
    const isHtml = (input.contentType ?? '').includes('text/html') || /<html/i.test(input.rawText);

    if (!isHtml) {
      const title = clean(input.rawText.split(/\r?\n/, 1)[0] || '').slice(0, 200);
      const asserts = title || clean(input.rawText).slice(0, 240);
      const keyPoints = clean(input.rawText)
        .split(/(?<=[.!?])\s+/)
        .slice(0, 3)
        .map((s) => clean(s))
        .filter((s) => s.length > 0);
      return {
        ok: true,
        publisher: null,
        published_at: null,
        title: title || '(untitled)',
        source_type: deriveSourceType(input.url, input.finalUrl),
        relevance: 'unknown',
        key_points: keyPoints,
        limitations: [],
        asserts: asserts || '(empty)',
        scope: null,
        not: null,
      };
    }

    const html = readHtml(input.rawText, true);
    const title =
      clean(html.meta.get('og:title')) ||
      clean(html.meta.get('twitter:title')) ||
      clean(html.title) ||
      clean(html.heading) ||
      '(untitled)';

    const description =
      clean(html.meta.get('og:description')) ||
      clean(html.meta.get('description')) ||
      '';

    let publisher: string | null =
      clean(html.meta.get('og:site_name')) || null;
    if (!publisher) {
      try {
        publisher = new URL(input.finalUrl ?? input.url).hostname;
      } catch {
        publisher = null;
      }
    }

    let publishedAt: string | null =
      clean(html.meta.get('article:published_time')) ||
      clean(html.meta.get('date')) ||
      clean(html.date) ||
      null;
    if (publishedAt === '') publishedAt = null;

    const paragraphs = html.paragraphs.map(clean).filter(t => t.length > 40);

    const keyPoints = paragraphs.slice(0, 5);
    const asserts = description || paragraphs[0] || title;

    return {
      ok: true,
      publisher,
      published_at: publishedAt,
      title,
      source_type: deriveSourceType(input.url, input.finalUrl),
      relevance: 'unknown' as Relevance,
      key_points: keyPoints,
      limitations: [],
      asserts: asserts.slice(0, 600),
      scope: null,
      not: null,
    };
  }
}
