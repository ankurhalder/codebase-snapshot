# codebase-snapshot vs repomix

Both tools answer the same question — *how do I hand a whole repository to a model that cannot
clone it?* They disagree about almost everything else. This page states where each one is the
better choice, including where repomix clearly is.

> Written by the author of `codebase-snapshot`. Numbers are the maintained project's own claims at
> the time of writing, and the comparison is deliberately unkind to this project where it deserves
> it.

## The short version

**repomix** packs a repository into an AI-friendly file, or several with `--split-output`. It is the
established tool in this space by a wide margin — tens of thousands of stars, an MCP server, remote
repository URLs, a token budget that fails a build, and an ecosystem of integrations.

**codebase-snapshot** produces *size-budgeted parts* rather than one file, and treats the snapshot
as something that can go stale and be proven current. Its distinguishing features are a hard byte
ceiling per part, deterministic output, and `validate`.

If you want the most popular, most integrated tool: **use repomix.**

## Side by side

| | codebase-snapshot | repomix |
| :--- | :--- | :--- |
| Output shape | Multiple parts, each under a hard byte budget, plus a JSON manifest | One packed file (XML, Markdown or JSON), or several with `--split-output <size>` |
| Size control | **Yes** — `maxPartBytes` is a per-part byte ceiling; a file that cannot fit one part becomes a head/tail preview listed in `incomplete[]` | `--split-output <size>` splits by output size, and `--token-budget <n>` exits non-zero above a token count |
| Reproducible output | Parts are byte-identical across runs; a fingerprint covers them | Content is stable; no published determinism guarantee |
| Staleness check | `validate` re-hashes the repository and exits non-zero on drift | Not a feature |
| Remote repositories | **Yes** — `--remote` clones an HTTPS URL (or `file://` with `--allow-private`); git is required | **Yes** — packs a GitHub URL directly |
| MCP server | **Yes** — 7 tools over stdio, live by default and validated on request | **Yes** — packs a repository, including by URL |
| Secret handling | 32 default rules, value-span masking, per-line audit table | Secretlint integration |
| Language awareness | 25 presets, AST or structural summaries labelled by confidence | Tree-sitter parsing with a compression mode |
| Adoption | New | **Mature** — large user base, many integrations |
| Runtime | Node.js ≥ 18, one dependency | Node.js, npm package |

## Where repomix is the better choice

- **You want one file.** Pasting a single artifact into a chat is simpler than assembling parts, and
  repomix is built around that workflow.
- **You want a zero-install URL box.** repomix can pack a GitHub URL without a local checkout;
  this project needs Node and git for `--remote`, and its browser page still runs locally.
- **You want MCP to fetch a URL on demand.** repomix's server can pack a repository by URL. This
  project's MCP server serves local roots and refuses to read outside them; remote fetching is a
  CLI/page action (`--remote`), not a read tool. Both ship a server; ours is narrower on purpose,
  and it can tell the agent whether the snapshot it is reading is still current.
- **You want the ecosystem.** More stars, more tutorials, more people who have already hit your
  problem.
- **Your limit is a token count, not a byte count.** `--token-budget <n>` fails the run when the
  packed output exceeds a tokenizer's count, which is the number a context window actually measures.
  This project budgets bytes per part: exact, cheap to enforce, and one conversion away from the
  token count you care about.
- **You are packing something enormous and prefer compression to budgets.** repomix's tree-sitter
  compression mode is a different bet — shrink the content — and on very large repositories it may
  suit you better than partitioning.

## Where this is the better choice

- **You need a guarantee, not a best effort.** `maxPartBytes` promises no part exceeds the ceiling;
  a file that cannot fit one part is a head/tail preview with an explicit marker, and the manifest
  lists it in `incomplete[]` with the line ranges it lost. If a downstream system rejects payloads
  above a size, a warning is not enough.
- **You need to know the snapshot still matches the code.** `validate` compares every file hash
  *and* a digest of the settings the snapshot was generated with, so a changed budget or secret
  pattern counts as drift. That makes "is my context current?" a CI-gateable question.
- **You need byte-identical output.** Two runs over unchanged input produce identical `parts/`, so a
  snapshot can live in review, be diffed, or be cached by hash.
- **You need a machine index.** `manifest.json` records every included file *and every excluded file
  with a reason*, which is what makes `explain <path>` able to answer "why is this not in here?".
- **You want the tool to be drivable by an agent without documentation.** `describe --format json`
  emits the whole contract, and `skill --install` writes a skill into the registries agent tools
  read.

## Both at once

There is no conflict. A common arrangement is to use this tool for the *budgeted, validated* case
(CI, RAG ingestion, anything automated) and repomix when a human wants one file to paste into a
chat. They read the same repository and write to different directories.

```bash
npx codebase-snapshot setup          # config, scripts, dependency, install, generate
npx codebase-snapshot validate       # exit 0 means the snapshot matches the disk
```

## Honest summary

repomix is the safer recommendation for most people today, because maturity and integrations matter
more than any single feature. This tool exists for the narrower case where a size ceiling, a drift
check and reproducibility are requirements rather than nice-to-haves — and for the case where an
agent has to operate it without a human reading the docs first.

## Is codebase-snapshot a repomix alternative?

Yes, for a narrower job. repomix is the better choice when you want one file, wide format
support and a mature integration list. codebase-snapshot is the better choice when the
artefact has to stay under a byte ceiling, record every omission, redact secrets and prove it
still matches the tree. If you are searching for a repomix alternative because a pack was too
large or too stale, start with [LLM codebase context](llm-codebase-context.md) and the
[token-budget guide](how-to-context-budget.md).
