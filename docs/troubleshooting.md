# Troubleshooting

Every message below is the real text the tool prints. Find your symptom, then the cause and
the fix.

## The command does nothing

**Symptom** — `npx codebase-snapshot generate` exits `0` and prints nothing. No
`snapshot/` directory appears.

**Cause** — a **stale global install** is shadowing `npx`. When a global copy exists, npm
runs it instead of the published package, and a leftover `npm link` (pointing at a
development checkout) resolves to a binary that is not there.

**Fix**

```bash
npm ls -g --depth=0 | grep codebase-snapshot
npm rm -g codebase-snapshot
npx codebase-snapshot generate
```

If nothing is installed globally, clear the npx cache (`npm cache clean --force`) and retry.
This is a local environment problem, not a package problem: on a machine without a global
copy the same command works.

## `command not found`

**Cause** — when the package is installed as a project dependency, its binary lives in
`node_modules/.bin` and is only on `PATH` inside a client runner or a package script.

**Fix** — use `npx codebase-snapshot`, `pnpm exec codebase-snapshot`,
`yarn codebase-snapshot`, `bun run codebase-snapshot`, or `./node_modules/.bin/codebase-snapshot`
in scripts.

## Exit code 2 — the command itself was wrong

Exit `2` always means "retrying this unchanged will fail the same way". The message names the
problem, and for an option the command does not take it also names the commands that do:

```
❌ --watch does not apply to `report` and was not applied. It is accepted by: `generate`.
❌ --cwd does not apply to `describe` and was not applied. It is accepted by: `generate`, `validate`, `report`, `impact`, `brief`, `explain`, `init`, `setup`, `skill`, `mcp`, `health`, `serve`.
❌ --max-part-bytes does not apply to `report` and was not applied. It is accepted by: `generate`, `validate`, `init`, `setup`.
❌ Unknown --mode "bogus". Expected one of: generate, validate, check, report, impact, guard, brief, init, setup, explain, diff, describe, skill, mcp, health, update, serve.
```

