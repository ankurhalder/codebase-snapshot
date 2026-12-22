# Remote repositories

```bash
npx -y codebase-snapshot generate --remote https://github.com/owner/repo
npx -y codebase-snapshot generate --remote https://github.com/owner/repo --ref v2.1.0
GITHUB_TOKEN=... npx -y codebase-snapshot generate --remote https://github.com/owner/private
```

The snapshot is written where you ran the command, not inside the clone. The manifest records where
the tree came from:

```json
"source": {
  "url": "https://github.com/owner/repo",
  "host": "github.com",
  "owner": "owner",
  "repo": "repo",
  "ref": null,
  "commit": "9f2c…",
  "fetchedAt": "2026-11-18T04:12:09.144Z"
}
```

The **commit** is the one that was cloned, not the one the URL points at today. A snapshot that names
a moving branch and no commit describes a tree nobody can fetch again; this one can be traced back.
`ref` is whatever `--ref` asked for (or the `#fragment` of a URL), or `null` when the default
branch was cloned; the commit is still always recorded. `--ref`, `--allow-private` and
`--keep-clone` apply only when `--remote` is given; without it they are accepted but have no
effect (a warning is emitted on stderr).

## What it fetches

A shallow clone: `--depth 1`, one branch, no tags, no submodules, no Git LFS. A snapshot needs the
tree a reader would see, not the history. The clone lives in a temporary directory that is removed
when the command exits; `--keep-clone` keeps it and prints the path. Clone timeout is 180 s, plus a
2 s SIGKILL grace; it is not configurable on the CLI. Removal on a signal or a failed `rm` is
best-effort and has no diagnostic, so a kept temp tree can outlive a killed process. The browser
serve keeps clones in an LRU cache while it runs rather than deleting them immediately.

## What it refuses

| Refused | Why |
| :--- | :--- |
| `http://` and other schemes | The URL decides which machine this process talks to. |
| URLs with a username or password | Credentials in a URL end up in argv, shell history and logs. Use `GITHUB_TOKEN`. |
| Loopback, `10/8`, `172.16/12`, `192.168/16`, `169.254/16` (cloud metadata), CGNAT, `fe80::/10`, `fc00::/7` | A repository URL must not become a way to read the local network. |
| A host that resolves to any private address | DNS is checked after the literal check, because `repo.example.com` can point at 127.0.0.1. |
| A clone larger than 1 GB | Enforced **after** `git clone` returns: it bounds what is scanned, not what is downloaded. A large checkout can consume temporary disk before the refusal. |
| `file:` URLs | A local directory is not a remote. `--allow-private` is the explicit override, for air-gapped mirrors and tests. |

`--allow-private` exists because "I know what I am doing" is a real answer. It is not a default.

The same path backs the **browser page**: paste a URL into `serve` and it clones with these rules,
generates into a temporary snapshot, and shows it. The clone is removed when the server exits.

## Private repositories

Set `GITHUB_TOKEN` (or `GH_TOKEN`). The token is passed to git through the environment as an HTTP
header, never on the command line, and it never appears in the manifest, the reports or the brief.
The clone is shallow, so a token with `contents: read` is enough. The header is sent only to
`github.com` and hosts listed in `CODEBASE_SNAPSHOT_GITHUB_HOSTS` (comma-separated, for GitHub
Enterprise); a token is never attached to a different host.

## The configuration of a fetched repository is not loaded

A clone may contain `snapshot.config.ts`, and a config can run code. A repository you just fetched
is not a repository you trust, so `--remote` always runs on the defaults — the same rule the MCP
server and the web UI follow. If you want the fetched project's config applied, clone it yourself,
read the config, and run the CLI there.

## Library API

`cloneRepository(source, { dest })` clones into a **new or empty** directory and enforces the same
host policy as the CLI: an `https:` source is checked with `assertPublicHost` unless
`allowPrivate: true`, and a `file:` source is refused unless `allowPrivate: true`. It refuses a
non-empty destination rather than deleting it, and on failure it removes only the files it created;
a caller-supplied empty directory is kept. The CLI and the browser page pass a fresh temporary
directory and the same `allowPrivate` value, so their behaviour is unchanged.
