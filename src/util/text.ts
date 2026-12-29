/**
 * Shared pure text utilities used across pipeline stages (4ddc7d84).
 */
export function asTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function countWords(text: string): number {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (trimmed.length === 0) return 0;
  return trimmed.split(' ').length;
}
