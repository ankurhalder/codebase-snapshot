import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { makeTempDir } from "./helpers/temp.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "dist", "bin.js");

function run(args, cwd, input) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function write(repo, relative, content) {
  const target = path.join(repo, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function fixture(t) {
  const repo = makeTempDir(t, "guard-repo-");
  write(repo, "package.json", JSON.stringify({ name: "guard-fixture", version: "1.0.0" }));
  write(repo, "src/lib/a.ts", "export const a = 1;\n");
  write(repo, "src/use.ts", 'import { a } from "./lib/a";\nexport const use = a;\n');
  write(repo, "tests/use.test.ts", 'import { use } from "../src/use";\nconsole.log(use);\n');
  return repo;
}

test("guard reports consumers and candidate tests outside the change", (t) => {
  const repo = fixture(t);
  const result = run(["guard", "--cwd", repo, "--paths", "src/lib/a.ts", "--format", "json"], repo);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schemaVersion, 1);
  assert.deepEqual(report.changed, ["src/lib/a.ts"]);
  const gaps = new Map(report.gaps.map((gap) => [gap.path, gap]));
  assert.equal(gaps.has("src/use.ts"), true);
  assert.equal(gaps.get("src/use.ts").kind, "consumer");
  assert.equal(gaps.has("tests/use.test.ts"), true);
  assert.equal(gaps.get("tests/use.test.ts").kind, "test");
  assert.equal(report.trust.coverage, "complete");
  assert.equal(report.truncated, false);
});

test("guard hook shapes Claude and Copilot responses", (t) => {
  const repo = fixture(t);
  const claude = run(
    ["guard", "--cwd", repo, "--hook", "claude"],
    repo,
    JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "src/lib/a.ts" } })
  );
  assert.equal(claude.status, 0, claude.stderr);
  const claudeBody = JSON.parse(claude.stdout);
  assert.equal(claudeBody.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.match(claudeBody.hookSpecificOutput.additionalContext, /src\/use\.ts/);
  assert.match(claudeBody.hookSpecificOutput.additionalContext, /tests\/use\.test\.ts/);

  const copilot = run(
    ["guard", "--cwd", repo, "--hook", "copilot"],
    repo,
    JSON.stringify({ toolName: "edit", toolArgs: JSON.stringify({ file_path: "src/lib/a.ts" }) })
  );
  assert.equal(copilot.status, 0, copilot.stderr);
  const copilotBody = JSON.parse(copilot.stdout);
  assert.match(copilotBody.additionalContext, /src\/use\.ts/);
});

test("guard is silent when the payload has no changed path or no gaps", (t) => {
  const repo = fixture(t);
  const noPaths = run(
    ["guard", "--cwd", repo, "--hook", "claude"],
    repo,
    JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: "README.md" } })
  );
  assert.equal(noPaths.status, 0, noPaths.stderr);
  assert.equal(noPaths.stdout.trim(), "{}");

  write(repo, "src/leaf.ts", "export const leaf = 1;\n");
  const leaf = run(
    ["guard", "--cwd", repo, "--hook", "claude"],
    repo,
    JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "src/leaf.ts" } })
  );
  assert.equal(leaf.status, 0, leaf.stderr);
  assert.equal(leaf.stdout.trim(), "{}");
});

test("guard caps the hook text", (t) => {
  const repo = fixture(t);
  const result = run(
    ["guard", "--cwd", repo, "--paths", "src/lib/a.ts", "--format", "json", "--max-chars", "200"],
    repo
  );
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.gaps.length > 0, true);
  const hook = run(
    ["guard", "--cwd", repo, "--hook", "claude", "--max-chars", "200"],
    repo,
    JSON.stringify({ tool_name: "Edit", tool_input: { file_path: "src/lib/a.ts" } })
  );
  const text = JSON.parse(hook.stdout).hookSpecificOutput.additionalContext;
  assert.ok(text.length <= 200, "hook text is " + text.length + " characters");
});

test("guard reports the confidence it actually used and forwards depth", (t) => {
  const repo = fixture(t);
  const direct = run(["guard", "--cwd", repo, "--paths", "src/lib/a.ts", "--depth", "1", "--format", "json"], repo);
  assert.equal(direct.status, 0, direct.stderr);
  const report = JSON.parse(direct.stdout);
  assert.equal(report.confidence, "file-import");
  assert.deepEqual(report.gaps.filter((gap) => gap.kind === "consumer").map((gap) => gap.path), ["src/use.ts"]);

  const hook = run(
    ["guard", "--cwd", repo, "--hook", "claude"],
    repo,
    JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "src/lib/a.ts" } })
  );
  assert.equal(hook.status, 0, hook.stderr);
  assert.match(JSON.parse(hook.stdout).hookSpecificOutput.additionalContext, /confidence: file-import/);
});

test("guard refuses two change bases instead of silently preferring one", (t) => {
  const repo = fixture(t);
  const result = run(["guard", "--cwd", repo, "--diff", "HEAD", "--paths", "src/lib/a.ts"], repo);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /either --diff <ref> or --paths/);
});

test("guard masks a credential-shaped path in its output", (t) => {
  const repo = fixture(t);
  const secret = "src/AKIAIOSFODNN7EXAMPLE.ts";
  write(repo, secret, "export const value = 1;\n");
  const result = run(["guard", "--cwd", repo, "--paths", secret, "--format", "json"], repo);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.includes("AKIAIOSFODNN7EXAMPLE"), false);
  assert.match(result.stdout, /REDACTED/);
});


test("guard reports a documentation gap for an undocumented public symbol", (t) => {
  const repo = makeTempDir(t, "guard-docs-");
  write(repo, "package.json", JSON.stringify({ name: "guard-docs", version: "1.0.0" }));
  write(repo, "README.md", "# API\n\n### oldApi\n\nOld API.\n");
  write(repo, "src/lib/a.ts", "export const newApi = 2;\n");
  const result = run(["guard", "--cwd", repo, "--paths", "src/lib/a.ts", "--format", "json"], repo);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  const docs = report.gaps.filter((gap) => gap.kind === "documentation");
  assert.equal(docs.length, 1, result.stdout);
  assert.equal(docs[0].path, "src/lib/a.ts");
  assert.deepEqual(docs[0].symbols, ["newApi"]);
  assert.equal(report.omitted.documentation, 0);
});
