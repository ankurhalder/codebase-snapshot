# Codebase to Markdown

**Codebase to Markdown** means turning a repository into one or more Markdown files a language model can read without cloning the repo. The hard part is not the conversion. It is deciding what to include, what to leave out, and how to keep line numbers and file boundaries truthful.

A raw `tree` piped into a `.md` file is not enough. Large repositories overflow the context window, irrelevant files crowd out the files that matter, and a truncated file can look complete. A useful conversion is **bounded, indexed and checkable**.

## Three useful formats

| Format | Best for | Trade-off |
| :-- | :-- | :-- |
| One Markdown file | Small repos, a single chat, a quick review | No budget; the model may silently lose the middle |
| Budgeted parts + manifest | Whole-repo handoff, RAG ingestion, offline review | More files; the reader must respect the manifest |
| Task slice | One question or change | Narrow by design; not a repository archive |

`codebase-snapshot` supports all three.

## Convert a repository

```bash
# One snapshot, split into parts under a byte budget
npx codebase-snapshot generate

# Fit a token budget, choosing the highest-value files first
npx codebase-snapshot generate --budget-tokens 60000

# Only what a question needs
npx codebase-snapshot generate --slice "how does authentication work?" --slice-tokens 12000
```

The default output is a directory:

```text
snapshot/
  README.md       orientation and manifest summary
  PROMPT.md       instructions for the model reading the snapshot
  manifest.json   every file, skip and truncation
  parts/*.md      the code, under the part budget
  reports/        project tree, navigation and audit
```

The manifest is the difference between a dump and a context artefact. It records the files that were included, the ones that were skipped and why, and the exact ranges missing from any previewed file. If a file did not fit, it is named in `incomplete[]`; nothing is silently dropped.

## What to include

- Source files that implement the task.
- Tests that exercise the changed behaviour.
- Routes, configuration and entry points that connect them.
- A small amount of documentation for conventions the code does not state.

## What to leave out

- Generated output, lockfiles, vendored dependencies and build caches.
- Binary and credential-bearing files; sensitive names are excluded by default.
- Files that do not fit the budget — but they must be recorded, not forgotten.

## Token budgets are not byte budgets

A 300 KB part is not a safe context window. `--max-part-bytes` controls the artefact; `--budget-tokens` controls how much repository fits a model. The two are related but not interchangeable, and models tokenize differently. Read [token budgets](budget.md) before choosing a number.

For a single question, prefer [a slice](slice.md) or the live [snapshot_context](answer.md) over the whole snapshot. For a whole-repo handoff, the parts and manifest are the point.

## Common mistakes

1. **No budget.** The output fits the disk, not the model.
2. **No manifest.** A reader cannot tell a complete file from a preview.
3. **No task.** The model gets everything and still has to find the answer.
4. **No line numbers.** A citation cannot be checked.
5. **Stale output.** The tree moved; the Markdown did not.

`validate` checks the last one: it re-hashes the tree and fails when the snapshot no longer matches.

## Checklist

- [ ] Choose one file, budgeted parts, or a task slice.
- [ ] Set a token budget, not only a byte budget.
- [ ] Keep the manifest with the Markdown.
- [ ] Read `incomplete[]` before trusting a file.
- [ ] Validate before handing the snapshot to another model.

→ [Generate a snapshot](cli.md) · [Token budgets](budget.md) · [Slices](slice.md) · [Compare codebase context tools](codebase-context-tools.md) · [Repo to LLM](repo-to-llm.md)
