import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { createScopedProgram, findMultipleSymbolReferences, findSymbolReferences } from "../dist/index.js";
import { makeTempDir } from "./helpers/temp.js";

function write(root, relative, text) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

function filesOf(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(root, full).replace(/\\/g, "/"));
    }
  };
  walk(root);
  return out;
}

test("compiler references follow aliases and ignore same-named symbols", (t) => {
  const root = makeTempDir(t, "ts-program-alias-");
  write(root, "src/a.ts", "export function parse(): number { return 1; }\n");
  write(root, "src/b.ts", "export function parse(): number { return 2; }\n");
  write(root, "src/caller.ts", [
    'import { parse as parseA } from "./a.js";',
    "export const result = parseA();",
    "",
  ].join("\n"));
  const result = findSymbolReferences({
    root,
    files: filesOf(root).map((relativePath) => ({ relativePath })),
    symbolName: "parse",
    targetPath: "src/a.ts",
  });
  assert.equal(result.precisionMode, "ts-semantic");
  assert.equal(result.coverage, "complete");
  const paths = [...new Set(result.references.map((reference) => reference.path))].sort();
  assert.deepEqual(paths, ["src/a.ts", "src/caller.ts"]);
  assert.equal(paths.includes("src/b.ts"), false);
});

test("namespace member calls resolve to the original declaration", (t) => {
  const root = makeTempDir(t, "ts-program-namespace-");
  write(root, "src/a.ts", "export function parse(): number { return 1; }\n");
  write(root, "src/index.ts", 'export * as ns from "./a.js";\n');
  write(root, "src/caller.ts", 'import { ns } from "./index.js";\nexport const result = ns.parse();\n');
  const result = findSymbolReferences({
    root,
    files: filesOf(root).map((relativePath) => ({ relativePath })),
    symbolName: "parse",
    targetPath: "src/a.ts",
  });
  assert.deepEqual([...new Set(result.references.map((reference) => reference.path))].sort(), [
    "src/a.ts",
    "src/caller.ts",
    "src/index.ts",
  ]);
  assert.ok(result.references.some((reference) => reference.path === "src/caller.ts"));
});

test("a path outside the root is never added to the program", (t) => {
  const root = makeTempDir(t, "ts-program-confine-");
  write(root, "src/a.ts", "export const a = 1;\n");
  const result = createScopedProgram({
    root,
    files: [
      { relativePath: "src/a.ts" },
      { relativePath: "../escape.ts", content: "export const escaped = 1;\n" },
    ],
  });
  assert.equal(result.precisionMode, "ts-semantic");
  assert.equal(result.fileCount, 1);
  assert.equal(
    result.program.getSourceFiles().some((source) => source.fileName.endsWith("escape.ts")),
    false
  );
});

test("the file cap downgrades honestly instead of creating an unbounded program", (t) => {
  const root = makeTempDir(t, "ts-program-budget-");
  write(root, "src/a.ts", "export const a = 1;\n");
  write(root, "src/b.ts", "export const b = 2;\n");
  write(root, "src/c.ts", "export const c = 3;\n");
  const result = createScopedProgram({
    root,
    files: filesOf(root).map((relativePath) => ({ relativePath })),
    maxProgramFiles: 2,
  });
  assert.equal(result.precisionMode, "syntactic-fallback");
  assert.equal(result.coverage, "partial");
  assert.equal(result.program, null);
  assert.match(result.reasons.join(" "), /exceed the 2-file cap/);
});

test("sensitive paths cannot be pulled into the program through imports and missing files return false", (t) => {
  const root = makeTempDir(t, "ts-program-sensitive-");
  write(root, "src/index.ts", 'import "./.env";\nimport "../.ssh/helper";\nexport const ok = 1;\n');
  write(root, "src/.env.ts", 'export const envSecret = "secret";\n');
  write(root, ".ssh/helper.ts", 'export const sshSecret = "secret";\n');
  const scoped = createScopedProgram({
    root,
    files: [{ relativePath: "src/index.ts" }],
  });
  assert.equal(scoped.precisionMode, "ts-semantic");
  const loadedFiles = scoped.program.getSourceFiles().map((source) => source.fileName);
  assert.equal(loadedFiles.some((name) => name.includes(".env") || name.includes(".ssh")), false);
  const hostExists = tsHostProbe(root);
  assert.equal(hostExists, false);
});

function tsHostProbe(root) {
  const scoped = createScopedProgram({
    root,
    files: [{ relativePath: "src/index.ts" }],
  });
  return scoped.program.getSourceFile(path.join(root, "src", "does-not-exist.ts")) !== undefined;
}

test("default exports and batch multi-symbol lookup resolve in one program", (t) => {
  const root = makeTempDir(t, "ts-program-batch-");
  write(root, "src/a.ts", [
    "export default function parse(input: string): string { return input.trim(); }",
    "export function format(input: string): string { return input.toUpperCase(); }",
    "",
  ].join("\n"));
  write(root, "src/caller.ts", [
    'import parseValue, { format } from "./a.js";',
    'export const out = parseValue(format("ok"));',
    "",
  ].join("\n"));
  const batch = findMultipleSymbolReferences({
    root,
    files: filesOf(root).map((relativePath) => ({ relativePath })),
    targets: [
      { symbolName: "default", targetPath: "src/a.ts" },
      { symbolName: "format", targetPath: "src/a.ts" },
    ],
  });
  assert.equal(batch.coverage, "complete");
  assert.equal(batch.results[0].references.some((ref) => ref.path === "src/caller.ts"), true);
  assert.equal(batch.results[1].references.some((ref) => ref.path === "src/caller.ts"), true);
});

test("jsconfig path aliases resolve inside findSymbolReferences", (t) => {
  const root = makeTempDir(t, "ts-program-jsconfig-");
  write(root, "jsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }));
  write(root, "src/util.js", "export function greet() { return 'hi'; }\n");
  write(root, "src/app.js", 'import { greet } from "@/util";\nexport const out = greet();\n');
  const result = findSymbolReferences({
    root,
    files: filesOf(root).map((relativePath) => ({ relativePath })),
    symbolName: "greet",
    targetPath: "src/util.js",
  });
  assert.equal(result.coverage, "complete");
  assert.equal(result.references.some((ref) => ref.path === "src/app.js"), true);
});
