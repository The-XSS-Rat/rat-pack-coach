#!/usr/bin/env node
// driftwatch CLI entry: `driftwatch serve <dir>` or `driftwatch watch [url]`.
import { startServer } from './server/index.ts';
import { runClient } from './cli/index.ts';
import { DEFAULT_HOST, DEFAULT_PORT } from './shared/protocol.ts';

const USAGE = `driftwatch - watch a folder and stream its changes

Usage:
  driftwatch serve <dir> [--port 4747] [--host 127.0.0.1]
  driftwatch watch [url] [--filter "src/**"] [--json]

Examples:
  driftwatch serve ./notes
  driftwatch watch http://127.0.0.1:4747 --filter "**/*.md"
`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help') { process.stdout.write(USAGE); return 0; }
  if (cmd === 'serve') {
    const port = Number(flag(rest, '--port') ?? DEFAULT_PORT);
    const host = flag(rest, '--host') ?? DEFAULT_HOST;
    const dir = rest[0];
    if (!dir) { process.stderr.write(USAGE); return 2; }
    const srv = await startServer({ dir, port, host });
    process.stdout.write(`driftwatch serving ${dir} at ${srv.url}\n`);
    const stop = () => { srv.close().then(() => process.exit(0)); };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    return -1; // keep running
  }
  if (cmd === 'watch') {
    const filter = flag(rest, '--filter');
    const json = rest.includes('--json');
    const url = rest.find(a => !a.startsWith('--')) ?? `http://${DEFAULT_HOST}:${DEFAULT_PORT}`;
    const ac = new AbortController();
    process.on('SIGINT', () => ac.abort());
    await runClient({ url, filter, json, signal: ac.signal, out: process.stdout });
    return 0;
  }
  process.stderr.write(`unknown command: ${cmd}\n\n${USAGE}`);
  return 2;
}

main(process.argv.slice(2)).then(code => { if (code >= 0) process.exitCode = code; },
  err => { process.stderr.write(`driftwatch: ${err?.message ?? err}\n`); process.exitCode = 1; });
