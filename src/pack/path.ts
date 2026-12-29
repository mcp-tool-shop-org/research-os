import { lstatSync } from 'node:fs';
import { join } from 'node:path';

/** Resolve portable pack-relative paths without traversing links. */
export function packPathFor(root: string, name: string): string {
  const parts = name.split(/[\\/]/);
  let current = root;
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[:\0]|[. ]$/.test(part)) {
      throw new Error('Invalid pack path');
    }
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat && !stat.isFile() && !stat.isDirectory()) throw new Error('Unsupported pack entry');
  }
  return current;
}
