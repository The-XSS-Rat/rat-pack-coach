// File watcher: fs.watch(recursive) with a 500ms polling fallback, 50ms per-path debounce,
// and stat-based classification of created / modified / deleted.
import { watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { join } from 'node:path';
import { isIgnored } from '../shared/protocol.ts';
import { scanDir } from './scan.ts';
import type { Entry } from './scan.ts';
import type { Bus } from './events.ts';

export const DEBOUNCE_MS = 50;
export const POLL_MS = 500;

export interface Watcher {
  /** Initial scan fills the index (no events), then watching begins. */
  start(): Promise<void>;
  close(): void;
  mode(): 'recursive' | 'polling';
}

/**
 * `index` is the shared path -> entry map; it is owned and mutated by the watcher only.
 * Key '' in the internal queue means "rescan the whole root".
 */
export function createWatcher(root: string, index: Map<string, Entry>, bus: Bus): Watcher {
  let closed = false;
  let ready = false;
  let currentMode: 'recursive' | 'polling' = 'recursive';
  const pendingRaw = new Set<string>(); // raw fs events that arrived before the initial scan finished
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let queue: Promise<void> = Promise.resolve();
  let fsWatcher: FSWatcher | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let pollBusy = false;

  function enqueue(job: () => Promise<void>): void {
    queue = queue.then(() => job()).catch(() => undefined);
  }

  // Replace the subtree under `prefix` (null = whole index) with `next`, emitting events for the diff.
  function syncSubtree(prefix: string | null, next: Map<string, Entry>): void {
    const matches = (k: string) => prefix === null || k === prefix || k.startsWith(prefix + '/');
    const keys = [...next.keys()].sort();
    for (const k of keys) {
      const ne = next.get(k) as Entry;
      const cur = index.get(k);
      if (!cur) {
        index.set(k, ne);
        bus.publish('created', k, ne.size);
      } else if (cur.size !== ne.size || cur.mtimeMs !== ne.mtimeMs) {
        index.set(k, ne);
        bus.publish('modified', k, ne.size);
      }
    }
    const gone = [...index.keys()].filter((k) => matches(k) && !next.has(k)).sort();
    for (const k of gone) {
      index.delete(k);
      bus.publish('deleted', k, null);
    }
  }

  async function reconcile(rel: string): Promise<void> {
    if (closed) return;
    if (rel !== '' && isIgnored(rel)) return;
    const prefix = rel === '' ? null : rel;
    const full = rel === '' ? root : join(root, rel);
    let st: Stats | null = null;
    try {
      st = await stat(full);
    } catch {
      st = null;
    }
    if (closed) return;
    if (!st) {
      syncSubtree(prefix, new Map()); // gone: every file at or under rel is deleted
      return;
    }
    if (st.isDirectory()) {
      const next = await scanDir(root, rel);
      if (closed) return;
      syncSubtree(prefix, next); // new directory: its files are created; deleted ones removed
      return;
    }
    if (st.isFile()) {
      const next = new Map<string, Entry>([[rel, { size: st.size, mtimeMs: st.mtimeMs }]]);
      syncSubtree(rel, next);
      return;
    }
    syncSubtree(prefix, new Map()); // symlink or other non-file: treat as absent
  }

  function schedule(rel: string): void {
    if (closed) return;
    if (!ready) {
      pendingRaw.add(rel);
      return;
    }
    const old = timers.get(rel);
    if (old) clearTimeout(old);
    timers.set(
      rel,
      setTimeout(() => {
        timers.delete(rel);
        enqueue(() => reconcile(rel));
      }, DEBOUNCE_MS),
    );
  }

  function onRaw(filename: string | Buffer | null): void {
    if (!filename) {
      schedule('');
      return;
    }
    const rel = String(filename).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    schedule(rel);
  }

  function startPolling(): void {
    if (pollTimer || closed) return;
    currentMode = 'polling';
    pollTimer = setInterval(() => {
      if (pollBusy) return;
      pollBusy = true;
      enqueue(async () => {
        try {
          await reconcile('');
        } finally {
          pollBusy = false;
        }
      });
    }, POLL_MS);
  }

  function switchToPolling(): void {
    if (fsWatcher) {
      try {
        fsWatcher.close();
      } catch {
        // already closed
      }
      fsWatcher = null;
    }
    if (ready) startPolling();
    else currentMode = 'polling';
  }

  return {
    async start() {
      try {
        fsWatcher = watch(root, { recursive: true }, (_event, filename) => onRaw(filename));
        fsWatcher.on('error', () => switchToPolling());
      } catch {
        // recursive watch not available on this platform
        fsWatcher = null;
        currentMode = 'polling';
      }
      const initial = await scanDir(root);
      if (closed) return;
      for (const [k, v] of initial) index.set(k, v);
      ready = true;
      for (const rel of pendingRaw) schedule(rel);
      pendingRaw.clear();
      if (currentMode === 'polling') startPolling();
    },

    close() {
      closed = true;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      if (fsWatcher) {
        try {
          fsWatcher.close();
        } catch {
          // already closed
        }
        fsWatcher = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    },

    mode() {
      return currentMode;
    },
  };
}
