import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { buildTools } from "../dist/mcp.js";
import { makeTempDir } from "./helpers/temp.js";

const tools = new Map(buildTools().map((tool) => [tool.name, tool]));

function fixture(t) {
  const root = makeTempDir(t, "context-");
  const write = (relative, content) => {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  write("package.json", JSON.stringify({ name: "fixture", version: "1.0.0" }));
  write("src/user.ts", [
    "export interface User { id: string; }",
    "export function getUser(id: string): User { return { id }; }",
    "export function deleteUser(id: string): void {}",
    "",
  ].join("\n"));
  write("src/auth.ts", [
    'import { getUser } from "./user.js";',
    "export function authenticate(token: string): boolean { return getUser(token) !== null; }",
    "",
  ].join("\n"));
  write("src/session.ts", "export const SESSION_TTL = 3600;\n");
  write("tests/user.test.js", 'test("user", () => {});\n');
  write("src/big.ts", Array.from({ length: 300 }, (_, index) => "export const v" + index + " = " + index + ";").join("\n") + "\n");
  write("README.md", "# Fixture\n");
  return root;
}

function contextFor(root) {
  return { cwd: root, roots: [root], log: () => {} };
}

async function call(name, args, root) {
  const tool = tools.get(name);
  assert.ok(tool, name + " is served");
  return tool.handler(args, contextFor(root));
}

test("a plan names the files that answer a question, in reading order", async (t) => {
  const root = fixture(t);
  const result = await call("snapshot_context", { question: "how is a user authenticated", planOnly: true, maxTokens: 8000 }, root);
  assert.notEqual(result.isError, true, result.text);
  assert.ok(result.structured.files.length > 0);
  const paths = result.structured.files.map((file) => file.path);
  assert.ok(paths.includes("src/auth.ts"), paths.join(","));
  assert.ok(result.structured.usedTokens <= 8000);
  for (const file of result.structured.files) {
    assert.ok(file.why.length > 0, file.path);
    assert.equal(typeof file.part, "string");
  }
});

test("the budget is a ceiling, not a suggestion", async (t) => {
  const root = fixture(t);
  const result = await call("snapshot_context", { question: "user auth session", planOnly: true, maxTokens: 500 }, root);
  assert.ok(result.structured.usedTokens <= 500);
  assert.ok(result.structured.notes.length > 0);
});

test("the same question produces the same plan", async (t) => {
  const root = fixture(t);
  const first = await call("snapshot_context", { question: "delete user", planOnly: true, maxTokens: 4000 }, root);
  const second = await call("snapshot_context", { question: "delete user", planOnly: true, maxTokens: 4000 }, root);
  assert.deepEqual(second.structured.files, first.structured.files);
});

test("tests are excluded unless asked for", async (t) => {
  const root = fixture(t);
  const without = await call("snapshot_context", { question: "user", planOnly: true, maxTokens: 4000 }, root);
  assert.equal(without.structured.files.some((file) => file.path.startsWith("tests/")), false);
  const withTests = await call("snapshot_context", { question: "user test", planOnly: true, includeTests: true, maxTokens: 4000 }, root);
  assert.ok(withTests.structured.files.some((file) => file.path.startsWith("tests/")));
});

test("a context block carries requested files within its budget", async (t) => {
  const root = fixture(t);
  const byFile = await call("snapshot_context", { files: ["src/user.ts"], maxTokens: 4000 }, root);
  assert.notEqual(byFile.isError, true, byFile.text);
  assert.match(byFile.text, /export function getUser/);
  assert.equal(byFile.structured.files.length, 1);
  assert.ok(byFile.structured.usedTokens <= 4000);

  const bySymbol = await call("snapshot_context", { symbols: ["deleteUser"], maxTokens: 4000 }, root);
  assert.match(bySymbol.text, /deleteUser/);

  const missing = await call("snapshot_context", { files: ["nope.ts"], maxTokens: 1000 }, root);
  assert.deepEqual(missing.structured.omitted.map((entry) => entry.path), ["nope.ts"]);
  assert.equal(missing.structured.files.length, 0);

  const none = await call("snapshot_context", {}, root);
  assert.equal(none.isError, true);

  const small = await call("snapshot_context", { files: ["src/big.ts"], maxTokens: 500, linesPerFile: 300 }, root);
  assert.ok(small.structured.usedTokens <= 500);
  assert.match(small.text, /Not returned|###/);
});

test("an alias import is followed by the context planner", async (t) => {
  const root = fixture(t);
  fs.writeFileSync(
    path.join(root, "jsconfig.json"),
    JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } })
  );
  fs.writeFileSync(
    path.join(root, "src", "alias-auth.ts"),
    'import { getUser } from "@/user";\nexport const aliasAuth = getUser("alias");\n'
  );
  const planned = await call("snapshot_context", { question: "alias auth", planOnly: true, maxTokens: 8000 }, root);
  const paths = planned.structured.files.map((file) => file.path);
  assert.ok(paths.includes("src/alias-auth.ts"), paths.join(","));
  assert.ok(paths.includes("src/user.ts"), paths.join(","));
});

test("locate finds text and symbols, and refuses an empty query", async (t) => {
  const root = fixture(t);
  const found = await call("snapshot_locate", { query: "getUser" }, root);
  assert.notEqual(found.isError, true, found.text);
  assert.ok(found.structured.matches.some((match) => match.path === "src/user.ts"));

  const text = await call("snapshot_locate", { query: "SESSION_TTL", by: "text" }, root);
  assert.ok(text.structured.matches.some((match) => match.path === "src/session.ts"));

  const empty = await call("snapshot_locate", { query: "  " }, root);
  assert.equal(empty.isError, true);
});

test("the live index answers without a snapshot and writes none", async (t) => {
  const root = fixture(t);
  const result = await call("snapshot_context", { files: ["src/user.ts"], maxTokens: 2000 }, root);
  assert.notEqual(result.isError, true, result.text);
  assert.equal(result.structured.trust.indexSource, "live-memory");
  assert.equal(fs.existsSync(path.join(root, "snapshot")), false);
});
