/**
 * Deterministic bounded-concurrency async worker pool (zero external deps).
 * Results are always returned in exact input index order regardless of
 * worker completion timing.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const results = new Array<R>(items.length);
  if (limit === 1) {
    for (let i = 0; i < items.length; i += 1) {
      results[i] = await worker(items[i]!, i);
    }
    return results;
  }

  let cursor = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Parse a positive integer concurrency setting from config or env var,
 * clamping invalid/out-of-range values to safe defaults.
 */
export function resolveBoundedConcurrency(
  explicit: number | undefined,
  envValue: string | undefined,
  defaultValue: number,
  min = 1,
  max = 16,
): number {
  const clamp = (n: number): number => Math.max(min, Math.min(max, Math.floor(n)));
  if (typeof explicit === 'number' && Number.isInteger(explicit) && explicit >= min) {
    return clamp(explicit);
  }
  if (typeof envValue === 'string' && /^\d+$/.test(envValue.trim())) {
    const parsed = Number.parseInt(envValue.trim(), 10);
    if (parsed >= min) return clamp(parsed);
  }
  return clamp(defaultValue);
}
