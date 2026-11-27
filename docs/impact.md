# Impact reports

`codebase-snapshot impact` answers one question from the existing snapshot:

> What should I inspect before merging this change, and what source edge put each item on the list?

It is not a second scanner. It reads `manifest.json`, resolves the change through the same import
resolver the generator used, and walks the **reverse** import graph. The snapshot stays the source
of truth; the report is a view over it.

## Quick start

```bash
# Against a branch or commit
npx codebase-snapshot impact --diff main

# Against explicit paths, without git
npx codebase-snapshot impact --paths src/lib/jwt.ts,src/routes/login.ts

# Machine-readable
npx codebase-snapshot impact --diff main --format json
```

The snapshot must already exist. `impact` never generates, rescans or rewrites it; if
`manifest.json` is missing, the command exits `1` and says to run `generate` first.

## What the report contains

| Field | Meaning |
| :-- | :-- |
| `changed[]` | Every changed path, with `inSnapshot` and `deleted`. A path outside the snapshot carries a `reason`; it is not silently treated as safe. |
| `affected[]` | The reverse-import closure, excluding test files. Each entry has `distance`, `via` (the file it was reached from) and `specifier` (the raw import that produced the edge). Tests are listed separately so the production blast radius stays readable. |
| `tests[]` | Test files that directly import a changed or affected file. These are **candidate tests**, never a claim of runtime coverage. |
| `unresolved[]` | Repository-internal imports (relative or configured alias) from the affected set that did not resolve. Bare packages and Node built-ins are outside the repository, not broken edges. |
| `snapshot` | The manifest label, fingerprint, generation time and recorded git commit. |
| `warnings[]` | Empty change set, paths outside the snapshot, deletions, a dirty manifest, or a truncated result. |
| `truncated` | True when `--max-results` stopped the walk. Increase the limit for a full answer. |

The JSON form is stable and is what `--format json` writes to stdout. Text mode writes the human
report to stderr, consistent with the rest of the CLI.

## Resolution rules

- The resolver is the generator's: `tsconfig` `baseUrl`/`paths` aliases, relative paths,
  directory indexes and the same case-folding behaviour as the host filesystem.
- A changed path that is not in the snapshot is added to the resolver as a tombstone. Its former
  importers can still resolve, which is the edge a deletion most needs; the report then marks the
  path `deleted` when it is absent from the working tree.
- Imports that do not resolve are reported; they are never guessed into an edge.
- Only the reverse direction is walked. A changed file's own imports are not "affected"; they are
  what the change depends on, not what depends on the change.

## Limits

`--depth` (default 3, maximum 8) and `--max-results` (default 200, maximum 1000) bound the walk.
The report states the limits it used. A result that hits the ceiling is marked `truncated` and
carries a warning; it is not presented as complete.

## MCP

The same engine is exposed as `snapshot_impact`:

```json
{
  "name": "snapshot_impact",
  "arguments": { "base": "main", "depth": 3, "maxResults": 200 }
}
```

Pass `paths` instead of `base` to name the change directly. The tool is read-only; only
`snapshot_generate` writes.

## What it does not claim

- It does not predict runtime breakage, dynamic dispatch, reflection or generated code.
- It does not prove test coverage; a candidate test is a static import relationship.
- It does not claim the snapshot is current. Run `validate` for that; a dirty manifest is called
  out in `warnings[]`.
- It does not read excluded or sensitive files. The manifest is the boundary, and the impact
  surface inherits it.

## Exit codes

| Code | Meaning |
| :-- | :-- |
| `0` | The report was produced. |
| `1` | The manifest is missing or unreadable, or the change set could not be resolved. |
| `2` | Usage error: both `--diff` and `--paths`, neither, an absolute path, an out-of-range depth, or another invalid flag. |