Nothing is silently ignored — that is the point of the message. The per-option `Applies to`
column is in the [CLI reference](cli.md#options).

`report` takes no generation settings: it reads the manifest and prints it, so for example
`--max-part-bytes`, `--large-file-bytes`, `--max-monolith-bytes`, `--include-monolith`,
`--include-sensitive-files`, `--skip-artifacts` and `--only-artifacts` are all usage errors
there, as are `--skeleton`, `--sarif` and `--max-part-tokens`. `--mode` names the same commands from the other side, `mcp` included, and
`--mode explain <path>` / `--mode diff <a> <b>` take their positionals like the command does.

| Message | Fix |
| :--- | :--- |
| `Unknown command "frobnicate". Expected one of: …` | Use one of the commands in the [CLI reference](cli.md). |
| `No configuration found in … and this session is not interactive, so nothing was generated.` | A first run and no terminal to ask its question. Nothing is wrong with the repository: say which setup you want — `--autopilot` for the full setup, `init --yes` then `generate` for the steps, or `generate` for the documented defaults. See [the first run](cli.md#the-first-run). |
| `--autopilot sets a project up and writes a config; --no-config ignores config files. Pass one or the other.` | The two flags contradict each other. Drop one. |
| `--no-install only applies to \`setup\`, or to \`generate --autopilot\`.` | The install only happens during a setup. Drop the flag, or add `--autopilot`. |
| `--preset does not apply to \`generate\` and was not applied. It is accepted by: \`init\`, \`setup\`. To scope a run, set include/excludePatterns/preset in snapshot.config.ts (or run \`codebase-snapshot init\` to generate one).` | `--preset`, `--include`, `--exclude`, `--yes` and `--force` configure `init` and `setup`, which write them into the config. Set them at generation time in `snapshot.config.ts` instead. |
| `--skip-artifacts does not apply to \`report\` and was not applied. It is accepted by: \`generate\`, \`validate\`, \`init\`, \`setup\`.` | `report` reads the manifest and prints it, so the generation settings are rejected there. Run `generate` with the artifact selection you want. |
| `Unknown --mode "bogus". Expected one of: generate, validate, check, report, impact, guard, brief, init, setup, explain, diff, describe, skill, mcp, health, update, serve.` | `--mode` names the command the run uses; every command is an accepted name. Pass the command positionally unless a wrapper builds the argument list. |
| `--install does not apply to \`generate\` and was not applied. It is accepted by: \`skill\`.` | `--install` and `--target` configure `skill` only. |
| `--cwd directory does not exist: …` / `--cwd is not a directory: …` | Point `--cwd` at an existing repository directory. |
| `--out-dir requires a value (received an empty string).` | An unset shell variable expanded to nothing. Quote it or drop the flag. Every string option rejects `""` rather than silently using the default. |
| `--max-part-bytes received a value that looks like another flag (for example a negative number). Use the "--option=value" form, and note that sizes must be positive.` | A negative number reads as a flag. Use `--max-part-bytes=-5`, and note that sizes must be positive. |
| `Unknown preset "nope". Expected one of: …` | The message lists all 25 valid names. |
| `--target must be one of: agents, claude, cursor, all (received "bogus").` | Fix the value. |
| `diff expects exactly two arguments …` / `explain expects exactly one path.` | Fix the arity. |

`skill --install` writes into the three registries agent tools read by name
(`.agents/skills/`, `.claude/skills/` and `.cursor/rules/`) and never writes `AGENTS.md`, which is
your repository's own agent contract. To put the skill there, print it and paste it yourself:
`codebase-snapshot skill >> AGENTS.md`. `--with-mcp` additionally merges an entry into `.mcp.json`.

## Exit code 1 — the state was wrong

### `Refusing to replace outDir …`

```
❌ Failed to generate snapshot: Refusing to replace outDir /repo/src: it holds no .codebase-snapshot marker (found app.ts). Remove the directory yourself, or point outDir at a new or empty directory.
```

**Cause** — the output directory contains files this tool did not write, and it cannot prove
it wrote them. This guard exists because a mistyped `outDir` used to replace the directory:
`outDir: "src"` deleted source code while reporting success.

Ownership is proved by a `.codebase-snapshot` marker that parses as ours — a JSON object
naming this generator, carrying a schema version this build understands, a per-snapshot `id`,
the digest of the manifest it shipped and, in current markers, the size and sha256 of every file
it wrote. A file with the right name is not enough:

| The directory | What the tool says |
| :--- | :--- |
| has files, no marker | `it holds no .codebase-snapshot marker (found app.ts)` |
| has a zero-byte marker | `its .codebase-snapshot marker is empty (found .codebase-snapshot, app.ts)` |
| has a marker that is not JSON | `its .codebase-snapshot marker is not valid JSON (found .codebase-snapshot, app.ts)` |
| was written by 3.0.0 | `its .codebase-snapshot marker carries no snapshot id (found .codebase-snapshot, manifest.json)` |
| carries our marker but you added files | `it carries this generator's ownership marker, but these entries are not part of the snapshot it recorded: custom.txt. Remove them yourself, or point outDir at a new or empty directory.` |
| has a marker whose recorded per-file digests no longer match the directory | `its .codebase-snapshot inventory's digest for parts/part-001.md does not match the file (found .codebase-snapshot, manifest.json, parts, reports, README.md)`, or `its .codebase-snapshot inventory records notes.txt as 12 B, but it is 20 B` |
| is a real snapshot and you edited a part by hand | the same digest refusal: the run stops before writing, so the edited snapshot is **not** overwritten. Delete the directory and generate again. |
| has a marker that records neither per-file digests nor a manifest digest | `its .codebase-snapshot marker records neither per-file digests nor a manifest digest, so it cannot prove this generator wrote the directory (found .codebase-snapshot, notes.txt)` |

Two evidence shapes are accepted. A marker with a per-file inventory is checked file by file:
every regular file's byte length and sha256 must match, every recorded path must still exist, and
every entry in the directory must be one the run recorded. A **legacy** marker (written before
that inventory existed) is accepted on its `manifestSha256` when `manifest.json` is present and
the digest matches — the upgrade path, so a snapshot from an earlier release stays replaceable. A
legacy snapshot generated with the manifest artifact disabled cannot prove itself and is refused
once; delete it and generate again.

**Fix** — point `--out-dir` somewhere new, or delete the directory yourself. Do not delete
your source. Accepted without complaint: a missing directory, an empty directory, one holding
nothing but `.DS_Store`, and a complete snapshot whose marker evidence still matches.

`.gitkeep` and `.gitignore` are **not** accepted, even in a directory that holds nothing else.
Both are files you create — the generator never writes either into an output directory — so a
directory holding one is somebody's data and is refused rather than replaced. Move the file out,
or point `--out-dir` somewhere new.

A snapshot written by 3.0.0 or earlier is **not** upgraded in place: its marker has three keys
and no `id`, so this build cannot prove it wrote the directory and refuses. Delete the old
snapshot directory and generate again.

### `Refusing to write into outDir …: it exists but is not a directory.`

```
❌ Failed to generate snapshot: Refusing to write into outDir /repo/notes.txt: it exists but is not a directory.
```

A regular file has the same name as the output directory. Rename or remove it.

### `The config file could not be read`

```
⚠ Config: Could not parse /repo/snapshot.config.json: Expected property name or '}' …
❌ The config file could not be read. Fix it, or delete it to use the defaults.
```

**Cause** — a config file exists but does not parse, or a `.ts` config cannot be loaded. This
is fatal on purpose: skipping a broken config would generate a snapshot with none of your
settings and still report success.

**Fix** — fix the syntax, or delete the file to run on defaults. Check that the config is
loadable on your Node version: a `.ts` config needs Node ≥ 22.6 **and** an ES-module project.
`codebase-snapshot init` picks the right filename for the project automatically.

### `This directory is a git repository, but git could not list its files.`

```
❌ Failed to generate snapshot: This directory is a git repository, but git could not list its files. A plain walk honours .gitignore files, but git also applies .git/info/exclude and your global excludes file, includes files that are tracked although a .gitignore now matches them, and treats a submodule as a single entry. Fix the repository (git status should work), run outside git, or pass --discovery walk to accept those differences.
```

`git` is present and a `.git` directory exists, but it cannot list the files — an empty or
half-initialised `.git`, a permissions problem, or a damaged index. The tool refuses rather
than silently choosing between two discovery methods: which files are in the snapshot would
otherwise depend on whether git happened to work.

**Fix** — make `git status` work in that directory (repair or re-clone the repository), generate
from a copy that has no `.git` directory, or pass `--discovery walk` to scan the tree anyway.
The walk reads every `.gitignore` it meets, nested ones included, and still skips credential
files; what it cannot reproduce is git's own ignore sources (`.git/info/exclude` and your global
`core.excludesFile`), git's inclusion of files that are tracked although a `.gitignore` now
matches them, and its treatment of a submodule as one entry instead of a tree.

`--discovery git` says the opposite — require git — so it refuses in a directory that has no
usable repository:

```
❌ Failed to generate snapshot: Discovery mode is `git`, but git could not list this directory's files. Run inside a working repository, or pass --discovery walk (or auto) to scan the tree directly.
```

### `Another generate run is already using the staging directory …`

```
❌ Failed to generate snapshot: Another generate run is already using the staging directory /repo/snapshot.tmp. Wait for it to finish, or delete /repo/codebase-snapshot-1a2b3c4d5e6f7890.lock if no other run is active.
```

A second `generate` against the same repository started while the first still held the staging
directory — two terminals, or a CI job and a developer at once. The lock is advisory and on
disk, so a run that was killed cannot release it.

**Fix** — wait for the other run, then retry. If no other run is active, the named lock file is
stale: delete it, and the next run proceeds.

### `Refusing to generate: …`

```
❌ Failed to generate snapshot: Refusing to generate: outDir is the working directory or one of its ancestors. outDir=/repo tmpDir=/repo/snapshot.tmp cwd=/repo
```

The output paths are unsafe: `outDir` or `tmpDir` is the working directory, an ancestor, the
filesystem root, or they contain one another. The message prints the resolved paths so you
can see why. Use a subdirectory.

### `Nothing to snapshot: … has no files.`

```
❌ Nothing to snapshot: this directory has no files. Run this inside the repository you want to snapshot, or pass --cwd.
```

The directory is empty apart from `.git` (or `.hg`, `.svn`, `.DS_Store`, `Thumbs.db`). Setting the
project up would install a devDependency and add scripts for a repository with nothing in it, so
`--autopilot` refuses too. Run the command from the repository, or point `--cwd` at it.

### Budget errors

A budget set in a **config file** exits `1`, and names the setting as you wrote it:

| Message | Fix |
| :--- | :--- |
| `maxPartBytes must be a positive byte count (received 0).` | Zero and negative values are errors, not "use the default". |
| `maxPartBytes must be at least 4096 bytes (received 1000).` | Raise it to 4096 or more (`"120k"` is 122880). |
| `maxPartBytes must be a byte count such as 120000, "120k" or "1.5mb" (received "abc").` | The value is not a number or a supported size string. |

The same mistake on the **command line** is a usage error, exits `2`, names the flag, and is
followed by the usage text:

| Message | Fix |
| :--- | :--- |
| `--max-part-bytes must be at least 4096, received "1000".` | Raise it to 4096 or more. `--max-part-bytes 0` and `--max-part-bytes 1000` both produce this form. |
| `--max-part-bytes expects a byte count such as 120000 or "120k", received "abc".` | The value is not a number or a supported size string. `--max-part-bytes=-5` produces this form too. |

`--large-file-bytes` and `--max-monolith-bytes` share the second message, with their own flag
name, and their minimum is 1 rather than 4096:
`--large-file-bytes must be at least 1, received "0".`

### `largeFileBytes (…) is larger than maxPartBytes (…)`

The two ceilings answer one question — *can this file be emitted whole?* — and they disagree.
A part cannot hold more than its budget, so a file between the two numbers cannot fit a part;
it would be cut to fit while the manifest called it a preview by policy. That is exactly the
silent truncation this check exists to prevent, so it is refused **before anything is written**.

Raise `maxPartBytes` to at least `largeFileBytes`, or lower `largeFileBytes`. Leaving
`largeFileBytes` unset is the usual answer: it then follows the budget.

A config written by an older `setup` may set `largeFileBytes: "200k"` beside a smaller budget;
delete that line and it follows the budget again.

### `Cannot write the snapshot: permission denied under …`

The output directory is not writable (or a parent is not readable). The previous snapshot is
left intact. Fix the permissions, or choose another `--out-dir`.

### `EPERM: rename 'snapshot' -> 'snapshot.backup-…'` (Windows, OneDrive)

Something holds a handle *inside* the previous snapshot — a sync client, an antivirus, an
editor with one of those files open — and Windows will not rename a directory while any handle
in it is open. The swap retries for three seconds and then, because the ownership guard has
already proved the directory holds nothing but a snapshot this tool wrote, removes it and
places the new one in the same path. You will see a `could not be moved aside … replaced in
place` note when that happens.

If it still fails, close whatever is holding the old snapshot and run again. The new snapshot
is complete in the staging directory (`snapshot.tmp` by default) and its path is printed.

### `Snapshot validation failed` (from `validate`)

Exit `1` with one line per class of drift:

| Line | Meaning |
| :--- | :--- |
| `- modified: path` | The file changed since the snapshot. |
| `- deleted: path` | The file is in the snapshot but no longer on disk. |
| `- new file: path` | The file exists on disk and is not in the snapshot. |
| `- unreadable: path` | The file exists but this process may not read or stat it — usually a permissions problem. It is not a deleted file. |
| `- part: part-001.md (missing from snapshot/parts)` | The part file was deleted or renamed. |
| `- part: … (size mismatch …)` | The part was edited by hand. |
| `- config: …` | A setting differs from the one recorded in the manifest. |
| `- counts: …` | The manifest's own bookkeeping disagrees with its contents. |

**Fix** — re-run `generate` for drift. For `unreadable`, fix the file's permissions first:
re-generating cannot read it either. If anything persists, the snapshot directory is being
modified by something else.

### `report` exits 1 (only when it cannot read the snapshot)

- `Manifest not found at … Run generate first.` — nothing has been generated yet.
- `… is not a snapshot manifest: missing \`counts\`` — the file parsed as JSON but is not a
  manifest this tool wrote. Wrong `--out-dir`, or a foreign file named `manifest.json`.

### `diff` exits 1

- `No snapshot found at X: the path does not exist.`
- `Could not read a manifest at X.`
- `… is not a snapshot manifest (no "counts" object).`

Point it at a snapshot directory or a `manifest.json` written by this tool.

## A file is missing from the snapshot

Run `explain` on it — it names the exact reason and the rule responsible:

```bash
npx codebase-snapshot explain src/generated/schema.ts
```

`manifest.json` records the same for every file in `skipped[]`:

| `reason` | Meaning | Fix |
| :--- | :--- | :--- |
| `sensitive-file` | `.env`, `*.pem`, `.npmrc`, `.ssh/`, `.tfstate`, … | `--include-sensitive-files` if you really want it. |
| `sensitive-path` | The path itself matched a secret rule, so the file is skipped and its path is masked in every artifact. | Rename the file; a path that looks like a key is treated as one. |
| `binary` | Not text: it contains a NUL byte outside a UTF-16 stream, or is more than 1% control characters. The `detail` names the file size and the reason — including the offset of the first NUL when that byte sits past the 8 MB head scan. | Nothing to do. A UTF-16 file is *not* binary — it is transcoded and reported with `encoding`, not skipped. |
| `default-ignore` | A built-in rule, the preset's ecosystem ignores (`node_modules`, `__pycache__`, `target`, `vendor`, …), or the output directory. | A preset's ignores are not configurable; a custom `excludePatterns` can only remove more. |
| `excluded` | Your own `excludePatterns`, or a path outside a non-empty `include` allow-list. | Remove the pattern, or widen `include`. |
| `symlink` | Links are not followed (a directory link names its target in `detail`). | Snapshot the target. |
| `outside-root` | A link whose target resolves outside the scanned root. | Keep the target inside the repository, or snapshot it directly. |
| `gitignore` | A `.gitignore` excluded it, in a scan that is not reading git's index. | Remove the entry, or add the path to `include`. |
| `read-error` | Unreadable file. | Check permissions. |
| `not-file` | A directory, socket, FIFO. | Expected. |
| `nested-repository` | A nested checkout or submodule — a directory tracked by a different repository. | Expected; snapshot that repository separately if you need its code. |

Inside a git repository the candidate list comes from git, which applies `.gitignore` before
the scanner runs; those ignored paths are listed separately and recorded too, so a `.gitignore`d
file or directory appears here with reason `gitignore` in either mode.

A skipped directory is recorded, but the files inside it are never descended to and so have no
record of their own. For those, `explain` reports the **nearest skipped ancestor** and names it
in `detail`, whatever the reason — including built-in ignores:

```
node_modules/dep/index.js
  included   no
  reason     default-ignore
  detail     built-in ignore: directory "node_modules" (not descended) — inherited from the skipped directory `node_modules`
```

The same applies to a `.gitignore`d tree, where `detail` reads
``ignored by .gitignore — inherited from the skipped directory `ignored` ``.

`explain` can report two more, which never appear in `skipped[]` because they are about the
path rather than about a candidate file:

| `reason` | Meaning | Fix |
| :--- | :--- | :--- |
| `missing` | `no such file or directory, relative to the configured cwd` — nothing is at that path. | Check the path and `--cwd`. |
| `not-discovered` | `exists but is not tracked or is otherwise not a candidate` — the path exists but nothing accounts for it: no rule, glob or skipped ancestor explains it. The tool's own output directory is pruned this way, so a file under `snapshot/` reports it. | If it sits in a skipped directory you will normally get that directory's reason instead; otherwise copy it into the repository, since `include` cannot rescue a pruned directory. |

Also check `include`: if it is non-empty it acts as an allow-list, and everything else is
excluded.

## Selections, workspaces and signatures

The features added since 0.12.15 each have a failure mode that is working as intended. This section is
the map.

### `--slice and --delta narrow in two different directions; pass one.`

A delta asks "what changed", a slice asks "what does this question need". Both narrow the same
selection and the CLI refuses to guess which you meant. Run one, or run two generates.

### `--slice and --budget-tokens both narrow the selection; pass one, or use --slice-tokens`

Same reason. The slice has its own budget: `--slice "question" --slice-tokens 30000`.

### `validate` warns `This snapshot is a selection (…)`

Not a failure. Files the selection left out are recorded as `not-selected`, and `validate` does not
re-run the planner — it cannot, the question and the budget are not in the manifest. It checks that
what *is* in the snapshot still matches disk. A changed selected file still fails, with its path.

### `explain` answers `reason not-selected`

That is the answer, not an error: the file passes every per-file rule and was left out by the
selection. The detail names it.

### `No workspace index at …`

`health --all-members` needs the `WORKSPACE.json` a `--workspace` run writes. Generate the workspace
first, or drop the flag to audit the single snapshot at `outDir`.

### `⚠ Workspace member missing: api` — and exit 1

One member path does not exist or is not a directory. The other members are still written, the index
still lists the ones that succeeded, and the run exits 1 so a script cannot mistake a partial
workspace for a complete one.

### A member scores lower than the rest

`health --all-members` reports the **weakest member** as the combined score. A workspace is only as
trustworthy as its worst part, and an average would hide a failed member.

### `signature does not verify`

The manifest was signed with a key this environment does not have, or the manifest changed after
signing. Set `SNAPSHOT_SIGNING_KEY` to the key that signed it, or regenerate and sign again with
`--sign`. A key generated on first use lives in the environment only for that run; the snapshot
records its fingerprint, not the key.

### `only https URLs are accepted`

`--remote` and the serve page refuse `http:`, `file:` and `git:` URLs. Use an `https://` repository
URL. Private repositories are reached with `GITHUB_TOKEN` in the environment, never a URL credential.

### `the clone is larger than 1 GB (…)`

The shallow clone passed the 1 GB cap and was discarded rather than scanned. This is a
**post-download acceptance limit**, not a hard download ceiling: the checkout can consume temporary
disk before it is refused. Point at a smaller repository, or scan a local checkout.

### `This snapshot has no reports/log.md`

The history resource reads an opt-in report. Generate with `includeLogs` (MCP) or
`--include-logs <n>` (CLI); the commit subjects are repository content, so the report is not written
unless asked for.
## The snapshot is too big

- Lower the budget: `--max-part-bytes 120k`.
- Exclude whole trees: `excludePatterns: ["vendor/**", "**/*.min.js"]` in the config.
- Per-layer budgets: `budgets: { default: "120k", byLayer: { docs: 40000 } }`.
- Skip artifacts you do not read: `--skip-artifacts navigation,projectTree,audit`.
- Large files are already previewed rather than inlined; tune with `--large-file-bytes`.

## Warnings that are working as intended

These come from `generate`. They are recorded in `manifest.warnings` and repeated on stderr
under a `- Warnings: N` line in the summary, and none of them stops a run:

- `manifest.json is disabled: \`validate\` and \`report\` cannot inspect this snapshot.` — you
  used `--skip-artifacts manifest`.
- `parts are disabled but navigation.md is enabled: its links point at part files that were not written.`
- `every artifact is disabled: only the .codebase-snapshot ownership marker will be written.`
- A `hooks.afterGenerate` error is downgraded to a warning: the snapshot it was called for is
  already written and is not lost.
- `N file(s) exceed 2 MB and were not parsed for a structural summary: …` — the named files are
  emitted as head/tail previews without an `imports`/`exports` summary. Parsing them costs several
  times their own size in memory, which is how a single 50 MB source file used to reach 3.3 GB of
  resident memory. Nothing to fix; raise the part budget if the preview is too small.
- `N file(s) are UTF-16LE and were transcoded to UTF-8: …` — those files were UTF-16 and are
  now ordinary text in the snapshot. They are listed in `manifest.files[]` with
  `encoding: "utf-16le"`, or `"utf-16be"`. Nothing to fix; the warning exists because the bytes
  in the artifact are not the bytes on disk.
- `N file(s) are not valid UTF-8; M undecodable byte(s) became U+FFFD: …` — the named files are
  not UTF-8 at all (Latin-1 is the usual cause). They are kept, with `encoding: "utf-8-lossy"`,
  but the undecodable spans are substituted, so **do not hand the emitted body to a model as if
  it were the source**. Convert the file to UTF-8 (`iconv -f WINDOWS-1252 -t UTF-8 file > file.tmp`)
  and regenerate. The snapshot still validates as current, because the hash covers the raw bytes.

## Redactions in the summary are not warnings

If your run printed something like

```
   - Warnings:      0
   - Redacted:      78 line(s) — values masked; see snapshot/reports/audit.md
```

then nothing is wrong. That line counts **lines whose values were masked**, once per line even
when two rules matched the same line, and the per-line detail — file, line, every rule that
fired — is the table in `reports/audit.md` (section 1). The same number is
`manifest.totals.redactedLines`.

Three things surprise people about it, and all three are the intended trade-off:

- **`.env.example` and docs templates are masked too.** A placeholder such as
  `JWT_SECRET=replace-with-base64url-48-bytes` is masked exactly like a live key, because the
  rule cannot tell them apart — guessing which values are throwaway is how a real key escapes.
  The template is therefore less readable in the snapshot than on disk. Narrow it with
  `customPatterns` and `disableDefaultPatterns` (see
  [Configuration](configuration.md#secrets-redaction)).
- **Test fixtures count.** `process.env.DB_SECRET = "test-value"` is a credential assignment by
  shape, so it is masked and counted.
- **A long list is not a truncated list.** The `Warnings:` preview stops at ten rows and prints
  `… and N more in manifest.warnings[]`; redactions are never previewed in the summary at all —
  the count is stated and the table is the list.

If `reports/audit.md` was disabled with `--skip-artifacts audit`, the manifest keeps the count and
warns that the per-line detail was not written, rather than dropping it silently.

`validate` produces its own warnings, printed with a `⚠ ` prefix and never written to the
manifest, because they describe the state of the repository rather than the snapshot:

- `⚠ Working tree has uncommitted changes.`
- `⚠ Snapshot was generated on branch "zeta" but the configured branch is "main".` — the
  branch moved since the snapshot was written.

## Detached HEAD

On a detached HEAD (normal in CI) `manifest.git.branch` records the configured branch —
`main` by default — because a detached HEAD cannot name one. Set `branch` in the config if
your CI convention differs. This is not a warning condition.

## Not a git repository

Outside a repository the tool does not fail; it records what it can:

```json
{ "branch": "main", "commit": "unknown", "isDirty": false }
```

`branch` is the configured branch, `commit` is `"unknown"`, and `isDirty` is `false` because
there is no tree to compare — not because the tree is clean. Read `commit` when you need to
tell "no repository" from "clean repository", and do not treat `isDirty: false` alone as
evidence that the snapshot was taken from committed state.

## Still stuck

```bash
npx codebase-snapshot describe --format json > contract.json
npx codebase-snapshot generate --dry-run --format json > dry-run.json
```

The first is the machine-readable contract, including a troubleshooting table. The second
computes a full snapshot without writing anything, so you can inspect
`config`, `counts`, `skipped` and `warnings` before committing to a run.
