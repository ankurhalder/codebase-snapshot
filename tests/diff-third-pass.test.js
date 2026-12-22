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

function git(cwd, args) {
  const result = spawnSync("git", ["-c", "user.name=F", "-c", "user.email=f@e", ...args], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function run(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8" });
}

test("a rename to YAML masks the new file's secret", (t) => {
  const repo = makeTempDir(t, "diff-rename-");
  write(repo, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(repo, "src/example.ts", "export const x = 1;\n");
  git(repo, ["init", "-q"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);
  git(repo, ["mv", "src/example.ts", "config.yaml"]);
  write(repo, "config.yaml", "db_password: pa&ss\n");
  const result = run(["brief", "--diff", "HEAD", "--format", "json"], repo);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.markdown.includes("pa&ss"), false, parsed.markdown.slice(0, 1500));
});

test("a partial PEM hunk is masked on both sides", (t) => {
  const repo = makeTempDir(t, "diff-pem-");
  write(repo, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  const body = Array.from({ length: 24 }, (_, index) => "MIIBOgIBAAJBA" + String(index).padStart(2, "0") + "abcdefghijklmnop");
  const pem = ["-----BEGIN PRIVATE KEY-----", ...body, "-----END PRIVATE KEY-----"].join("\n") + "\n";
  write(repo, "src/certs.ts", "export const key = " + JSON.stringify(pem) + ";\n");
  git(repo, ["init", "-q"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);
  const changed = pem.replace("MIIBOgIBAAJBA11", "MIIBOgIBAAJBZ11");
  write(repo, "src/certs.ts", "export const key = " + JSON.stringify(changed) + ";\n");
  const result = run(["brief", "--diff", "HEAD", "--format", "json"], repo);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.markdown.includes("MIIBOgIBAAJBA12abcdefghijklmnop"), false);
  assert.equal(parsed.markdown.includes("MIIBOgIBAAJBA11abcdefghijklmnop"), false);
  assert.match(parsed.markdown, /REDACTED/);
});

test("generateDiffReport stays inside the package member", (t) => {
  const root = makeTempDir(t, "diff-subdir-");
  write(root, "packages/app/src/a.ts", "export const a = 1;\n");
  write(root, "packages/other/src/secret.ts", "export const secret = 1;\n");
  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "base"]);
  write(root, "packages/app/src/a.ts", "export const a = 2;\n");
  write(root, "packages/other/src/secret.ts", "export const secret = 2;\n");
  const result = run(
    ["generate", "--cwd", path.join(root, "packages/app"), "--include-diffs"],
    root
  );
  assert.equal(result.status, 0, result.stderr);
  const report = fs.readFileSync(
    path.join(root, "packages/app/snapshot/reports/diff.md"),
    "utf8"
  );
  assert.equal(report.includes("packages/other"), false, report.slice(0, 800));
  assert.equal(report.includes("secret = 2"), false);
});

test("a staged PEM change masks the old-side lines hidden from the hunk", (t) => {
  const repo = makeTempDir(t, "diff-staged-pem-");
  write(repo, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  const body = Array.from({ length: 24 }, (_, index) => "MIIBOgIBAAJBA" + String(index).padStart(2, "0") + "abcdefghijklmnop");
  const pem = ["-----BEGIN PRIVATE KEY-----", ...body, "-----END PRIVATE KEY-----"].join("\n") + "\n";
  write(repo, "src/certs.ts", "export const key = " + JSON.stringify(pem) + ";\n");
  git(repo, ["init", "-q"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);
  const changed = pem.replace("MIIBOgIBAAJBA11", "MIIBOgIBAAJBZ11");
  write(repo, "src/certs.ts", "export const key = " + JSON.stringify(changed) + ";\n");
  git(repo, ["add", "src/certs.ts"]);
  const result = run(["generate", "--staged", "--include-diffs", "--out-dir", "snapshot"], repo);
  assert.equal(result.status, 0, result.stderr);
  const report = fs.readFileSync(path.join(repo, "snapshot", "reports", "diff.md"), "utf8");
  assert.equal(report.includes("MIIBOgIBAAJBA00abcdefghijklmnop"), false, "old-side body line must be masked");
  assert.match(report, /REDACTED/);
});
