// Server entry: wires the watcher, event bus and HTTP handler together.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createBus } from './events.ts';
import { createHandler } from './http.ts';
import { createWatcher } from './watcher.ts';
import type { Entry } from './scan.ts';

export interface ServerOptions {
  dir: string;
  port: number;
  host: string;
}

export interface RunningServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const root = resolve(opts.dir);
  const st = await stat(root); // throws if missing
  if (!st.isDirectory()) throw new Error(`not a directory: ${opts.dir}`);

  const bus = createBus();
  const index = new Map<string, Entry>();
  const watcher = createWatcher(root, index, bus);
  await watcher.start();

  const handler = createHandler({
    root,
    index,
    bus,
    startedAt: Date.now(),
    webDir: resolve(import.meta.dirname, '../../web'),
  });
  const server = createServer((req, res) => {
    void handler(req, res);
  });

  try {
    await new Promise<void>((ok, fail) => {
      const onError = (err: Error) => fail(err);
      server.once('error', onError);
      server.listen(opts.port, opts.host, () => {
        server.off('error', onError);
        ok();
      });
    });
  } catch (err) {
    watcher.close();
    throw err;
  }

  const port = (server.address() as AddressInfo).port;
  const hostForUrl = opts.host.includes(':') ? `[${opts.host}]` : opts.host;
  const url = `http://${hostForUrl}:${port}`;

  let closing: Promise<void> | null = null;
  return {
    url,
    port,
    close() {
      if (!closing) {
        closing = new Promise<void>((ok) => {
          watcher.close();
          bus.closeAll();
          server.close(() => ok());
          server.closeAllConnections();
        });
      }
      return closing;
    },
  };
}
