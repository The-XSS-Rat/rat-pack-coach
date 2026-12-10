// Shared wire contract between the driftwatch server and its clients.
// Erasable TypeScript only (Node runs it with built-in type stripping):
// no enums, no namespaces, no parameter properties.

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 4747;
export const DEFAULT_HOST = '127.0.0.1';

export type ChangeKind = 'created' | 'modified' | 'deleted';

/** One file-system change, as sent to clients. */
export interface ChangeEvent {
  /** Monotonic id, starts at 1 per server run. Used as the SSE `id:` field. */
  id: number;
  kind: ChangeKind;
  /** Path relative to the watched root, always with forward slashes, no leading "./". */
  path: string;
  /** Size in bytes after the change; null when deleted. */
  size: number | null;
  /** ISO-8601 timestamp when the server observed the change. */
  at: string;
}

/** Entry in GET /api/snapshot. */
export interface FileEntry {
  path: string;
  size: number;
  /** mtime as ISO-8601. */
  mtime: string;
}

export interface SnapshotResponse {
  root: string;          // basename of the watched folder only, never the absolute path
  files: FileEntry[];    // sorted by path
  lastEventId: number;   // id of the newest event so far (0 if none)
}

export interface HealthResponse {
  ok: true;
  version: number;       // PROTOCOL_VERSION
  clients: number;       // currently connected SSE clients
  uptimeSec: number;
}

/*
 HTTP API (server):
   GET /                  -> web client (web/index.html), plus /app.js and /style.css
   GET /api/health        -> HealthResponse
   GET /api/snapshot      -> SnapshotResponse
   GET /api/events        -> text/event-stream
        query ?filter=<glob>   optional; simple glob: `*` = any chars except "/", `**` = any chars, `?` = one char
        header Last-Event-ID   optional; server replays buffered events with id > that value (ring buffer, 1000 events)
        each event:  "id: <id>\nevent: change\ndata: <ChangeEvent JSON>\n\n"
        heartbeat:   ": ping\n\n" every 15s
        on connect:  "event: hello\ndata: {\"version\":1,\"lastEventId\":N}\n\n"
   Anything else -> 404 JSON {"error":"not found"}
 Ignored paths: anything under .git/ or node_modules/, and .DS_Store files.
 Bind to 127.0.0.1 by default.
*/

/** Convert the simple glob described above to a RegExp anchored at both ends. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; }
      else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}

export function matchesFilter(path: string, filter: string | null | undefined): boolean {
  if (!filter) return true;
  return globToRegExp(filter).test(path);
}

/** Encode one change as an SSE frame. */
export function encodeSse(ev: ChangeEvent): string {
  return `id: ${ev.id}\nevent: change\ndata: ${JSON.stringify(ev)}\n\n`;
}

export function isIgnored(relPath: string): boolean {
  const parts = relPath.split('/');
  return parts.includes('.git') || parts.includes('node_modules') || parts[parts.length - 1] === '.DS_Store';
}
