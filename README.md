# driftwatch

A folder watcher with a server and two clients: a command-line client that
prints changes as they happen, and a browser client that shows a live list.
The server watches one folder and streams change events over Server-Sent
Events (SSE).

It has zero npm dependencies. It uses only Node built-ins and runs `.ts`
files directly through Node's built-in type stripping.

## Quick start

Requires Node 23.6 or newer. There is no install step; run it from a clone.

```sh
# Terminal 1: serve a folder (binds to 127.0.0.1:4747 by default)
node src/bin.ts serve ./some-folder

# Then open the browser client
open http://127.0.0.1:4747

# Terminal 2: stream changes to the terminal, only for Markdown files
node src/bin.ts watch --filter "**/*.md"
```

`watch` also accepts a server URL and a `--json` flag, which prints one JSON
object per change line:

```sh
node src/bin.ts watch http://127.0.0.1:4747 --json
```

`serve` also accepts `--port` and `--host`.

## Privacy

The server binds to `127.0.0.1` by default, so only this machine can reach
it. It exposes file names, sizes and modification times only. It never
serves file contents.

## API

| Method | Path | Response |
| --- | --- | --- |
| GET | `/` | Browser client (HTML, plus `/app.js` and `/style.css`) |
| GET | `/api/health` | `{ ok, version, clients, uptimeSec }` |
| GET | `/api/snapshot` | `{ root, files: [{ path, size, mtime }], lastEventId }` |
| GET | `/api/events` | `text/event-stream` of change events |

`root` is the basename of the watched folder, never an absolute path. Files
in `files` are sorted by path.

Events on `/api/events`:

- On connect the server sends `event: hello` with `{ version, lastEventId }`.
- Each change is `id: <n>`, `event: change`, and `data:` set to a JSON
  object with `id`, `kind` (`created`, `modified` or `deleted`), `path`
  (forward slashes, relative to the root), `size` (`null` when deleted), and
  `at` (ISO-8601 time).
- A heartbeat comment `: ping` is sent every 15 seconds.
- Send a `Last-Event-ID` header to replay buffered events with a higher id.

Any other path returns `404` with `{"error":"not found"}`.

Query parameter: `?filter=<glob>` limits the stream to matching paths.

Ignored paths are never reported: anything under `.git/` or `node_modules/`,
and `.DS_Store` files.

## Filter syntax

| Pattern | Meaning |
| --- | --- |
| `*` | Any characters except `/` |
| `**` | Any characters, including `/` |
| `?` | One character, not `/` |

Every other character matches itself, including `.`. The pattern must match
the whole path. Examples: `**/*.md` matches every Markdown file at any depth,
`src/**` matches everything under `src/`, and `notes.txt` matches only that
root-level file. An empty or missing filter matches everything.

## Design notes

- **SSE, not WebSockets.** Change events flow one way, from server to
  client. SSE runs over plain HTTP, reconnects on its own, and supports
  `Last-Event-ID` replay with no extra protocol.
- **Zero dependencies.** Nothing to install, nothing to audit, and it runs
  wherever Node 23.6 or newer runs.
- **Ring buffer replay.** The server keeps the last 1000 events in memory.
  A client that reconnects with `Last-Event-ID` gets every buffered event
  it missed. Ids start at 1 for each server run.
- **Debounce.** File system events for one path are coalesced over a short
  window, so an editor that writes a file in several steps produces one
  change event rather than a burst.


## License

MIT. See [LICENSE](LICENSE). Copyright 2026 The XSS Rat.
