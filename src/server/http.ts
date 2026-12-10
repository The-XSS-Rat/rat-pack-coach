// HTTP request handler: static web client, JSON API, and the SSE stream.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { PROTOCOL_VERSION } from '../shared/protocol.ts';
import type { FileEntry, HealthResponse, SnapshotResponse } from '../shared/protocol.ts';
import type { Bus } from './events.ts';
import type { Entry } from './scan.ts';

export interface HandlerContext {
  root: string;
  index: Map<string, Entry>;
  bus: Bus;
  startedAt: number;
  webDir: string;
}

// Fixed allow-list: only these files are ever read from disk, so no URL path reaches the filesystem.
const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function serveStatic(res: ServerResponse, webDir: string, file: string, type: string): Promise<void> {
  let body: Buffer;
  try {
    body = await readFile(join(webDir, file));
  } catch {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length });
  res.end(body);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function createHandler(ctx: HandlerContext): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async function handle(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method !== 'GET') {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      const staticRoute = STATIC[url.pathname];
      if (staticRoute) {
        await serveStatic(res, ctx.webDir, staticRoute.file, staticRoute.type);
        return;
      }
      if (url.pathname === '/api/health') {
        const body: HealthResponse = {
          ok: true,
          version: PROTOCOL_VERSION,
          clients: ctx.bus.clientCount(),
          uptimeSec: Math.floor((Date.now() - ctx.startedAt) / 1000),
        };
        sendJson(res, 200, body);
        return;
      }
      if (url.pathname === '/api/snapshot') {
        const files: FileEntry[] = [...ctx.index.entries()]
          .map(([path, e]) => ({ path, size: e.size, mtime: new Date(e.mtimeMs).toISOString() }))
          .sort((a, b) => compareStrings(a.path, b.path));
        const body: SnapshotResponse = {
          root: basename(ctx.root),
          files,
          lastEventId: ctx.bus.lastId(),
        };
        sendJson(res, 200, body);
        return;
      }
      if (url.pathname === '/api/events') {
        const filter = url.searchParams.get('filter');
        const raw = req.headers['last-event-id'];
        const parsed = Number.parseInt(typeof raw === 'string' ? raw : '0', 10);
        const lastEventId = Number.isFinite(parsed) ? parsed : 0;
        ctx.bus.openStream(res, filter, lastEventId);
        return;
      }
      sendJson(res, 404, { error: 'not found' });
    } catch {
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
      else res.end();
    }
  };
}
