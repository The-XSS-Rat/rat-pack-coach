// Recursive directory scan: relative path -> { size, mtime } for regular files.
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isIgnored } from '../shared/protocol.ts';

export interface Entry {
  size: number;
  mtimeMs: number;
}

/** Scan `root` (or the subtree `root/base`) and return relPath -> entry for files. Ignored paths are skipped. */
export async function scanDir(root: string, base: string = ''): Promise<Map<string, Entry>> {
  const out = new Map<string, Entry>();
  await walk(root, base, out);
  return out;
}

async function walk(root: string, base: string, out: Map<string, Entry>): Promise<void> {
  const absDir = base ? join(root, base) : root;
  let dirents;
  try {
    dirents = await readdir(absDir, { withFileTypes: true });
  } catch {
    return; // vanished or unreadable: treat as empty
  }
  for (const d of dirents) {
    const rel = base ? `${base}/${d.name}` : d.name;
    if (isIgnored(rel)) continue;
    if (d.isDirectory()) {
      await walk(root, rel, out);
    } else if (d.isFile()) {
      try {
        const st = await stat(join(root, rel));
        if (st.isFile()) out.set(rel, { size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // raced with a delete
      }
    }
  }
}
