// Event bus: monotonic ids, 1000-event ring buffer, SSE client registry.
import type { ServerResponse } from 'node:http';
import {
  encodeSse,
  matchesFilter,
  PROTOCOL_VERSION,
} from '../shared/protocol.ts';
import type { ChangeEvent, ChangeKind } from '../shared/protocol.ts';

export const RING_SIZE = 1000;
export const HEARTBEAT_MS = 15000;

export interface Client {
  res: ServerResponse;
  filter: string | null;
  timer: ReturnType<typeof setInterval>;
}

export interface Bus {
  publish(kind: ChangeKind, path: string, size: number | null): ChangeEvent;
  lastId(): number;
  clientCount(): number;
  /** Writes the SSE headers, hello event, replay and registers the client for live events. */
  openStream(res: ServerResponse, filter: string | null, lastEventId: number): void;
  closeAll(): void;
}

export function createBus(): Bus {
  let nextId = 1;
  const ring: ChangeEvent[] = [];
  const clients = new Set<Client>();

  function removeClient(client: Client): void {
    clearInterval(client.timer);
    clients.delete(client);
  }

  function safeWrite(res: ServerResponse, chunk: string): void {
    try {
      res.write(chunk);
    } catch {
      // connection already gone; the 'close' handler removes the client
    }
  }

  return {
    publish(kind, path, size) {
      const ev: ChangeEvent = {
        id: nextId++,
        kind,
        path,
        size,
        at: new Date().toISOString(),
      };
      ring.push(ev);
      if (ring.length > RING_SIZE) ring.shift();
      const frame = encodeSse(ev);
      for (const client of clients) {
        if (matchesFilter(ev.path, client.filter)) safeWrite(client.res, frame);
      }
      return ev;
    },

    lastId() {
      return nextId - 1;
    },

    clientCount() {
      return clients.size;
    },

    openStream(res, filter, lastEventId) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      // No await between replay and registration, so no event is lost or duplicated.
      safeWrite(res, `event: hello\ndata: ${JSON.stringify({ version: PROTOCOL_VERSION, lastEventId: nextId - 1 })}\n\n`);
      for (const ev of ring) {
        if (ev.id > lastEventId && matchesFilter(ev.path, filter)) safeWrite(res, encodeSse(ev));
      }
      const timer = setInterval(() => safeWrite(res, ': ping\n\n'), HEARTBEAT_MS);
      const client: Client = { res, filter, timer };
      clients.add(client);
      res.on('close', () => removeClient(client));
      res.on('error', () => removeClient(client));
    },

    closeAll() {
      for (const client of [...clients]) {
        removeClient(client);
        try {
          client.res.end();
        } catch {
          // already ended
        }
      }
    },
  };
}
