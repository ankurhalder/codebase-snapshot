# AGENTS.md

Guidance for AI agents working **in this repository**, and for agents that consume the
published package.

## Consuming the package

The package ships its own agent skill and a machine-readable contract. Do not guess commands:

```bash
npx codebase-snapshot describe --format json   # the full contract
npx codebase-snapshot skill                   # the skill, on stdout
npx codebase-snapshot skill --install         # into .agents, .claude and .cursor
```

Read [docs/agent.md](docs/agent.md) first. In short: `setup` — config, scripts, dependency, install
and generate in one command — or step by step: `init --yes` → `generate` → `validate`.
`generate --autopilot` is the same one-command path from the default command.
Pin an exact version — `npx codebase-snapshot --version` prints the current one — when the same version must run everywhere.

**The bare command is not the safe default for a machine.** In a project with no configuration,
`npx codebase-snapshot` with no command word asks one question, and with no terminal it exits `2`
instead of generating with defaults nobody chose. That is deliberate (see rule 1 below): name what
you want — `generate`, `--autopilot`, or `init --yes` — rather than retrying the same command.

`skill --install` deliberately does **not** write `AGENTS.md`. That file is a repository's own
agent contract, and this tool has no business editing one — it installs into the three registries
keyed by skill name and gitignores the three skill files it creates (`.mcp.json` merged by
`--with-mcp` is project config and is not ignored). An agent file that wants the skill in it
should paste the output of `skill`, so the commit belongs to that repository.

The installable skill's canonical text lives in `src/agent/skill.ts` and is rendered by
`codebase-snapshot skill` — do not hand-edit a generated copy.

If the agent runs inside an MCP client, `npx codebase-snapshot mcp` serves the repository as 7
tools over stdio instead of shelling out. Reads are live by default: uncommitted edits and new
files are overlaid in memory, and a generated snapshot is optional. Excluded and redacted content
stays out of context. See [docs/mcp.md](docs/mcp.md).

## Working in this repository

**Stack.** TypeScript (strict, `noUnusedLocals`, `noUnusedParameters`, ES2022, NodeNext),
bundled with tsup to ESM + CJS + type definitions. Tests use `node --test`. The only runtime
dependency is `typescript`; keep it that way — the zero-dependency property is a feature.

**Layout.**

| Path | Contains |
| :--- | :--- |
| `src/index.ts` | `generateSnapshot`, the public surface, output-directory guards |
| `src/cli.ts` | argument parsing, every command, exit codes |
| `src/config.ts` | config discovery, validation, `resolveConfig` |
| `src/scanner/` | file collection, git info, ignores |
| `src/ast/` | TypeScript parsing and the language profiles |
| `src/presets/` | the 25 presets and detection |
| `src/partitioner/` | budgeting and part rendering |
| `src/wizard/` | interactive setup and the config template |
| `src/agent/` | the machine contract and the bundled skill |
| `src/mcp/` | the MCP server: protocol, transport, tools, resources, prompts |
| `src/validator/` | drift detection |
| `tests/` | unit and integration suites |

**Rules that are load-bearing — do not break them:**

1. **No silent fallbacks.** An unknown preset, an unparseable config, an invalid budget and an
   unrecognised flag are all hard errors. If a setting cannot be applied, say so.
2. **Never destroy user data.** The output directory is only replaceable when this tool wrote
   it, and the proof is evidence rather than a filename: `.codebase-snapshot` is a JSON record
   (generator, schema version, run id, state, manifest digest, inventory of every file written)
   and the directory may contain nothing outside that inventory. A hand-written marker whose
   recorded digests do not match the directory is not evidence. When Windows or OneDrive will
   not rename a directory whose handle someone else holds, the swap removes that
   guard-cleared directory and replaces it in place — the same rule by a different mechanism,
   and only after the marker has been checked.
3. **Never leak secrets.** Sensitive files stay out unless explicitly requested; redaction masks
   only the matched span and no excerpt of a matched line reaches an artifact.
