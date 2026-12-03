import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { makeTempDir } from "./helpers/temp.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "dist", "bin.js");

function write(base, relative, content) {
  const target = path.join(base, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function run(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8" });
}

function git(cwd, args) {
  const result = spawnSync("git", ["-c", "user.name=F", "-c", "user.email=f@e", ...args], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
}

test("a type-only pure barrel still reaches its consumers", (t) => {
  const repo = makeTempDir(t, "impact-type-barrel-");
  write(repo, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(repo, "src/types.ts", "export interface User { id: string }\n");
  write(repo, "src/index.ts", 'export type { User } from "./types.js";\n');
  write(
    repo,
    "src/consumer.ts",
    'import type { User } from "./index.js";\nexport const user: User = { id: "1" };\n'
  );
  assert.equal(run(["generate"], repo).status, 0);
  const result = run(["impact", "--paths", "src/types.ts", "--format", "json"], repo);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  const consumer = report.affected.find((entry) => entry.path === "src/consumer.ts");
  assert.ok(consumer, JSON.stringify(report.affected));
  assert.equal(consumer.impactKind, "type-only");
});

test("Python tests under tests/ are candidate tests, not invisible support files", (t) => {
  const repo = makeTempDir(t, "impact-python-tests-");
  write(repo, "pkg/auth.py", "def login():\n    return 1\n");
  write(
    repo,
    "tests/test_auth.py",
    "from ..pkg.auth import login\n\ndef test_login():\n    assert login() == 1\n"
  );
  assert.equal(run(["generate"], repo).status, 0);
  const result = run(["impact", "--paths", "pkg/auth.py", "--format", "json"], repo);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(
    report.tests.some((entry) => entry.path === "tests/test_auth.py"),
    JSON.stringify(report.tests)
  );
});

test("a deleted file is in guard's change set, not reported as an untouched gap", (t) => {
  const repo = makeTempDir(t, "guard-deleted-");
  write(repo, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(repo, "src/lib/a.ts", "export const a = 1;\n");
  write(repo, "src/use.ts", 'import { a } from "./lib/a.js";\nexport const use = a;\n');
  git(repo, ["init", "-q"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);
  assert.equal(run(["generate"], repo).status, 0);
  fs.rmSync(path.join(repo, "src/use.ts"));
  const result = run(["guard", "--changed", "--format", "json"], repo);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.changed.includes("src/use.ts"), JSON.stringify(report.changed));
  assert.equal(
    report.gaps.some((gap) => gap.path === "src/use.ts"),
    false,
    JSON.stringify(report.gaps)
  );
});
