import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resolveDiffChangedLines } from "../dist/index.js";
import { makeTempDir } from "./helpers/temp.js";

/**
 * D5 and F8.
 *
 * `resolveDiffChangedLines` omitted `--relative`, so a monorepo member saw
 * `packages/web/src/a.ts` while the impact graph indexes `src/a.ts`; every seed became a
 * wildcard and symbol pruning silently stopped. The diff report also emitted the body of a
 * file whose *name* matched a credential pattern, even though `collectFiles` excludes it.
 */

function write(base, relative, content) {
  const target = path.join(base, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function git(cwd, args) {
  const result = spawnSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args],
    { cwd, encoding: "utf8" }
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function run(args, cwd) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const bin = path.join(here, "..", "dist", "bin.js");
  const result = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: "utf8" });
  return result;
}

test("diff changed lines are relative to the package member", (t) => {
  const repo = makeTempDir(t, "diff-relative-");
  write(repo, "packages/web/src/a.ts", "export const a = 1;\n");
  write(repo, "packages/web/src/b.ts", "export const b = 2;\n");
  git(repo, ["init", "-q"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "init"]);
  fs.appendFileSync(path.join(repo, "packages/web/src/a.ts"), "export const c = 3;\n");

  const ranges = resolveDiffChangedLines(path.join(repo, "packages/web"), "HEAD");
  assert.deepEqual([...ranges.keys()], ["src/a.ts"]);
});

test("a diff section for a credential-shaped path is omitted", (t) => {
  const repo = makeTempDir(t, "diff-sensitive-");
  const relative = "notes/AKIAIOSFODNN7EXAMPLE.txt";
  write(repo, relative, "old\n");
  write(repo, "notes/readme.txt", "old\n");
  git(repo, ["init", "-q"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "init"]);
  fs.writeFileSync(path.join(repo, relative), "proprietary-internal-payload\n");
  fs.writeFileSync(path.join(repo, "notes/readme.txt"), "ordinary-note\n");

  const result = run(["generate", "--cwd", repo, "--include-diffs"], repo);
  assert.equal(result.status, 0, result.stderr);
  const report = fs.readFileSync(path.join(repo, "snapshot", "reports", "diff.md"), "utf8");
  assert.equal(report.includes("proprietary-internal-payload"), false, report.slice(0, 800));
  assert.match(report, /ordinary-note/);
  assert.match(report, /credential-bearing/);
});
