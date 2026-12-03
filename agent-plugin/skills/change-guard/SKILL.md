---
name: change-guard
description: Check whether a code change is complete. Use before editing exported code, after a multi-file edit, when reviewing a diff, or when a large repository makes you unsure what a change reaches. Do not use for docs-only changes, one-line fixes, generated files, or when the repository has no source.
---

# Change Guard

The hook runs this check automatically after edits. Use the commands when you need the full
answer, when the hook is not installed, or when the user asks what a change breaks.

## Use when

- You are about to change an exported function, class, type, or route.
- You changed two or more files, or one file that other files import.
- The user asks "what does this break?", "what else uses this?", or "review this".
- You are about to say "done" after a multi-file change.

## Do not use when

- The change is documentation, comments, formatting, or a generated file.
- The repository is tiny and you have already read every file.
- A clean guard report was already produced in this turn.

## Commands

~~~bash
npx codebase-snapshot@0.22.0 guard --changed
npx codebase-snapshot@0.22.0 guard --paths src/auth.ts --format json
npx codebase-snapshot@0.22.0 guard --diff origin/main --format json
~~~

## Read the output

- `untouchedConsumers`: files that import a changed symbol and are not in the diff. Open the
  highest-confidence ones before declaring the change complete.
- `candidateTests`: tests that import the changed or affected files. Run the ones that exercise
  the behavior; do not run the whole suite just because the list is non-empty.
- `confidence`: `symbol-resolved` is the strongest; an import-level edge is a candidate.
- `coverage`: `partial` means the traversal hit a depth or file limit. Say so rather than
  implying completeness.
- `truncated`: true when the list was capped. The omitted counts are recorded.

## Stop

- If coverage is complete and no gaps are listed, stop. Do not re-run the guard.
- Do not paste the JSON into the answer; summarize the gaps and what you did about them.
- A clean report is not proof. It means no gap was found within the stated bounds.