4. **Progress to stderr, payload to stdout.** `--format json` must keep stdout parseable.
5. **The contract must not lie.** `describe` is generated from code, and a test compares its
   defaults against a real `generate --dry-run` manifest. Update both together. A file's
   `inclusionMode` says *what was written*, `truncationReason` says *which rule removed the
   bytes*, and `omittedRanges` says *where*: a preview with no reason is a lie of omission,
   and `verifyInMemory` fails the run for it.
6. **Nothing disappears without a recorded reason.** Every scanned path is in `files[]` or in
   `skipped[]`, and `verifyInMemory` asserts it. If you add a path that can be dropped, add its
   skip record in the same change.

**Before you commit.**

```bash
npm run check     # lint + typecheck + tests
npm run build
```

`npm test` runs the suite through `scripts/test-run.mjs`: it points `TEMP`/`TMP`/`TMPDIR` at
one scratch root and deletes that root when the run ends, so a test that forgets its cleanup
leaves nothing behind. Create scratch trees with `makeTempDir(t, prefix)` from
`tests/helpers/temp.js` so the test's own `t.after` removes them.

`scripts/lint.mjs` enforces LF endings, no `any` in `src`, console usage only in
`src/cli.ts`/`src/bin.ts`/`scripts/`, and comment/formatting rules. `npm run verify` is the
full release gate: read its definition in `package.json` rather than a copy of it here — it
chains `check`, the workflow check, `sync-docs --check`, the site build and its link/audit
checks, `readme-lint` and `pack-check`.

**Windows note.** The repository ships `.gitattributes` with `eol=lf`; a checkout with
`core.autocrlf=true` will otherwise fail the lint rule on untouched files.

## Versions

**The current line is the one `package.json` declares**; `PUBLISHED` records what the registry
carries. `0.21.0` was the breaking milestone that replaced the 27-tool MCP surface with seven
focused tools and made `impact` and `brief` usable without a prior `generate`. Every change ships
as its own version — `0.22.0`, `0.22.1`, `0.23.0`, `0.24.0`, and so on. The number is not the promise; the
changelog entry is. Never `1.0.0`. `sync-docs` keeps every marked surface at the same value, and
`pack-check` fails when the lockfile disagrees.

Tags are created for every version, and `main` carries every commit. **npm publication normally
happens only at `x.y.0`** (`0.13.0`, `0.14.0`, …): the registry stays clean while the repository
keeps a complete, buildable history. `publish-train.yml` exists for republishing a specific tag;
it is not used for routine patches.

The `0.20` line was the deliberate exception while it was current: it was patched in place at the
maintainer's request and may still be published and pinned. `0.21.0` closed that patch line.
`0.22.1` was a one-off patch release approved by the maintainer after the audit fixes, and the
`0.22.2`–`0.22.6` follow-ups were also published in place; that line is an exception alongside
`0.20`, and every other line still needs an explicit maintainer decision to publish a patch.

`PUBLISHED` records the last published version the registry carries, and `sync-docs` pins every
`npx codebase-snapshot@x.y.z` example to **that**, not to the version being built — a pin to an
unpublished patch is a command that 404s. Update `PUBLISHED` in the same commit that publishes a
milestone; a test fails if a doc pin and `PUBLISHED` disagree.

**Docs, site and wiki are three surfaces of one release.** `README.md` and `docs/*.md` are the
source; `npm run site` renders them into the deployed site. The wiki is a separate git repository,
so it is updated in the same release, not later. `npm run check:docs` clones the live wiki and
checks the version labels, every copyable pin, every sidebar page, internal links and the MCP
transport rules against the deployed site's Markdown twin. `docs-sync.yml` runs it after the
Pages deployment and daily; a stale wiki is a red workflow, not a silent omission. The check is
network-only by design and is not part of the offline `npm run verify`.

## Conventions

- Commits: `type: summary` (`feat`, `fix`, `docs`, `ci`, `chore`), with a body explaining the
  *why* and what was verified. Breaking changes get a `!`.
- Documentation changes belong with the behaviour change, in the same commit.
- Prefer a narrow fix with a test over a broad refactor without one.
