# CLI reference

```bash
npx codebase-snapshot <command> [options]
```

The package installs one executable under two names: **`codebase-snapshot`** (canonical, and the
one to script against) and **`snapshot`** (the short command a global install puts on your
`PATH`). Both are the same file. From a project dependency use `npx codebase-snapshot` or
`npx snapshot` — both resolve the local copy first.

Running with no command is the guided first run: in a project with no configuration it asks
once, sets the project up and generates; in a configured project it is the same as `generate`.
Naming the command (`codebase-snapshot generate`) always means "do exactly this", on the
documented defaults. `--autopilot` sets the project up first without asking.

```bash
snapshot                     # global install: guided first run, then generate
npx codebase-snapshot        # the same, from a project dependency
npx codebase-snapshot --autopilot   # the same with no questions
```

## The first run

```bash
snapshot                # global install
npx codebase-snapshot   # from a project dependency
```

In a project with no configuration the tool reports what it recognised **and what it keyed on**,
then asks one question:

```
  codebase-snapshot

  Detected   nextjs
  Because    next.config.ts
  Directory  /Users/you/app

  ◆ How should I set this up?
    ❯ Use the recommended setup      nextjs · config · npm scripts · install · generate
      Go through each setting        every question starts on its default
      Pick a different preset        everything else stays at the defaults
```

The first entry is the whole setup in one keystroke. The second walks through the settings, and
every prompt starts on its answer, so pressing `enter` through the lot is the recommended setup
spelled out. When nothing matched, the tool says so, names the manifests it looked for, and asks
which preset is closest — the one case where it needs an answer it cannot find itself.

A project that already has a config, or one this tool generated before, skips all of it and just
generates. `--autopilot` does the same work with no questions at all, and reports each decision
as it makes it.

## Contents

