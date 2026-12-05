# Codebase prompt

A **codebase prompt** is the instruction and evidence you give a model about a repository. Most “bad model answers” are bad codebase prompts: the task is vague, the evidence is missing, or the context is so large that the important lines lose attention.

A good codebase prompt has four parts:

1. **Task** — what to change, answer or review.
2. **Constraints** — compatibility, style, files to avoid, acceptance criteria.
3. **Evidence** — the smallest set of code, tests, routes and docs that answers the task.
4. **Output contract** — what the answer must contain and how it will be checked.

The repository dump is not the prompt. It is one input to it.

## A skeleton that works

```text
Task
  Add rate limiting to the login endpoint.

Constraints
  - Keep the existing response shape.
  - Do not change the public auth API.
  - Add a regression test.

Evidence
  - src/auth/login.ts:40-96
  - src/middleware/rate-limit.ts:1-120
  - tests/auth/login.test.ts:1-80
  - docs/auth.md (status codes and retry headers)

Acceptance
  - 429 after the configured limit.
  - Retry-After is present.
  - Existing tests pass.

Output
  - Patch or exact changes.
  - Tests to run.
  - Anything you could not verify.
```

The evidence section is where a snapshot or context tool earns its place. It should name **files and line ranges**, not “the auth code.”

## Build the evidence

```bash
# A task-scoped snapshot
npx codebase-snapshot generate --slice "add rate limiting to login" --slice-tokens 12000

# A portable brief with the change, callers and tests
npx codebase-snapshot brief "add rate limiting to login" --out notes/task.md

# Inside an MCP client
snapshot_context { "question": "add rate limiting to login", "maxTokens": 8000 }
```

The brief and `snapshot_context` return bounded, numbered windows. If a file does not fit, the response names it; add that file deliberately or narrow the task. Do not silently grow the prompt.

## Keep the prompt small enough to use

Three budgets matter:

- **Repository budget** — how much of the repo enters the prompt.
- **Task budget** — how much of the prompt is instructions versus evidence.
- **Output budget** — how much room the model has to answer.

A 100k-token repository prompt leaves little room for reasoning and often performs worse than a 6k-token evidence pack. See [token budgets](budget.md) and [how to size a context budget](how-to-context-budget.md).

## What to leave out

- Generated files and lockfiles.
- Vendored dependencies.
- Unrelated modules “for context.”
- Full files when a range answers the question.
- Secrets and credential-bearing files. Sensitive names are excluded by default; redaction is not a substitute for exclusion.

## Make it checkable

A codebase prompt should end with verification:

- the tests that should pass;
- the type check or build command;
- the callers or routes that must not change;
- the files the answer must cite;
- what the model should say if the evidence is insufficient.

That last point matters. A model that says “I did not see the route definition” is more useful than one that invents it.

## Common mistakes

1. **Task ambiguity.** “Fix auth” is not a task.
2. **Evidence by filename.** The answer is often in a caller or test.
3. **No line ranges.** The model cannot cite what it used.
4. **No acceptance criteria.** “Done” is not defined.
5. **No verification step.** The change is plausible, not checked.

→ [Best codebase context tools](codebase-context-tools.md) · [Repo to LLM](repo-to-llm.md) · [Codebase to Markdown](codebase-to-markdown.md) · [Briefs](brief.md) · [snapshot_context](answer.md) · [How to feed a repo to Claude](how-to-feed-a-repo-to-claude.md)
