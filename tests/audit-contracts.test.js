import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { auditSnapshot, generateSnapshot, resolveConfig } from "../dist/index.js";
import { makeTempDir } from "./helpers/temp.js";

/**
 * F4, F6, F7 and F10 from the deep audit.
 *
 * F4: a wildcard seed was narrowed through named re-exports even when the same module also did
 *     `export *` or imported a runtime value, dropping real downstream callers.
 * F6: health called Python's `.models`, Terraform's `aws_s3_bucket.logs` / `provider:aws` and a
 *     Markdown heading with extra spaces "claims the body does not contain".
 * F7: the budget check compared every part with the default bucket, not its own `budgetBytes`.
 * F10: a live index ran the `maxParts` search, which throws when the written layout is impossible.
 */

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

function healthCheck(report, id) {
  return report.checks.find((check) => check.id === id);
}

test("wildcard impact keeps export-star and runtime-import consumers", (t) => {
  const repo = makeTempDir(t, "impact-wildcard-");
  write(repo, "package.json", JSON.stringify({ name: "wild", version: "1.0.0" }));
  write(repo, "src/a.ts", "export const foo = 1;\nexport const bar = 2;\n");
  write(
    repo,
    "src/b.ts",
    'import { bar } from "./a.js";\nexport { foo } from "./a.js";\nexport function run(): number { return bar; }\n'
  );
  write(repo, "src/c.ts", 'import { run } from "./b.js";\nexport const c = run();\n');

  const generated = run(["generate"], repo);
  assert.equal(generated.status, 0, generated.stderr);
  const report = JSON.parse(
    run(["impact", "--paths", "src/a.ts", "--format", "json"], repo).stdout
  );
  assert.ok(
    report.affected.some((entry) => entry.path === "src/c.ts"),
    JSON.stringify(report.affected)
  );
});

test("health accepts synthetic summary tokens for Python, Terraform and Markdown", (t) => {
  const repo = makeTempDir(t, "health-synthetic-");
  write(repo, "package.json", JSON.stringify({ name: "synthetic", version: "1.0.0" }));
  write(repo, "pkg/__init__.py", "from . import models\n");
  write(repo, "pkg/models.py", "class Model:\n    pass\n");
  write(
    repo,
    "main.tf",
    'provider "aws" {\n  region = "us-east-1"\n}\n\nresource "aws_s3_bucket" "logs" {\n  bucket = "logs"\n}\n'
  );
  write(repo, "doc.md", "##  Spaced Heading\n\nSome text.\n");

  const config = resolveConfig({ cwd: repo, outDir: "snapshot", tmpDir: "snapshot.tmp" });
  generateSnapshot(config);
  const report = auditSnapshot({ snapshotDir: path.join(repo, "snapshot"), repoDir: repo });
  const check = healthCheck(report, "summary.truth");
  assert.equal(check.status, "pass", check.detail);
});

test("health compares each part with its own layer budget", (t) => {
  const repo = makeTempDir(t, "health-budget-");
  write(repo, "package.json", JSON.stringify({ name: "budget", version: "1.0.0" }));
  write(repo, "src/big.ts", "export const big = 1;\n".repeat(900));
  write(repo, "README.md", "# budget\n");

  const config = resolveConfig({
    cwd: repo,
    outDir: "snapshot",
    tmpDir: "snapshot.tmp",
    budgets: { default: "8k", byLayer: { src: "24k" } },
  });
  generateSnapshot(config);
  const report = auditSnapshot({ snapshotDir: path.join(repo, "snapshot"), repoDir: repo });
  const check = healthCheck(report, "tokens.budget");
  assert.equal(check.status, "pass", check.detail);
});

test("an indexOnly run does not throw when maxParts cannot be met", (t) => {
  const repo = makeTempDir(t, "index-maxparts-");
  write(repo, "package.json", JSON.stringify({ name: "index", version: "1.0.0" }));
  write(repo, "src/app.ts", "export const app = 1;\n");
  write(repo, "docs/guide.md", "# guide\n");

  const config = resolveConfig({
    cwd: repo,
    outDir: "snapshot",
    tmpDir: "snapshot.tmp",
    maxParts: 1,
    budgets: { byLayer: { src: "16k", docs: "8k" } },
  });
  const manifest = generateSnapshot(config, { dryRun: true, indexOnly: true });
  assert.ok(manifest.files.some((file) => file.relativePath === "src/app.ts"));
  assert.ok(manifest.files.some((file) => file.relativePath === "docs/guide.md"));
});