- [Commands](#commands)
  - [`generate`](#generate)
  - [`validate` / `check`](#validate--check)
  - [`serve`](#serve)
  - [`health`](#health)
  - [`report`](#report)
  - [`impact`](#impact)
  - [`guard`](#guard)
  - [`brief`](#brief)
  - [`setup`](#setup)
  - [`init`](#init)
  - [`explain <path>`](#explain-path)
  - [`diff <before> <after>`](#diff-before-after)
  - [`describe`](#describe)
  - [`update`](#update)
  - [`skill`](#skill)
  - [`mcp`](#mcp)
- [Options](#options)
- [Exit codes](#exit-codes)
- [Output streams](#output-streams)
- [Examples](#examples)

## Commands

### `generate`

```bash
codebase-snapshot generate [options]
```

Scans the repository and writes the snapshot to `outDir` (default `./snapshot`).

Naming the command is the deterministic form: it runs on the documented defaults and writes nothing
but the snapshot. Without a command word an unconfigured project gets the
[guided first run](#the-first-run) first; `--autopilot` asks for that setup from an explicit
`generate` too, and never prompts.

A first run neither form can resolve — no config, no previous snapshot, no `--autopilot`, no
terminal — exits `2` and names the alternatives. It does not quietly generate on defaults.

Detection is automatic: a preset is chosen from the 25 in the
[preset table](configuration.md#project-presets), which supplies layers, kinds and ecosystem
ignores. The preset's *recommended* part budget is not applied by `generate` — that runs on
`--max-part-bytes` (default 307200) or your config. `init` is what writes the recommended
budget into a fresh config, so a project set up with `init` gets the preset's figure.

Exit `0` when the snapshot passes its own integrity check, `1` when it does not.

```
📸 Generating snapshot for: /path/to/repo
   Branch: main (fallback) | Part budget: 300 KB | Generator: 0.24.0 (project dependency ^0.24.0)

✅ Snapshot generated in 0.14s:
   - Tracked files: 121 included of 128 paths found — 7 skipped (default-ignore 5, binary 1, sensitive-file 1); every one is listed in snapshot/reports/audit.md
   - Total lines:   9,431
   - Total size:    0.41 MB
   - Parts written: 3 under snapshot/parts/
   - Reports:       snapshot/reports/ (project-tree, navigation, audit)
   - Manifest:      snapshot/manifest.json
   - Orientation:   snapshot/README.md, snapshot/PROMPT.md
   - Fingerprint:   e4607b570268c8def0911babbace97e4a0196d9eaf2cac22c8847500883d70aa
   - Integrity:     passed
   - Redacted:      2 line(s) — values masked; see snapshot/reports/audit.md
```

The fingerprint is printed in full — all 64 hex characters, never elided — and it matches
`manifest.fingerprint`.

The summary only lists artifacts that were actually written, so a run with
`--only-artifacts parts` does not claim a manifest exists.

**`Redacted` and `Warnings` are different lines, and that is deliberate.** A redaction means the
tool masked a secret-shaped value: it is the tool doing its job, and it is counted **once per
line** even when two rules match that line. The per-line list — file, line, every rule that
matched — is `reports/audit.md`, and `manifest.totals.redactedLines` carries the count.

`Warnings` is for things you may want to act on: a disabled artifact, a file too large to parse
for a summary, a non-UTF-8 file that was transcoded. The summary shows the first ten and then
says `… and N more in manifest.warnings[]`; nothing is dropped silently.

### `validate` / `check`

```bash
codebase-snapshot validate [options]
```

Compares the snapshot on disk with the repository. Reports six classes of drift — modified
files, deleted files, files added since the snapshot, damaged or missing parts, unreadable
files, and config changes — plus bookkeeping mismatches in the manifest.

An **unreadable** file is one that exists but that this process may not read or stat, usually a
filesystem-permission problem. It is a class of its own because the fix is different: filing it
as "deleted" sent the reader looking for a file that is still there. Text mode lists each path
as `unreadable: <path>`; `--format json` carries them in `drift.unreadable`.

It also verifies the **completeness contract**: `incomplete[]` is checked against `files[]` entry by
entry (same part, same reason, same ranges, same line counts), `counts.incompleteCount` against the
length of the list, and every `omittedRanges` pair against the file's own line count. A manifest is
an input — `generate` proves this contract when it writes one, but once the file is on disk nothing
else re-derives it — so a hand-edited or foreign `manifest.json` is refused here rather than
reported as current. The shape guard also confines `incomplete[].relativePath` to the repository,
like the two other path-bearing arrays.

Exit `0` when the snapshot is current, `1` on any drift. It never writes anything.

### `serve`

```bash
codebase-snapshot serve [--port 4788] [--host 127.0.0.1] [--token <value>] [--no-auth]
```

A browser UI on loopback: paste a path, generate, read the brief, download the snapshot as a
zip. The same process serves MCP at `POST /mcp` with the same bearer token, generated on first
run and printed once. The page asks for the token and keeps it in `localStorage`.
See [the browser page](serve.md).

### `health`

```bash
codebase-snapshot health [options]
```

Audits the snapshot itself rather than the repository: every part hash, every artifact, every
summary claim against the body, every figure in the reports, every index entry, every pack body,
an unmasked-secret scan of every written text file, a byte comparison against the values of files
that were excluded as sensitive, host paths, the token estimate, context-window fit and freshness.
It writes nothing and never prints a secret it finds.

`--deep` adds the one check that needs the repository: every full body is replayed from the bytes
on disk, with redaction as the only allowed difference. It costs one full read of the tree.

Exit `0` when no check fails, `1` when a critical check fails, and `2` with `--strict` on a
critical check (a warning also exits `1` under `--strict`). `--format json` emits the full report.
See [the health service](health.md).

### `report`

```bash
codebase-snapshot report [options]
```

Prints what the snapshot says about itself: counts, layer breakdown, warnings, fingerprint.
It reads `manifest.json` and nothing else, so it is fast on any repository size — a 20 000-file
snapshot reports in about half a second. Requires an existing `manifest.json` (exit `1` if
missing); exits `0` otherwise. It does **not** check whether the snapshot is still true — that
is `validate`, which re-reads the repository and exits `1` on drift.

It takes `--cwd`, `--out-dir`, `--no-config`, `--format` and `--no-update-check`. The
generation settings are rejected, not ignored: `report --max-part-bytes 120k` exits `2` with a
message naming the commands that do accept it.

### `impact`

```bash
codebase-snapshot impact --diff main
codebase-snapshot impact --paths src/lib/jwt.ts,src/routes/login.ts --format json
```

Builds a live index from `manifest.json` when one is current, overlays changed and new files in
memory when the working tree has moved, or scans the confined working tree when no snapshot exists.
It resolves the change through the same import resolver the generator used and reports the
reverse-import closure (what imports the changed files, then what imports those) plus the tests that
directly import a changed or affected file. Test files are kept out of `affected[]` and listed in
`tests[]`, so the production blast radius is not inflated by every test that imports a barrel. It
never writes into the repository.

Use exactly one source for the change:

- `--diff <ref>` compares the working tree with that git ref, including staged, unstaged and
  untracked changes. A ref beginning with `-` is refused.
- `--paths <a,b>` treats the named repository-relative paths as the change. Absolute paths and
  `..` segments are refused.

The report separates what it knows: `changed[]` says whether each path is in the snapshot,
`affected[]` carries the distance and the exact import specifier for every hop, `tests[]` lists
candidate tests (never coverage), `unresolved[]` names repository-internal imports that did not
resolve (bare packages and Node built-ins are not counted), and
`warnings[]` says when the snapshot is dirty or the result was truncated. `--depth` (default 3,
max 8) bounds the reverse walk; `--max-results` (default 200, max 1000) bounds `affected[]`.

Exit `0` when the report was produced, `1` when the live index cannot be built or an existing
manifest is unreadable, and `2` for a usage error. `--format json` writes the stable report object to stdout; text mode writes the
human report to stderr, like every other human-facing command.

→ [Impact reports](impact.md): the field contract, resolution rules and what the report does not claim.

### `guard`

~~~bash
codebase-snapshot guard --changed
codebase-snapshot guard --paths src/auth.ts --format json
codebase-snapshot guard --hook claude < payload.json
~~~

Checks whether a change is complete: untouched consumers, candidate tests and affected routes,
minus everything the change already touched. It uses the same live index and import resolver as
`impact`, so no `generate` run is required. The report is bounded to 10 consumers, 5 tests and
5 routes; when it is cut, `truncated` is true and `omitted` records the counts.

`--hook <claude|copilot|codex|raw>` reads one JSON payload from stdin and writes the host-shaped
`additionalContext` to stdout, or `{}` when there is nothing to report. It is fail-open: an error
returns `{}` and a note on stderr, so a broken guard cannot fail an agent turn.

Exit `0` when the check ran (including a clean report and a hook returning `{}`), `1` when the
live index cannot be built or `--no-live` has no manifest, and `2` for a usage error.

→ [Change Guard](guard.md): hook setup for Claude Code, Copilot and Codex, and what it does not claim.

### `brief`

```bash
codebase-snapshot brief "how does authentication work?"
codebase-snapshot brief --diff main --copy
codebase-snapshot brief --paths src/router.ts --out notes/review.md --format pr-comment
```

Pack one redacted, bounded Markdown brief for a reviewer or a model. With a question it uses the
planner; with `--diff` or `--paths` it uses the impact report. The diff hunks pass through the
same redaction as every artifact, the trust envelope is stamped at the top, and every file that did
not fit is named rather than dropped. `--copy` copies the result, `--out` writes it inside the
repository, and `--format json` returns `{ markdown, usedTokens, files, omitted }` without
printing the Markdown first.

### `setup`

```bash
codebase-snapshot setup
```

The whole first run in one command, with defaults and no prompts. This is the same implementation
`--autopilot` uses, spelled as a command word:

1. Detects the project preset.
2. Writes `snapshot.config.json` — **only when the repository has none**. An existing config is
   kept byte for byte and the output says `Keeping …`. A data-only config is intentional: the MCP
   server and `serve` refuse executable repository code.
3. Adds `scripts.snapshot`, `scripts.snapshot:validate`, the `devDependencies` entry and the
   `.gitignore` entries, exactly as `init` does.
4. Installs dependencies with the package manager the repository already uses — a lockfile
   decides (`bun.lockb`, `pnpm-lock.yaml`, `yarn.lock`, otherwise npm). A failed install is a
   warning, not a dead end: the snapshot is still generated.
5. Generates through the normal `generate` command, so the summary, the output-directory guard and
   the `--format json` document are the ones a plain run produces.

```
🚀 Setup for: /path/to/repo
✅ Created snapshot.config.json (preset: nextjs)
   Added npm scripts: snapshot, snapshot:validate
   Added devDependency: codebase-snapshot ^0.24.0
   Added to .gitignore: /snapshot/, /snapshot.tmp/
⏳ Installing dependencies…
✅ Installed dependencies (npm install, 2.1s)
✅ Snapshot generated in 0.16s:
   - Tracked files: 121 included of 128 found — 7 skipped (binary 6, sensitive-file 1)
   …
   Next:  npm run snapshot
```

- `--no-install` skips step 4 — CI, an offline machine, or a lockfile you would rather no package
  manager touched.
- A directory with no `package.json` is not a package, so step 4 is skipped there too and says
  so. There is no dependency to add, and running the package manager anyway used to leave an
  empty `package-lock.json` at the repository root.
- `--dry-run` prints the plan and the config it would write, and writes nothing — including the
  `.git/hooks/pre-commit` that `--install-hook` would otherwise install.
- `--force` rewrites an existing config; `--preset`, `--include`, `--exclude`, `--out-dir`,
  `--max-part-bytes`, `--include-sensitive-files` and `--skip-artifacts` behave as they do for
  `generate` and `init`. `--only-artifacts` reaches the generation as itself rather than as a
  derived suppression list, so it can switch an artifact back on even when the kept config
  disables it.
- On a **kept** config, `--preset` cannot be applied: the file belongs to the repository and this
  run does not rewrite it. The run still exits `0`; text mode prints
  `⚠ --preset <name> was not applied: the existing config is kept.` and the setup document
  reports `"preset": null` with the same explanation in `setup.notes[]`. Edit the config, or run
  `init --force`, to change it.
- `--format json` emits **one** document:
  `{ "setup": { configPath, configReused, preset, scripts, dependency, gitignoreEntries, install, notes, hook }, "manifest": { … } }`,
  where `manifest` is the same object `generate --format json` writes. With `--dry-run` the
  document is the plan instead — `{ "dryRun": true, configPath, configReused, preset, install, configText }` —
  because nothing was written. If the generate fails, the document is
  `{ "error": { … }, "setup": { … }, "manifest": null }` and the exit code is the generate's: one
  document per invocation, a payload or an error, never a payload holding an error.
- If `outDir` holds files this tool did not write, `setup` still refuses to replace it (exit 1,
  naming the entries) after writing the config — the guard is not weakened by the convenience.
### `init`

```bash
codebase-snapshot init [options]
```

Detects the project and writes `snapshot.config.json` containing **every** setting at its
current value. It is a reference you can keep, not just a diff — there is no shorter variant,
because the file that documents the settings is the file you edit. JSON is deliberate: the MCP
server and `serve` refuse executable repository configs, so `init` never writes one.

It also has three side effects on files you own, and it says so when it does them:

```
✅ Created snapshot.config.json (preset: node-lib)
   Added npm scripts: snapshot, snapshot:validate
   Added devDependency: codebase-snapshot ^0.24.0
   Added to .gitignore: /snapshot/, /snapshot.tmp/
```

- `scripts.snapshot` and `scripts.snapshot:validate` are added to `package.json` if those keys
  are absent. Existing values are left alone, and the rewrite keeps the file's own indentation
  and line endings. Without a `package.json` it notes that scripts were not added.
- `codebase-snapshot` is added to `devDependencies` when no dependency field
  declares it yet. That is what puts a real copy in `node_modules` and stops `npm run
  snapshot` from resolving `@latest` out of the registry on every run. A range you already
  declared — including a pin to an older version — is never overwritten.
- `/<outDir>/` and `/<tmpDir>/` are appended to `.gitignore` if they are not already listed —
  anchored at the repository root, and naming the directories the config actually uses, so
  `--out-dir .context` ignores `/.context/` rather than `/snapshot/`;
  the file is created if missing, and entries already present are not duplicated.

### Going back

At a terminal, `init` asks five questions and every one of them can be revisited: **`←`** goes back
on a list or a text field, **`b`** on a list or a confirmation. `text` takes `←` alone because `b` is
a character you may be typing, and `confirm` takes `b` alone because `←`/`→` already mean yes/no.

Back steps to the previous question with your earlier answer still selected; back from the first one
returns to *"How should I set this up?"*. Answering **No** at the review steps back rather than
abandoning the run — Ctrl+C is how you abandon.

Nothing else in the repository is touched: no `AGENTS.md`, no `.claude/`, no `.cursor/`. In a
repository with a `package.json` and no config, `git status` shows the config and the
`BRIEF.md` scaffold as the new files.

Interactive by default; with `--yes` it accepts every default and never prompts, which is
what agents and release checks should use.

A new configuration is always `snapshot.config.json`, a plain JSON object with no imports. JSON
is the shape `mcp` and `serve` accept without executing repository code; request an executable
`.ts`/`.js`/`.mjs` file yourself only if you need function matchers. The file works even when
the package is only run through `npx` and never installed.

Related options: `--preset`, `--include`, `--exclude`, `--yes` and `--force`
apply to `init` and `setup` only. `init` also accepts `--dry-run`, `--max-part-bytes`, `--out-dir`,
`--include-sensitive-files`, `--skip-artifacts` and `--only-artifacts`, which it shares with
the commands that re-read a snapshot, and records their effect in the generated file. The
`Applies to` column is in the [options table](#options).

### `explain <path>`

```bash
codebase-snapshot explain src/server.ts
```

Answers "what would happen to this file?" — layer, kind, language, size, which part it lands
in, and the exact reason if it is skipped (`sensitive-file`, `binary`, `default-ignore`,
`excluded`, and the other reasons in [Troubleshooting](troubleshooting.md#a-file-is-missing-from-the-snapshot)).

Exit `0` whenever the path could be inspected, whether or not it would be included — the
answer is in the output. Exit `1` only when the command itself could not run.

This is the fastest way to debug a file that is unexpectedly missing from a snapshot.

With `--format json` the same answer is one object on stdout, with only the keys that apply:

```json
{
  "path": "src/math.ts",
  "exists": true,
  "included": true,
  "layer": "src",
  "kind": "other",
  "language": "typescript",
  "layerMatch": "function (custom predicate)",
  "bytes": 63,
  "lines": 3,
  "secretCount": 0,
  "secrets": [],
  "part": "part-001.md",
  "inclusionMode": "full"
}
```

| Key | Meaning |
| :--- | :--- |
| `path` | The path you asked about, relative to `--cwd` and with POSIX separators. |
| `exists` | Whether anything is on disk at that path. |
| `included` | Whether the scanner would include it in the next snapshot. |
| `reason`, `detail` | Why not, when `included` is `false`. The same strings `manifest.skipped[]` uses, plus `missing` and `not-discovered`. A path with no record of its own inherits the record of the nearest skipped ancestor directory, and `detail` names that ancestor — for example ``ignored by .gitignore — inherited from the skipped directory `ignored` `` or ``built-in ignore: directory "node_modules" (not descended) — inherited from the skipped directory `node_modules` ``. |
| `layer`, `kind`, `language` | The classification, present only when `included` is `true`. |
| `layerMatch`, `kindMatch` | Which rule chose the layer or kind. A glob is printed as written (`src/api/**`); a `RegExp` as its literal form (`/\.tsx$/i`); a function matcher, which is what the presets use, as `function (custom predicate)`. Absent when no rule matched and the `other` fallback was used. |
| `bytes`, `lines` | Size of the file on disk. |
| `encoding` | Present only when the file is not plain UTF-8 — `utf-16le`, `utf-16be` or `utf-8-lossy`. |
| `secretCount`, `secrets` | How many secret rules fire, and the first 20 as `{ rules, line }` — `rules` is every rule that matched that line, never the matched text. |
| `part` | The part filename from the last written manifest, or `null` when it is not in that snapshot. |
| `inclusionMode` | `full` or `preview`, when a part entry exists. |

When `included` is `false` the object stops after `path`, `exists`, `included`, `reason` and
`detail`.

### `diff <before> <after>`

```bash
codebase-snapshot diff ./snapshot-old ./snapshot
codebase-snapshot diff ./a/manifest.json ./b/manifest.json
```

Compares two snapshots and lists added, removed and changed files. Either argument may be a
snapshot directory or a `manifest.json`. Useful in review: "what changed in the context we
hand to the model?"

Comparison is per file (`relativePath` + `sha256`), so on its own it cannot see a run that
repacked the *same* sources differently. `diff` therefore also compares the two manifests'
`generator.version`, `config.digest`, content fingerprint, part count and layer totals, and
prints a `payload/configuration differs:` section when the file set is identical but the
emitted payload — or the configuration that produced it — is not. That covers `--large-file-bytes`
(a preview becomes a full body), the preview head/tail counts, redaction rules, artifact
selection and per-layer budgets, none of which move a source hash. The per-file lists and the
JSON fields `added` / `removed` / `changed` / `unchanged` are unchanged; the extra data is
under `payload` in `--format json`.

Manifests written before 4.0.5 have no `config.digest`. In that case `diff` compares the
content fingerprint and the part count only, and prints `configuration not compared: a
manifest has no config digest (written before 4.0.5).` rather than implying the settings match.

In `--format json` each statement in `payload.reasons` has a stable `payload.codes` entry beside
it — `schema-version`, `config-digest`, `config-digest-missing`, `generator`, `fingerprint`,
`parts-count`, `layer-changed` — so a program can branch on what changed without matching English.

`diff` deliberately does **not** read the project configuration: it answers a question about two
files and importing a config would execute repository code to do it. The paths it prints are masked
with the built-in rules (the library form, `compareManifests(before, after, secretRules)`, takes
your resolved rules). A project-specific token that a manifest recorded *before* you declared it in
`secretRules` can therefore still appear in a comparison of that old manifest — regenerate it, and
every later manifest carries the masked path.

### `describe`

```bash
codebase-snapshot describe              # human-readable
codebase-snapshot describe --format json # machine-readable contract
```

Prints the tool's complete contract: the supported invocation, an ordered workflow, every
command, every option with its default, the exit-code meanings, all presets, the artifact
list, config filenames, output layout, safety rules and a troubleshooting table. The JSON
form is what an agent should read instead of `--help`. See [Using this with an AI
agent](agent.md).

### `update`

Ask the npm registry whether a newer release exists, and print the version it compared against:

```bash
npx codebase-snapshot@0.24.0 update          # is this build current? print the answer
npx codebase-snapshot@0.24.0 update --format json
```

```text
You are on codebase-snapshot 0.20.13, and the registry publishes 0.20.13. No update is available.
```

Exit `0` when the installed version is current, `1` when a newer release exists, `2` when the
registry could not be reached. It always asks — the cache is bypassed — and it works without a
terminal, so a script can branch on the exit code. Set `CODEBASE_SNAPSHOT_REGISTRY_URL` to a
mirror's `latest` document to check against something other than npmjs.org.

You do not have to run it: an interactive command prints the same notice after its own work, unless
`--format json`, `--no-update-check`, a pipe or CI is in play. That notice is cached for a day when it
finds a release, an hour when it finds none, and five minutes after a failed request.

### `skill`

```bash
codebase-snapshot skill                     # print on stdout
codebase-snapshot skill --install           # write all three registries
codebase-snapshot skill --install --target claude
codebase-snapshot skill --install --with-mcp
```

Prints or installs the bundled agent skill. Installation writes
`.agents/skills/codebase-snapshot/SKILL.md`, `.claude/skills/codebase-snapshot/SKILL.md` and
`.cursor/rules/codebase-snapshot.mdc`; `--target` limits it to one registry. All three are
**registries keyed by skill name**, so the file cannot be mistaken for your own documentation.
`--with-mcp` merges one `codebase-snapshot` entry into `.mcp.json` without removing other servers
and keeps an existing different entry, with a note.

It does not write `AGENTS.md`. That file is your project's agent contract — build commands,
conventions, house rules — and a tool has no business editing it. If you want the skill
there, print it and paste it:

```bash
codebase-snapshot skill >> AGENTS.md
```

Whatever the install *creates* is appended to `.gitignore` in the same run, so a one-line
command does not leave three untracked files behind. Re-running is idempotent, and a file that
already existed is never ignored. `--format json` reports what was created, updated or
unchanged, plus the ignore entries it added.

Printing goes to **stdout** so it can be redirected: `codebase-snapshot skill > SKILL.md`.

### `mcp`

```bash
codebase-snapshot mcp                 # serve the current directory over stdio
codebase-snapshot mcp --cwd <path>    # serve another repository
```

Serves the repository to a Model Context Protocol client over stdio: 7 tools, `snapshot://`
resources and seven prompts, with live reads by default. Stdout carries JSON-RPC messages and nothing else; every note goes to
stderr. It speaks both protocol eras — the legacy `initialize` handshake and the stateless
`2026-07-28` revision — and answers whichever the client starts with. With `--http`, modern
requests carry `MCP-Protocol-Version`, `Mcp-Method` and (for named calls) `Mcp-Name`;
mismatches are refused with `-32020` before dispatch.

`--cwd` is the only directory it will read. A tool's `root` argument can name a sub-directory of it
and nothing outside, symlinks included. It never installs packages and never writes a config file.

There is no `--format` here, because stdout *is* the protocol stream. The full tool list, resource
URIs and protocol versions appear in [the MCP server guide](mcp.md) and in
`describe --format json` under `mcp`.

## Options

An option a command does not accept is **rejected**, not ignored: exit `2` and a message
naming the commands that do accept it. The narrowest scopes say so in the table: *skill only*
for the two install flags, and the init-and-setup flags list both commands.

| Option | Type | Default | Applies to | Meaning |
| :--- | :--- | :--- | :--- | :--- |
| `--cwd <path>` | path | current directory | generate, validate, report, impact, guard, brief, explain, init, setup, skill, mcp, health, serve | Repository to operate on. Must exist and be a directory. `diff` and `describe` take no `--cwd`; for `mcp` it chooses the one repository the server serves. |
| `--out-dir <path>` | path | `snapshot` | generate, validate, report, impact, guard, brief, explain, init, setup, health | Where the snapshot is written or read. May be absolute. |
| `--max-part-bytes <n>` | size | `307200` (300 KB) | generate, validate, init, setup | Hard ceiling per markdown part. Accepts `120k`, `1.5mb`. Minimum 4096. |
| `--max-part-tokens <n>` | size | unset | generate, validate, setup | A per-part ceiling in **tokens**, for a context window rather than a disk. Narrows `--max-part-bytes` to the equivalent byte count (`tokens × 4`); the smaller of the two ceilings always wins, and both are recorded in the manifest. Accepts `32k`. Minimum 1024 — below that it is a usage error, not a value quietly raised to the floor. The byte ceiling is what is enforced: `estimatedTokens` is an estimate, and a part whose estimate exceeds the token ceiling is named in a warning rather than silently accepted. |
| `--large-file-bytes <n>` | size | the part budget (307200) | generate, validate, explain, setup | Above this, a file becomes a head/tail preview. It may not exceed `--max-part-bytes`: a file between the two could not fit a part. |
| `--max-monolith-bytes <n>` | size | unset | generate, validate, setup | Skip the single-file monolith when it would exceed this. |
| `--brief <path>` | path | unset | generate, validate | The owner-written half of `PROMPT.md`: `Stakes`, `The system`, `What came before`, `The bar`, `Calibration`. Unknown headings are kept as Owner notes; measured headings cannot be redefined; the file is digested, so editing it is drift. |
| `--remote <url>` | url | unset | generate | Fetch a repository instead of scanning the current directory. https only, public addresses only, shallow clone; the manifest records the URL and the commit. See [remote](remote.md). |
| `--ref <branch>` | string | unset | generate | With `--remote`: the branch or tag to clone. |
| `--allow-private` | flag | off | generate, serve | With `--remote`: allow private addresses and `file:` URLs. Refused by default. |
| `--keep-clone` | flag | off | generate | With `--remote`: keep the temporary clone and print where it is. |
| `--http` | flag | off | mcp | Serve MCP over HTTP (Streamable HTTP: POST a JSON-RPC message to `/mcp`) instead of stdio. Loopback by default; a bearer token is generated and printed unless `--token` or `--no-auth` is given. Health endpoint: `GET /healthz`. |
| `--port <n>` | string | `4789` | mcp, serve | `mcp --http`: port to bind. `0` picks an ephemeral port and prints it. |
| `--host <addr>` | string | `127.0.0.1` | mcp, serve | `mcp --http`: address to bind. Anything other than loopback requires a token; `--no-auth` is refused there. |
| `--token <secret>` | string | generated | mcp, serve | `mcp --http`: bearer token clients must send. Generated per run when omitted. |
| `--no-auth` | flag | off | mcp, serve | `mcp --http`: accept requests without `Authorization`. Refused on a non-loopback bind. |
| `--allow-origin <list>` | list | unset | mcp | `mcp --http`: comma-separated extra CORS origins. Loopback origins are always allowed. |
| `--all-members` | flag | off | health | Audit every snapshot a `--workspace` run wrote, not only the one at `outDir`. The combined score is the weakest member. |
| `--deep` | flag | off | health | Replay every full body from the source bytes on disk and compare it with the part. The only allowed difference is a redaction marker. Off by default because it re-reads the repository. |
| `--strict` | flag | off | health | `health` only: exit 2 when a critical check fails, and 1 when a warning is the only thing left. Without it a critical check exits 1 and warnings exit 0. |
| `--mode <command>` | string | unset | generate, validate, report, impact, guard, brief, explain, init, setup, diff, describe, skill, mcp, health, update, serve | Select the command when no command word is given. A command word and `--mode` must name the same command; a contradiction is a usage error (exit 2). |
| `--no-update-check` | flag | off | all commands except `update` | Skip the check for a newer published version. Already skipped when stdout is not a terminal, in CI, in a JSON invocation, and in `mcp`, which makes no network requests. `update` exists to contact the registry, so it has no check to skip. |
| `--prompt-task <task>` | string | `audit` | generate, validate | `audit`, `review` or `explain` — which job the brief is written for. Changes the opening section, not the standard. |
| `--budget-tokens <n>` | count | unset | generate | Fit the snapshot into n tokens by selecting whole files (entry points, then the most-imported). Records a `budget` block; the rest are `not-selected`. See [budget](budget.md). |
| `--sign` | flag | off | generate | Sign `manifest.json` with Ed25519 and write `signature.json`. Key from `SNAPSHOT_SIGNING_KEY`, else generated (trust on first use). See [signing](signing.md). |
| `--only <globs>` | list | unset | generate, validate, explain | Comma-separated globs to include: **replaces** the config `include` list for this run. |
| `--ignore <globs>` | list | unset | generate, validate, explain | Comma-separated globs to exclude: **adds to** the config exclude list for this run. Both are part of the config digest, so `validate` needs the same flags. |
| `--remove-empty-lines` | flag | off | generate, validate | Drop blank and whitespace-only lines from emitted bodies. Line numbers no longer match the source; every affected file records `emptyLinesRemoved: true` and the brief says so. |
| `--strip-comments` | flag | off | generate, validate | Remove comment text from JavaScript/TypeScript bodies. Newlines are kept, so line numbers do not move; files record `inclusionMode: "comments-stripped"`. |
| `--workspace <a,b>` | list | unset | generate | One snapshot per member under `<outDir>/<name>`, plus `WORKSPACE.json`. Exits 1 if any member failed. See [workspaces](workspace.md). |
| `--pack <mode>` | string | unset | generate, validate | Also write one full-repository file: `single` (markdown), `xml` or `json`. Unset keeps the `--include-monolith` pair. |
| `--slice <question>` | string | unset | generate | Narrow the snapshot to what the retrieval planner picks for this question. Records a `slice` block and `skipped[]` reasons `not-selected`. See [slices](slice.md). |
| `--slice-tokens <n>` | count | `30000` | generate | The token budget for `--slice`. |
| `--delta <path>` | path | unset | generate | Narrow the snapshot to what changed since a base snapshot, plus the one-hop importers. Unchanged files are recorded in `delta.unchanged` and `skipped[]`. See [delta](delta.md). |
| `--include-diffs` | flag | off | generate, validate | Also write `reports/diff.md`: the unstaged and staged diff, with the commands, bounded to 200 KiB. Absent when the tree is clean; outside a git repository the run warns and writes nothing. |
| `--include-logs <n>` | count | unset | generate, validate | Also write `reports/log.md`: the last n commits (1–500), one line each; outside a git repository the run warns and writes nothing. |
| `--token-tree` | flag | off | generate, validate | Also write `reports/tokens.md`: per-file token estimates sorted by cost, with directory rollups. |
| `--max-parts <n>` | count | unset | generate, validate | **Experimental.** Grow the per-part budget until the snapshot has at most `n` parts, so the file count stays fixed as the code grows. The budget it settles on is recorded in `manifest.budgets.maxPartBytes` and may exceed `--max-part-bytes`; a warning says so. `0` is a usage error. |
| `--attachment-slots <n>` | count | `10` | generate | Files the destination accepts in one message; `0` means no limit. `PROMPT.md` plans the delivery against it — which parts to attach, what to leave behind, and the `--max-part-bytes` value that would merge them. It changes no part and no file, so it is recorded in the manifest but is not part of the config digest. |
| `--include-monolith` | flag | off | generate, validate, setup | Also write `full-codebase.json` and `full-codebase.md`. |
| `--include-sensitive-files` | flag | off | generate, validate, explain, init, setup | Emit `.env`, `*.pem`, `.npmrc` and similar. Off by default; they are reported as skipped. |
| `--skip-artifacts <names>` | list | unset | generate, validate, init, setup | Comma-separated artifacts to omit. |
| `--only-artifacts <names>` | list | unset | generate, validate, init, setup | Write *only* these, and **turn on** any this names: a config with `artifacts: { audit: false }` still gets `reports/audit.md` from `--only-artifacts audit`, because "only these" is a statement about the whole selection rather than a suppression list. Cannot be combined with `--skip-artifacts`. |
| `--format <text\|json\|markdown\|pr-comment>` | enum | `text` | generate, validate, report, impact, guard, brief, explain, init, setup, diff, describe, skill, health, update | `json` writes a pure JSON payload to stdout. `impact` and `brief` also accept `markdown`; `pr-comment` renders the same brief with collapsible sections. Every command except `mcp` and `serve` honours `--format` — stdout there is the JSON-RPC protocol stream. |
| `--sarif` | flag | off | generate, validate, setup | Also write `reports/audit.sarif`: the redaction findings as SARIF 2.1.0, for upload to GitHub Code Scanning. The artefact carries the path, the line and the rule — never the value. Works with `--skip-artifacts audit`, because a CI gate does not read markdown. Rule ids are fixed per rule name, so adding a custom rule never re-points an existing alert. |
| `--skeleton` | flag | off | generate, validate, setup | Emit signatures instead of bodies: each function or method body becomes `{ /* ... */ }` in place, so formatting and comments around it are untouched. Covers `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs`; `.d.ts` files are left alone because they are already declarations. The summary still describes the whole file, and affected entries carry `inclusionMode: "signatures"`. `--include-monolith` still writes the whole body, so the monolith's `inclusionMode: "full"` stays true. |
| `--changed-since <ref>` | git ref | unset | generate, validate, explain | Include only files changed since this ref, plus untracked ones. Every other file is recorded in `manifest.skipped[]` with reason `unchanged` and is never opened. `validate` re-resolves the scope: a skipped file that has changed since is reported as drift, and one that has not is left alone — and with `--with-dependents`, so is a file that now imports one that changed. `explain` answers with the same rule. A ref beginning with `-` is refused. |
| `--diff <ref>` | git ref | unset | impact, guard, brief | Compare the working tree against this ref for the impact report or change brief. Includes committed, staged, unstaged and untracked changes relative to it. Mutually exclusive with `--paths`; a ref beginning with `-` is refused. |
| `--paths <a,b>` | list | unset | impact, guard, brief | Comma-separated repository-relative paths to treat as the change. Absolute paths and `..` segments are refused. Mutually exclusive with `--diff`. |
| `--depth <n>` | count | `3` | impact, guard, brief | Reverse-import hops to follow for the impact report or change brief. Minimum 1, maximum 8. |
| `--max-results <n>` | count | `200` | impact, guard, brief | Maximum files in `affected[]`. Minimum 1, maximum 1000; a hit sets `truncated` and adds a warning. |
| `--no-cache` | flag | off | impact, guard, brief | Bypass the optional OS live-index summary cache. No cache file is written, and nothing is ever written inside the repository. |
| `--no-live` | flag | off | impact, guard, brief | Require the generated snapshot instead of building or overlaying the live index. |
| `--tests-paths` | flag | off | impact | Print candidate test paths, one per line, instead of the report. |
| `--run` | flag | off | impact | Run the repository's own Vitest, Jest or `node --test` entry against the candidate tests. Uses `shell: false`; a build or test configuration change adds a full-suite warning. |
| `--precise` | flag | off | impact | Add compiler-resolved symbol references to the report. Requires the live index. |
| `--include-imports` | flag | off | impact | Add outgoing dependencies of every changed file. |
| `--include-cycles` | flag | off | impact | Add import cycles in the impacted subgraph. |
| `--hook <client>` | enum | unset | guard | Read one hook payload from stdin and shape the response for `claude`, `copilot`, `codex` or `raw`. Fail-open: an error returns `{}` and a stderr note. |
| `--changed` | flag | off | guard | Check the working tree against `HEAD`. This is the default when `--hook` is not given. |
| `--max-chars <n>` | count | `1200` | guard | Cap the model-facing hook text. Minimum 200, maximum 10000. |
| `--copy` | flag | off | brief | Copy the finished brief to the platform clipboard. |
| `--out <path>` | path | unset | brief | Write the brief to this repository-relative path. A path that resolves outside the repository is refused. |
| `--max-tokens <n>` | count | `12000` | brief | Budget for the selected source windows. The trust/impact/diff preamble and the omission list are not counted; `usedTokens` reports the whole document and `overBudget` is true when it exceeds this number (see [briefs](brief.md)). |
| `--lines-per-file <n>` | count | `80` | brief | Line window per file in the brief. |
| `--include-tests` | flag | off | brief | Include candidate test files. |
| `--with-mcp` | flag | off | skill | With `skill --install`, merge a `codebase-snapshot` server entry into `.mcp.json` without clobbering other servers. |
| `--staged` | flag | off | generate, validate, explain | Include only files staged for the next commit. The bytes are read from the **index**, not the working tree, so a file with staged changes plus later unstaged edits is snapshotted at what `git commit` will write; a staged deletion is recorded in `manifest.skipped[]` with reason `deleted`. |
| `--with-dependents` | flag | off | generate, validate, explain | With either of the two above, also include the files that import a changed one — a one-hop closure, not a transitive walk. Needs a scope; alone it is a usage error. |
| `--install-hook` | flag | off | init, setup | Write `.git/hooks/pre-commit` so a commit is refused while the snapshot is out of date. The hook checks the `outDir` the config names, so it works for a project that does not use `snapshot/`. An existing hook is never replaced; the note says what to add to it instead. |
| `--dry-run` | flag | off | generate, init, setup | Compute everything, print it, write nothing. |
| `--watch` | flag | off | generate | Regenerate on every change until interrupted. Redaction and parsing are cached per file across runs in the same process, keyed on the content hash, so a one-file edit regenerates from that one file instead of from the whole repository. The cache is memory only and is dropped when the process exits. |
| `--autopilot` | flag | off | generate | Set the project up without asking — config, `.gitignore`, npm scripts, devDependency, install — then generate. Never overwrites an existing config; refuses an empty directory (exit `1`); contradicts `--no-config` (exit `2`). |
| `--no-install` | flag | off | setup, generate `--autopilot` | Skip the dependency install. Anywhere else it is a usage error, because it would change nothing. |
| `--no-config` | flag | off | generate, validate, report, impact, guard, brief, explain, diff, health, mcp | Ignore every `snapshot.config.*` file and run on the built-in defaults. `diff` never loads a config anyway and accepts the flag for consistency; `mcp` uses it when a repository config cannot be read or should not be trusted. |
| `--discovery <mode>` | enum | `auto` | generate, validate, explain, setup | How files are found: `auto` lists through git when git works and refuses when a `.git` directory cannot be listed; `git` requires git; `walk` scans the tree and reads `.gitignore` files directly. The escape hatch for a broken `.git`. |
| `--preset <name>` | name | detected | init, setup | Force a preset instead of detecting one. |
| `--include <globs>` | list | unset | init, setup | Allow-list recorded in the generated config. |
| `--exclude <globs>` | list | unset | init, setup | Exclude globs recorded in the generated config. |
| `--yes` | flag | off | init, setup | Never prompt; accept every default. |
| `--force` | flag | off | init, setup | Replace an existing JSON-family config in place. An executable `.ts`/`.js`/`.mjs` config is refused, naming the file to remove. |
| `--install` | flag | off | *skill only* | Write the skill into the repository instead of printing it. |
| `--target <name>` | enum | `all` | *skill only* | `agents`, `claude`, `cursor` or `all`. |
| `-h`, `--help` | flag | — | every command | Print usage. |
| `-v`, `--version` | flag | — | every command | Print the version on stdout: a bare `v`-prefixed semver (for example `v1.2.3`), with no package name. |

The artifact and size options apply to `validate` and `explain` as well as `generate` because
those commands re-derive the configuration: pass the selection you generated with and the
comparison is like for like. `validate --skip-artifacts parts` on a snapshot built without parts
therefore agrees, while the same flag on a full snapshot reports a config mismatch.

`validate` accepts artifact and transform flags **only for digest parity**; it never writes a
report, part, monolith or SARIF file. It is a read-only command even when passed `--sarif`,
`--include-diffs` or `--include-logs`.

The same rule applies to the compression and scope options. `--skeleton`, `--sarif` and
`--max-part-tokens` are recorded in `manifest.config.digest`, so `validate` accepts them too —
without that, a snapshot generated with `--skeleton` could not be validated at all, and passing
the flag to `validate` was rejected as a flag that "does not apply to validate". `--changed-since`,
`explain` accepts only flags that can change a per-file answer: the scope flags, `--out-dir`,
`--large-file-bytes` (it reports the inclusion mode `generate` would choose), and the
discovery/sensitive-file settings. Partitioning and artifact-selection flags are rejected rather
than accepted as no-ops.

`--staged` and `--with-dependents` are accepted by `validate` and `explain` because they decide
which recorded `unchanged` skips are re-checked and what `explain` answers about one file.

`report` takes none of the generation settings: it reads the manifest and prints what is there,
so a generation setting would change nothing — which is why it no longer accepts them as silent
no-ops. `report --max-part-bytes 120k` exits `2` with a message naming the commands that do
accept it. A flag that parses and does nothing is the silent fallback this table exists to
prevent.

Every option also accepts the `--option=value` form. That form is required for negative
numbers, which otherwise look like flags.

### `--mode`

`--mode <command>` names the command instead of passing it positionally, which is handy when
a wrapper builds the argument list. `--mode validate` and `codebase-snapshot validate` are the
same run. With `--mode`, the remaining positionals are that command's arguments, so
`--mode explain src/server.ts` and `--mode diff old-snapshot snapshot` work the same way the
positional form does.

It accepts the sixteen commands plus the `check` alias — the seventeen names the error lists — and it is
deliberately strict: asking for two different commands is an error rather than a silent winner.

```
❌ --mode validate contradicts the command "generate". Pass one or the other.
❌ Unknown --mode "bogus". Expected one of: generate, validate, check, report, impact, guard, brief, init, setup, explain, diff, describe, skill, mcp, health, update, serve.
```

`describe` does list `--mode` in its option table (`appliesTo` names every command that accepts it),
but `--help` does not: the positional form is the documented one for people, and the flag exists
for wrappers and for the contract.

## Exit codes

| Code | Meaning |
| :--- | :--- |
| `0` | Success. For `validate`/`check`, no drift. |
| `1` | Drift detected, generation refused or failed (nothing was written), or the state the command needed was not there. |
| `2` | Usage error: unknown flag or command, an option the command does not accept, bad value, wrong argument count. Also a bare first run that needs an answer and has no terminal, `update` when the registry is unreachable, and `health --strict` on a critical failure. |

`1` covers the cases where the tool did the right thing but the state is not what you wanted
— drift, a refused output directory, an unparseable config, or `update` finding a newer release.
`2` means the invocation itself was wrong (bad flag/value, wrong argument count), an unconfigured
bare first run had no terminal, `update` could not reach the registry, or `health --strict` saw a
critical failure; retrying unchanged will usually fail the same way. `serve` exits `0` on clean
shutdown and `1` on a startup/runtime failure; its `--port` usage errors exit `2`. `update`
returns `0` when already current, `1` when a newer version exists, and `2` when the registry is
unreachable — read its own section above for the exact contract.

## Output streams

- **stdout** carries the payload. With `--format json` it is pure JSON, safe to pipe into
  `jq` or `JSON.parse`.
- **stderr** carries progress, the human summary, warnings and errors.
- **In text mode the human result is on stderr, and stdout is empty** — for most commands.
  `report`, `explain`, `diff`, `validate`, `describe`, `setup` and `generate` print their
  answer and progress to stderr, so redirecting `command > file.txt` writes an empty file in
  text mode; use `--format json` when you want the output on stdout. The exceptions are
  `skill` without `--install` (the skill itself), `brief` (its Markdown review pack),
  `impact` with `--tests-paths` or `--format markdown`, and the `--help` / `--version`
  paths. `mcp` uses stdout for the JSON-RPC protocol.

A failing invocation still writes one JSON document to stdout, so an agent never has to parse an
empty string:

```json
{ "error": { "message": "Manifest not found at /repo/snapshot/manifest.json. Run generate first.", "exitCode": 1 } }
```

The human line stays on stderr and the exit code is unchanged — `{ error: … }` is an addition, not a
replacement. A successful run never carries an `error` key.

So `codebase-snapshot describe --format json > contract.json`,
`codebase-snapshot validate --format json | jq .drift` and
`codebase-snapshot report --format json || jq -r .error.message` all work.

## Update notice

Once a day, after a command finishes, `snapshot` asks the npm registry whether a newer version is
published and prints two lines on stderr if there is one:

```
↑ codebase-snapshot 0.9.8 is available — you have 0.9.7.
  npm install -g codebase-snapshot
```

The second line names the command that would actually replace *this* copy: `-g` for a global
install, a plain `npm install codebase-snapshot@latest` when the package is a dependency of the
project being worked in, and `npx -y codebase-snapshot@latest` when it was reached through `npx` —
a global install would leave a second copy shadowing the pinned one.

The request goes to `registry.npmjs.org/codebase-snapshot/latest` and carries no identifier of any
kind. Its answer is remembered for 24 hours when it names a newer release — the upgrade command is
already known — and for one hour when it says you are current, because that is the only answer a
new release can change. A **failed** request is remembered for five minutes: long enough that a
hostile network is not retried on every run, short enough that one transient failure does not look
like "you are current" for an hour. It is skipped when stdout is not a terminal, in CI, in any
`--format json` run, in `mcp` (whose server makes no outbound connections at all), and in
`--version`.

If the notice never appears and you want the answer now, `snapshot update` asks directly, bypasses
the cache and prints the comparison even when it is "current" (see [`update`](#update)).

`--no-update-check` or `CODEBASE_SNAPSHOT_NO_UPDATE_CHECK=1` turns it off entirely.

## Examples

```bash
# The common path
npx codebase-snapshot generate

# A tighter budget for a small model context, in a separate directory
npx codebase-snapshot generate --out-dir .context --max-part-bytes 120k

# Just the code parts, no reports
npx codebase-snapshot generate --only-artifacts parts,manifest

# One file per part, with everything else left alone
npx codebase-snapshot generate --only-artifacts parts

# Why is this file missing?
npx codebase-snapshot explain src/generated/schema.ts

# What changed between two snapshots?
npx codebase-snapshot diff old-snapshot snapshot

# Non-interactive setup, then a JSON dry run to inspect the result
npx codebase-snapshot init --yes
npx codebase-snapshot generate --dry-run --format json | jq .config

# Keep the snapshot fresh while editing
npx codebase-snapshot generate --watch

# Give an agent everything it needs
npx codebase-snapshot skill --install
```
