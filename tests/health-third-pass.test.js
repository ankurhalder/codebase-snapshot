import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";

import { auditSnapshot, generateSnapshot, resolveConfig } from "../dist/index.js";
import { makeTempDir } from "./helpers/temp.js";

function write(base, relative, content) {
  const target = path.join(base, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function check(report, id) {
  return report.checks.find((entry) => entry.id === id);
}

function git(cwd, args) {
  const result = spawnSync("git", ["-c", "user.name=F", "-c", "user.email=f@e", ...args], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
}

test("summary.truth accepts export = default", (t) => {
  const repo = makeTempDir(t, "health-export-equals-");
  write(repo, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(repo, "src/legacy.ts", "const value = 1;\nexport = value;\n");
  const config = resolveConfig({ cwd: repo, outDir: "snapshot", tmpDir: "snapshot.tmp" });
  generateSnapshot(config);
  const report = auditSnapshot({ snapshotDir: path.join(repo, "snapshot"), repoDir: repo });
  assert.equal(check(report, "summary.truth").status, "pass", check(report, "summary.truth").detail);
});

test("deep fidelity is a skip when no body could be replayed", (t) => {
  const repo = makeTempDir(t, "health-zero-replay-");
  write(repo, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(repo, "src/a.ts", "export const a = 1;\n");
  const config = resolveConfig({ cwd: repo, outDir: "snapshot", tmpDir: "snapshot.tmp" });
  generateSnapshot(config);
  fs.rmSync(path.join(repo, "src/a.ts"));
  fs.rmSync(path.join(repo, "package.json"));
  const report = auditSnapshot({
    snapshotDir: path.join(repo, "snapshot"),
    repoDir: repo,
    deep: true,
  });
  assert.equal(check(report, "fidelity.bodies").status, "skip", check(report, "fidelity.bodies").detail);
});

test("secrets.artifacts scans a monolith body under its source path", (t) => {
  const repo = makeTempDir(t, "health-monolith-secret-");
  write(repo, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(
    repo,
    "src/app.ts",
    'const myVar = "x";\nexport const opts = { accessToken: myVar };\n'
  );
  const config = resolveConfig({
    cwd: repo,
    outDir: "snapshot",
    tmpDir: "snapshot.tmp",
    includeMonolith: true,
  });
  generateSnapshot(config);
  const report = auditSnapshot({ snapshotDir: path.join(repo, "snapshot"), repoDir: repo });
  assert.equal(check(report, "secrets.artifacts").status, "pass", check(report, "secrets.artifacts").detail);
});

test("pipeline.monolith is fence-aware when a body starts with ## File:", (t) => {
  const repo = makeTempDir(t, "health-fence-monolith-");
  write(repo, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(repo, "docs/example.md", "## File: fake.ts\n\nNot a packed file.\n");
  const config = resolveConfig({
    cwd: repo,
    outDir: "snapshot",
    tmpDir: "snapshot.tmp",
    includeMonolith: true,
  });
  generateSnapshot(config);
  const report = auditSnapshot({ snapshotDir: path.join(repo, "snapshot"), repoDir: repo });
  assert.equal(check(report, "pipeline.monolith").status, "pass", check(report, "pipeline.monolith").detail);
});

test("secrets.artifacts scans reports/diff.md under the changed file path", (t) => {
  const repo = makeTempDir(t, "health-diff-secret-");
  write(repo, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(repo, "src/app.ts", 'const myVar = "x";\nexport const opts = { accessToken: myVar };\n');
  git(repo, ["init", "-q"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);
  write(repo, "src/app.ts", 'const myVar = "y";\nexport const opts = { accessToken: myVar };\n');
  const config = resolveConfig({
    cwd: repo,
    outDir: "snapshot",
    tmpDir: "snapshot.tmp",
    artifacts: { diff: true },
  });
  generateSnapshot(config);
  const report = auditSnapshot({ snapshotDir: path.join(repo, "snapshot"), repoDir: repo });
  assert.equal(check(report, "secrets.artifacts").status, "pass", check(report, "secrets.artifacts").detail);
});
