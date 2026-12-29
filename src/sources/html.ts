import { parse, serializeOuter, type DefaultTreeAdapterTypes as Tree } from 'parse5';

// Iterate in document order without recursing through arbitrary nesting.
function* walk(root: Tree.Node, skip: Set<string>) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    yield node;
    if ('tagName' in node && skip.has(node.tagName)) continue;
    if ('childNodes' in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
    }
  }
}

export function readHtml(input: string, article = false) {
  const root = parse(input);
  const skip = new Set(['script', 'style']);
  if (article) for (const tag of ['noscript', 'nav', 'header', 'footer']) skip.add(tag);
  const first = new Map<string, Tree.Element>();
  const meta = new Map<string, string>();
  let date: string | undefined;
  let scriptBytes = 0;
  for (const node of walk(root, skip)) {
    if (!('tagName' in node)) continue;
    const tag = node.tagName;
    if (!first.has(tag)) first.set(tag, node);
    if (tag === 'script' || tag === 'style') scriptBytes += serializeOuter(node).length;
    if (tag !== 'meta' && tag !== 'time') continue;
    const attrs = new Map(node.attrs.map(a => [a.name, a.value]));
    if (tag === 'time') date ??= attrs.get('datetime');
    else for (const key of ['property', 'name']) {
      const field = attrs.get(key);
      if (field && !meta.has(field)) meta.set(field, attrs.get('content') ?? '');
    }
  }
  function text(node: Tree.Node | undefined) {
    if (!node) return '';
    const parts: string[] = [];
    for (const child of walk(node, skip)) if ('value' in child) parts.push(child.value);
    return parts.join('');
  }
  const body = first.get('body');
  const paragraphs: string[] = [];
  if (article) {
    for (const node of walk(first.get('article') ?? first.get('main') ?? body ?? root, skip)) {
      if ('tagName' in node && node.tagName === 'p') paragraphs.push(text(node));
    }
  }
  return { meta, date, scriptBytes, paragraphs, title: text(first.get('title')),
    heading: text(first.get('h1')), body: text(body), rootText: () => text(root) };
}
