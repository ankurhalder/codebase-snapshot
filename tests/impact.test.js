import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { buildTools } from "../dist/mcp.js";
import { makeTempDir } from "./helpers/temp.js";

/**
 * The impact report is built from the existing manifest, so these tests pin the two things that
 * make it different from a fresh grep: tsconfig aliases resolve through the same resolver as the
 * generator, and the report states what it could not see instead of implying completeness.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "dist", "bin.js");

function run(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function write(repo, relative, content) {
  const target = path.join(repo, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function fixture(t, options = {}) {
  const repo = makeTempDir(t, "impact-repo-");
  const out = makeTempDir(t, "impact-out-");
  write(repo, "package.json", JSON.stringify({ name: "impact-fixture", version: "1.0.0" }));
  write(
    repo,
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } })
  );
  write(repo, "src/lib/a.ts", "export const a = 1;\n");
  write(repo, "src/use.ts", 'import { a } from "@/lib/a";\nexport const use = a;\n');
  write(repo, "src/mid.ts", 'import { use } from "./use";\nexport const mid = use;\n');
  write(repo, "tests/use.test.ts", 'import { use } from "../src/use";\nconsole.log(use);\n');
  if (options.unresolved === true) {
    write(repo, "src/broken.ts", 'import "@/missing";\nimport "node:fs";\nexport const broken = 1;\n');
  }
  return { repo, out };
}

function generate(repo, out) {
  const result = run(["generate", "--cwd", repo, "--out-dir", out], repo);
  assert.equal(result.status, 0, "generate failed: " + result.stderr);
}

function impact(repo, out, extra = []) {
  const result = run(["impact", "--cwd", repo, "--out-dir", out, ...extra], repo);
  assert.equal(result.status, 0, "impact failed: " + result.stderr);
  return JSON.parse(result.stdout);
}

test("impact resolves a tsconfig alias and follows reverse imports transitively", (t) => {
  const { repo, out } = fixture(t);
  generate(repo, out);

  const report = impact(repo, out, ["--paths", "src/lib/a.ts", "--format", "json"]);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.base.kind, "paths");
  assert.deepEqual(report.changed, [{ path: "src/lib/a.ts", inSnapshot: true, deleted: false }]);

  const affected = new Map(report.affected.map((entry) => [entry.path, entry]));
  assert.equal(affected.get("src/use.ts").distance, 1);
  assert.equal(affected.get("src/use.ts").specifier, "@/lib/a");
  assert.equal(affected.get("src/mid.ts").distance, 2);
  assert.equal(affected.has("tests/use.test.ts"), false, "tests are reported separately");

  assert.equal(report.tests.length, 1);
  assert.equal(report.tests[0].path, "tests/use.test.ts");
  assert.deepEqual(report.tests[0].covers, ["src/use.ts"]);
  assert.equal(report.tests[0].reason, "imports-affected");
  assert.equal(report.unresolved.length, 0);
  assert.equal(report.truncated, false);
  assert.ok(!JSON.stringify(report).includes(repo), "the report must not leak an absolute path");

  const text = run(["impact", "--cwd", repo, "--out-dir", out, "--paths", "src/lib/a.ts"], repo);
  assert.equal(text.status, 0);
  assert.match(text.stderr, /^Impact report/m);
  assert.match(text.stderr, /1 hop:/);
  assert.match(text.stderr, /src\/use\.ts/);
  assert.match(text.stderr, /Candidate tests/);
});

test("impact depth 1 stops at direct importers", (t) => {
  const { repo, out } = fixture(t);
  generate(repo, out);
  const report = impact(repo, out, ["--paths", "src/lib/a.ts", "--depth", "1", "--format", "json"]);
  assert.deepEqual(
    report.affected.map((entry) => [entry.path, entry.distance]),
    [["src/use.ts", 1]]
  );
  assert.equal(report.limits.depth, 1);
});

test("a changed path outside the snapshot is reported, not silently treated as safe", (t) => {
  const { repo, out } = fixture(t);
  generate(repo, out);
  const report = impact(repo, out, ["--paths", "src/missing.ts", "--format", "json"]);
  assert.equal(report.changed.length, 1);
  assert.equal(report.changed[0].path, "src/missing.ts");
  assert.equal(report.changed[0].inSnapshot, false);
  assert.match(report.changed[0].reason, /not in the snapshot/);
  assert.equal(report.affected.length, 0);
  assert.ok(report.warnings.some((warning) => /not in the snapshot/.test(warning)));
});

test("unresolved names a broken internal alias, not an external package", (t) => {
  const { repo, out } = fixture(t, { unresolved: true });
  generate(repo, out);
  const report = impact(repo, out, ["--paths", "src/broken.ts", "--format", "json"]);
  assert.deepEqual(report.unresolved, [{ path: "src/broken.ts", specifier: "@/missing" }]);
});

test("impact --diff uses the git change set, including a deletion", { skip: !hasGit() }, (t) => {
  const { repo, out } = fixture(t);
  const git = (...args) =>
    spawnSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", ...args], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  assert.equal(git("init", "-q").status, 0);
  assert.equal(git("add", "-A").status, 0);
  assert.equal(git("commit", "-qm", "one").status, 0);
  generate(repo, out);

  fs.writeFileSync(path.join(repo, "src/lib/a.ts"), "export const a = 2;\n");
  const changed = impact(repo, out, ["--diff", "HEAD", "--format", "json"]);
  assert.deepEqual(changed.changed.map((entry) => entry.path), ["src/lib/a.ts"]);
  assert.equal(changed.changed[0].deleted, false);
  assert.equal(changed.affected[0].path, "src/use.ts");

  fs.rmSync(path.join(repo, "src/lib/a.ts"));
  const deleted = impact(repo, out, ["--diff", "HEAD", "--format", "json"]);
  assert.equal(deleted.changed[0].deleted, true);
  assert.equal(deleted.affected[0].path, "src/use.ts");
  assert.ok(deleted.warnings.some((warning) => /deleted from the working tree/.test(warning)));
});

test("impact refuses an ambiguous or empty change request", (t) => {
  const { repo, out } = fixture(t);
  generate(repo, out);
  const both = run(
    ["impact", "--cwd", repo, "--out-dir", out, "--diff", "HEAD", "--paths", "src/lib/a.ts"],
    repo
  );
  assert.equal(both.status, 2);
  assert.match(both.stderr, /not both/);

  const neither = run(["impact", "--cwd", repo, "--out-dir", out], repo);
  assert.equal(neither.status, 1);
  assert.match(neither.stderr, /git|HEAD|Could not read changed/);

  const absolute = run(
    ["impact", "--cwd", repo, "--out-dir", out, "--paths", path.join(repo, "src/lib/a.ts")],
    repo
  );
  assert.equal(absolute.status, 2);
  assert.match(absolute.stderr, /repository-relative paths only/);
});

test("impact works without a snapshot and writes none", (t) => {
  const { repo } = fixture(t);
  const result = run(["impact", "--cwd", repo, "--paths", "src/lib/a.ts", "--format", "json"], repo);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.trust.indexSource, "live-memory");
  assert.equal(payload.affected[0].path, "src/use.ts");
  assert.equal(fs.existsSync(path.join(repo, "snapshot")), false, "a read-only report creates no snapshot");
});

test("the MCP tool requires exactly one change source and returns the same report", async (t) => {
  const { repo } = fixture(t);
  const out = path.join(repo, "impact-snapshot");
  generate(repo, out);
  const tool = buildTools().find((candidate) => candidate.name === "snapshot_impact");
  assert.ok(tool, "snapshot_impact is registered");
  const context = { cwd: repo, roots: [repo], log: () => {} };

  const neither = await tool.handler({ root: repo, outDir: out }, context);
  assert.equal(neither.isError, true);
  assert.match(neither.text, /git|diff|paths/);

  const both = await tool.handler(
    { root: repo, outDir: out, paths: ["src/lib/a.ts"], base: "HEAD" },
    context
  );
  assert.equal(both.isError, true);
  assert.match(both.text, /not both/);

  const result = await tool.handler(
    { root: repo, outDir: out, paths: ["src/lib/a.ts"], depth: 1 },
    context
  );
  assert.notEqual(result.isError, true, result.text);
  assert.equal(result.structured.affected[0].path, "src/use.ts");
  assert.match(result.text, /Impact report/);
});

function hasGit() {
  return spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
}

test("a truncated live-index traversal reports partial coverage", (t) => {
  const { repo, out } = fixture(t);
  generate(repo, out);
  const report = impact(repo, out, ["--paths", "src/lib/a.ts", "--depth", "1", "--format", "json"]);
  assert.equal(report.trust.coverage, "partial");
  assert.ok(report.trust.omittedCount > 0, "omittedCount is " + report.trust.omittedCount);
  assert.ok(report.warnings.some((warning) => /coverage is partial/.test(warning)));
});
