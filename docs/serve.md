# In the browser: `serve`

```bash
npx -y codebase-snapshot serve
```

Open the printed URL. The page has one job: take a repository, show you the snapshot it produced,
and hand you the zip.

```text
Serving http://127.0.0.1:4788/
  MCP endpoint: http://127.0.0.1:4788/mcp
  Token: <generated>
  Open the page and paste the token once; it is kept in this browser only.
```

## What it does

1. **Choose a mode.** *Whole repository* is the default. *A slice for a question* runs the
   retrieval planner at generate time and asks for the question. *Fit a token budget* selects whole
   files to fit the number you give. The result line reports how many paths were not selected.
2. **Generate.** Paste an absolute path or a public repository URL and press Generate. A URL is
   cloned shallowly into a temporary directory (removed when the server exits) with the same
   provenance record the CLI writes. The page calls the same `generateSnapshot` the CLI calls,
   with the repository's `snapshot.config.json` (or the `snapshot` key of `package.json`) applied, so
   the browser and the terminal produce the same snapshot. An executable config is refused rather
   than run: this process does not execute repository code on a page's request. A remote clone's
   `outDir` and `tmpDir` are forced to the clone, and its hooks are stripped, so repository data
   cannot choose a path on the host. For a remote URL the fetched repository's configuration is
   **not loaded at all** — `outDir`, `tmpDir`, hooks, includes, redaction rules and every other
   setting are forced to the server's defaults, just as `generate --remote` does.
3. **Preview.** The brief (`PROMPT.md`) and the file list come back from the written snapshot, not
   from the working tree. If the snapshot is wrong, the page shows the wrongness.
4. **See the health score.** The page audits what it just wrote and shows the score, with the
   failed checks named. `GET /api/health?path=…` re-runs the audit for the snapshot on screen.
5. **Download.** The zip contains only the files the manifest declares (parts, reports, monoliths
   and the rest), read through confined paths; it is not a raw archive of the whole snapshot
   directory. Entries are stored uncompressed, with CRC and UTF-8 names, so it is the same bytes
   an agent would read.

## What the API may read

`/api/snapshot`, `/api/snapshot.zip` and `/api/health` take a `path`. The server answers `403` for
a path outside the directory it was started for, or outside a clone it created itself. The check
uses the resolved real path, so a symlink inside the directory cannot point at an outside target.
`POST /api/generate` applies the same check to its local source, and the token decides who may ask;
this decides what may be asked about — otherwise a leaked token would be an arbitrary-file-read
primitive over the whole disk.

## The repository's configuration

The page loads the repository's `snapshot.config.json` (or the `snapshot` key of `package.json`),
so a project configured to exclude a directory generates the same snapshot in the browser as it
does on the command line. An **executable** config (`snapshot.config.ts`, `.mjs`, `.cjs`) is
refused with the reason, exactly as the MCP server refuses it: this surface does not run
repository code.

## The token

The page is HTML and is served without a token; everything that reads or writes a repository needs
`Authorization: Bearer <token>`. The page asks for the token and keeps it in `localStorage`, so
serving `/` can never leak the credential. `--token` chooses one; `--no-auth` turns the requirement
off and is refused on a non-loopback bind. For EventSource compatibility, `/sse` and `/messages`
also accept `?token=<value>`; that convenience puts the token in browser history, proxies and
Referer headers, so prefer the `Authorization` header where the client can send one.

## The same process serves MCP

`POST /mcp` on the same port is the MCP endpoint from [MCP](mcp.md), with the same token. A browser
agent and a human look at the same snapshot.

## Using it without a mouse, or without sight

The page is a form with four controls, and each has an accessible name (`aria-label`) rather than
only a placeholder that disappears when you type. The status line is a `role="status"` live region,
so a screen reader announces "Generating…" and the result without the focus jumping. The mode
`select`, the token field and the budget field behave the same way, and the token is never
rendered into the page.

## Limits, stated

| Limit | Value | Why |
| :--- | :--- | :--- |
| Bind | `127.0.0.1` | A repository on the network is a decision, not a default. |
| Request body | 64 KiB (API), 2 MiB (MCP) | A page cannot post a file at the server. |
| Brief preview | first 64 KiB of `PROMPT.md` | Bounded response, always. |
| File list | first 400 files in the page | The JSON carries every file; the page renders a window. |
| CORS | loopback origins only (extra origins via `--allow-origin` on `mcp --http`) | A page on another origin cannot read the repository; `Vary: Origin` is sent with CORS responses. `serve` itself has no `--allow-origin` flag; run `mcp --http` for custom origins. |
| Remote URLs | https, public addresses only | The same shallow clone and SSRF guard as `generate --remote`; `serve --allow-private` opts out deliberately. |
| Rate limit | 120 requests per 10 s per client | Generation is CPU/disk-heavy; a page cannot queue unbounded work. |
| Concurrent jobs | 2 | Extra generate requests are refused rather than piling up clones and writes. |
| Other endpoints | `/healthz` (unauthenticated liveness), `/sse` and `/messages` (MCP over SSE), `POST /mcp` | Health is only a liveness answer; the SSE pair authenticates with Bearer or the query token above. |

It writes nothing except the snapshot the Generate button asks for, and it never reads outside the
path you typed.
