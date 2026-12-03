import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { buildTools } from "../dist/mcp.js";
import { makeTempDir } from "./helpers/temp.js";

const tools = new Map(buildTools().map((tool) => [tool.name, tool]));
function write(root, relative, content) { const target = path.join(root, relative); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content); }
function contextFor(root) { return { cwd: root, roots: [root], log: () => {} }; }
async function call(name, args, context) { const tool = tools.get(name); assert.ok(tool, name); return tool.handler(args, context); }
function git(repo, args) { const r = spawnSync("git", ["-c", "user.name=F", "-c", "user.email=f@e", ...args], { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); }

test("a tampered part is not served as current", async (t) => {
  const root = makeTempDir(t, "mcp-tamper-");
  write(root, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(root, ".gitignore", "snapshot/\n");
  write(root, "src/app.ts", "export const value = 1;\n");
  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "base"]);
  const generated = await call("snapshot_generate", {}, contextFor(root));
  assert.notEqual(generated.isError, true, generated.text);
  const part = path.join(root, "snapshot", "parts", "part-001.md");
  fs.writeFileSync(part, fs.readFileSync(part, "utf8").replace("value = 1", "value = 999"));
  const outcome = await call("snapshot_read", { path: "src/app.ts" }, contextFor(root));
  assert.notEqual(outcome.isError, true, outcome.text);
  assert.match(outcome.text, /value = 1/);
  assert.equal(outcome.structured.trust.coverage, "partial");
  assert.ok(outcome.structured.trust.reasons.some((reason) => /digest/.test(reason)), JSON.stringify(outcome.structured.trust.reasons));
});

test("a missing part falls back to live bytes and says coverage is partial", async (t) => {
  const root = makeTempDir(t, "mcp-missing-part-");
  write(root, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(root, ".gitignore", "snapshot/\n");
  write(root, "src/app.ts", "export const value = 1;\n");
  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "base"]);
  assert.notEqual((await call("snapshot_generate", {}, contextFor(root))).isError, true);
  fs.rmSync(path.join(root, "snapshot", "parts", "part-001.md"));
  const outcome = await call("snapshot_read", { path: "src/app.ts" }, contextFor(root));
  assert.notEqual(outcome.isError, true, outcome.text);
  assert.match(outcome.text, /value = 1/);
  assert.equal(outcome.structured.trust.coverage, "partial");
});

test("a new file in a previously empty directory invalidates the non-git live cache", async (t) => {
  const root = makeTempDir(t, "mcp-cache-empty-dir-");
  write(root, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(root, "src/a.ts", "export const a = 1;\n");
  fs.mkdirSync(path.join(root, "lib"), { recursive: true });
  const context = contextFor(root);
  const first = await call("snapshot_locate", { by: "path", query: "a.ts" }, context);
  assert.notEqual(first.isError, true, first.text);
  write(root, "lib/new.ts", "export const fresh = 1;\n");
  const second = await call("snapshot_locate", { by: "path", query: "new.ts" }, context);
  assert.notEqual(second.isError, true, second.text);
  assert.match(second.text, /lib\/new\.ts/);
});

test("context returns numbered lines and states truncation", async (t) => {
  const root = makeTempDir(t, "mcp-context-lines-");
  write(root, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(root, "src/long.ts", Array.from({ length: 30 }, (_, index) => "export const line" + index + " = " + index + ";").join("\n") + "\n");
  assert.notEqual((await call("snapshot_generate", {}, contextFor(root))).isError, true);
  const outcome = await call("snapshot_context", { files: ["src/long.ts"], linesPerFile: 10 }, contextFor(root));
  assert.notEqual(outcome.isError, true, outcome.text);
  assert.match(outcome.text, /^1: /m);
  assert.match(outcome.text, /more remains/);
  assert.equal(outcome.structured.files[0].truncated, true);
  assert.equal(outcome.structured.files[0].totalLines, 30);
});
