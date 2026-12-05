# Repo to LLM

**Repo to LLM** means giving a language model enough of a repository to answer a question or make a change — without pasting the entire checkout into the prompt.

There are five common approaches. They are not interchangeable.

| Approach | What the model gets | Good for | Weakness |
| :-- | :-- | :-- | :-- |
| Raw paste | The files someone remembered to select | A tiny repo or one file | Incomplete; no budget; no citation |
| Repository dump | Every file, usually one Markdown file | Small repos, offline reading | Overflows; irrelevant files; silent truncation |
| RAG / embeddings | Chunks chosen by similarity | Large corpora, fuzzy questions | Chunk boundaries; stale index; weak structure |
| Repo map | Symbols, imports and call paths | Orientation and navigation | Usually no full code evidence |
| Snapshot + live reads | Budgeted parts, manifest, line ranges | Whole-repo handoff and agent work | Requires discipline about budgets and freshness |

`codebase-snapshot` is the last category: a **portable snapshot** for whole-repo context, and a live MCP server for line-level follow-up.

## The token question comes first

A repository that is 40 MB on disk is not 40 MB of prompt. The practical question is:

1. How many tokens does the destination model accept?
2. How much of that window should the repository take?
3. Which files earn their tokens?

For arithmetic and a budget table, see [how many tokens is a codebase](codebase-token-budget.md). For choosing the budget, see [how to size an LLM context budget](how-to-context-budget.md).

## Start with a snapshot when the task is “understand this repo”

```bash
npx codebase-snapshot setup          # config, install, generate
npx codebase-snapshot generate       # or regenerate
npx codebase-snapshot validate       # has the tree moved?
```

The snapshot contains budgeted Markdown parts and a manifest. The manifest is what makes it usable as evidence: every included file, every skipped file and every missing range has a record.

## Start with a slice or live context when the task is “answer this question”

```bash
npx codebase-snapshot generate --slice "where is the theme switcher?" --slice-tokens 8000
npx codebase-snapshot brief "where is the theme switcher?" --copy
```

Inside an MCP client, `snapshot_context` returns line-numbered evidence and `snapshot_read` lets the agent ask for the next range. That is usually better than handing over a 60k-token dump for one question.

## What makes repo-to-LLM context useful

- **A task.** “Explain the repository” and “add rate limiting to login” need different evidence.
- **A budget.** The output should fit the model, not the disk.
- **Line evidence.** The model should be able to cite a file and a range.
- **Completeness accounting.** Omitted files must be named.
- **Freshness.** A snapshot from three commits ago is a different repository.
- **A verification path.** Tests, type checks and a change guard turn context into a checked change.

## Common failure modes

1. **Dumping everything and hoping.** The model reads the first and last parts and loses the middle.
2. **Selecting by filename only.** The answer is often in a caller, a route or a test.
3. **No omission list.** Nobody can tell whether the answer was possible from the context provided.
4. **No line numbers.** Citations cannot be verified.
5. **No follow-up tool.** When the model needs one more function, it has to ask for the whole file.

## A practical sequence

1. Generate a budgeted snapshot for orientation.
2. Ask a narrow question.
3. Use a slice, brief or `snapshot_context` for the task.
4. Read exact ranges with `snapshot_read`.
5. Run the tests the impact report names.
6. Validate or regenerate before the next task.

→ [Best codebase context tools](codebase-context-tools.md) · [Codebase to Markdown](codebase-to-markdown.md) · [Codebase prompt](codebase-prompt.md) · [LLM codebase context](llm-codebase-context.md) · [MCP server for a codebase](mcp-server-for-codebase.md) · [Briefs](brief.md)
