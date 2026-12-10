// driftwatch CLI client: streams change events from a driftwatch server over SSE.
// Node built-ins only. Erasable TypeScript (run directly by Node's type stripping).
import type { ChangeEvent } from '../shared/protocol.ts';

export interface ClientOptions {
  url: string;
  filter?: string;
  json?: boolean;
  signal?: AbortSignal;
  out: { write(s: string): unknown };
}

export interface SseFrame {
  id?: string;
  event?: string;
  data: string;
}

/**
 * Parse complete SSE frames (blank-line separated) out of `buffer`.
 * Returns the frames plus `rest`, the leftover text (an incomplete frame)
 * that must be prepended to the next chunk.
 */
export function parseSse(buffer: string): { frames: SseFrame[]; rest: string } {
  const frames: SseFrame[] = [];
  const lineEnd = /\r\n|\n|\r/g;
  let lineStart = 0; // start of the line currently being scanned
  let frameStart = 0; // start of the first line of the frame not yet dispatched
  let cur: { id?: string; event?: string; dataLines: string[] } = { dataLines: [] };
  let m: RegExpExecArray | null;
  while ((m = lineEnd.exec(buffer)) !== null) {
    // A trailing lone CR may be the first half of a CRLF still in flight.
    if (m[0] === '\r' && m.index + 1 === buffer.length) break;
    const line = buffer.slice(lineStart, m.index);
    lineStart = m.index + m[0].length;
    if (line === '') {
      if (cur.dataLines.length > 0) {
        frames.push({ id: cur.id, event: cur.event, data: cur.dataLines.join('\n') });
      }
      cur = { dataLines: [] };
      frameStart = lineStart;
      continue;
    }
    if (line.charAt(0) === ':') continue; // comment (e.g. ": ping" heartbeat)
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.charAt(0) === ' ') value = value.slice(1);
    if (field === 'data') cur.dataLines.push(value);
    else if (field === 'event') cur.event = value;
    else if (field === 'id') {
      if (value.indexOf('\0') === -1) cur.id = value;
    }
    // other fields (e.g. retry) are ignored
  }
  return { frames, rest: buffer.slice(frameStart) };
}

const SYMBOL: Record<string, string> = { created: '+', modified: '~', deleted: '-' };

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function humanSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatChange(ev: ChangeEvent, paint: (code: string, s: string) => string): string {
  let when = new Date(ev.at);
  if (Number.isNaN(when.getTime())) when = new Date();
  const time = `${pad2(when.getHours())}:${pad2(when.getMinutes())}:${pad2(when.getSeconds())}`;
  const sym = SYMBOL[ev.kind] ?? '?';
  const code = ev.kind === 'created' ? '32' : ev.kind === 'deleted' ? '31' : '33';
  const size = ev.size === null ? '' : `  (${humanSize(ev.size)})`;
  return `${paint('2', time)}  ${paint(code, `${sym} ${ev.kind.padEnd(8)}`)}  ${ev.path}${paint('2', size)}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

async function readStream(body: ReadableStream<Uint8Array>, onFrame: (f: SseFrame) => void): Promise<void> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const parsed = parseSse(buf);
      buf = parsed.rest;
      for (const f of parsed.frames) onFrame(f);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

export async function runClient(opts: ClientOptions): Promise<void> {
  const { out, signal } = opts;
  const human = !opts.json;
  const color = (out as { isTTY?: boolean }).isTTY === true && process.env.NO_COLOR === undefined;
  const paint = (code: string, s: string): string => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const print = (line: string): void => {
    out.write(line + '\n');
  };

  const base = opts.url.replace(/\/+$/, '');
  let endpoint = `${base}/api/events`;
  if (opts.filter) endpoint += `?filter=${encodeURIComponent(opts.filter)}`;

  let lastId: string | undefined;
  let delay = 250;

  const handle = (f: SseFrame): void => {
    if (f.id) lastId = f.id;
    if (f.event === 'hello') {
      if (human) {
        let version = 1;
        try {
          const v = (JSON.parse(f.data) as { version?: unknown }).version;
          if (typeof v === 'number') version = v;
        } catch {
          // keep default
        }
        print(paint('2', `connected (protocol v${version})`));
      }
    } else if (f.event === 'change') {
      let ev: ChangeEvent;
      try {
        ev = JSON.parse(f.data) as ChangeEvent;
      } catch {
        return;
      }
      print(human ? formatChange(ev, paint) : JSON.stringify(ev));
    }
  };

  while (!signal?.aborted) {
    try {
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      if (lastId !== undefined) headers['Last-Event-ID'] = lastId;
      const res = await fetch(endpoint, { headers, signal });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      await readStream(res.body, (f) => {
        delay = 250; // a live frame means the connection is healthy
        handle(f);
      });
    } catch {
      // network error or abort; handled below
    }
    if (signal?.aborted) return;
    if (human) print(paint('2', 'reconnecting...'));
    await sleep(delay, signal);
    delay = Math.min(delay * 2, 5000);
  }
}
