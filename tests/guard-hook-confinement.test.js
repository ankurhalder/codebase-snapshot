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

function run(args, cwd, input) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, input, encoding: "utf8" });
}

const payload = JSON.stringify({ tool_input: { file_path: "src/a.ts" } });

test("a guard hook refuses an executable config instead of running it", (t) => {
  const repo = makeTempDir(t, "guard-hook-config-");
  write(repo, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(repo, "src/a.ts", "export const a = 1;\n");
  write(
    repo,
    "snapshot.config.mjs",
    'export default (() => { throw new Error("executed"); })();\n'
  );
  const result = run(["guard", "--hook", "claude"], repo, payload);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "{}");
  assert.match(result.stderr, /executable config|hook skipped/);
});

test("a guard hook stays fail-open when the config is malformed", (t) => {
  const repo = makeTempDir(t, "guard-hook-bad-json-");
  write(repo, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(repo, "src/a.ts", "export const a = 1;\n");
  write(repo, "snapshot.config.json", "{\n");
  const result = run(["guard", "--hook", "claude"], repo, payload);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "{}");
});

test("health --no-config does not execute a repository config", (t) => {
  const repo = makeTempDir(t, "health-no-config-");
  write(repo, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(repo, "src/a.ts", "export const a = 1;\n");
  const generated = run(["generate", "--cwd", repo], repo);
  assert.equal(generated.status, 0, generated.stderr);
  write(
    repo,
    "snapshot.config.mjs",
    'export default (() => { throw new Error("executed"); })();\n'
  );
  const result = run(["health", "--no-config", "--format", "json", "--cwd", repo], repo);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(typeof report.score, "number");
});
