import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { makeTempDir } from "./helpers/temp.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "bin.js");

function write(repo, relative, content) {
  const target = path.join(repo, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function git(repo, ...args) {
  return spawnSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", ...args], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function run(repo, args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function setup(t) {
  const repo = makeTempDir(t, "impact-barrel-");
  write(repo, ".gitignore", "snapshot/\n");
  write(repo, "package.json", JSON.stringify({ name: "barrel", private: true, version: "1.0.0" }));
  write(repo, "src/a.ts", [
    "export function foo(value: string): string { return value.trim(); }",
    "export function other(value: string): string { return value.toUpperCase(); }",
    "",
  ].join("\n"));
  write(repo, "src/b.ts", "export function bar(value: string): string { return value.toLowerCase(); }\n");
  write(repo, "src/index.ts", 'export * from "./a.js";\nexport * from "./b.js";\n');
  write(repo, "src/consumerA.ts", 'import { foo } from "./index.js";\nexport const a = foo(" a ");\n');
  write(repo, "src/consumerB.ts", 'import { bar } from "./index.js";\nexport const b = bar("B");\n');
  write(repo, "tests/foo.test.ts", 'import { foo } from "../src/index.js";\nexport const result = foo("x");\n');
  assert.equal(git(repo, "init", "-q").status, 0);
  assert.equal(git(repo, "add", "-A").status, 0);
  assert.equal(git(repo, "commit", "-qm", "base").status, 0);
  assert.equal(run(repo, ["generate"]).status, 0);
  return repo;
}

function impact(repo) {
  const result = run(repo, ["impact", "--diff", "HEAD", "--format", "json"]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("a symbol edit behind export-star only reaches consumers of that symbol", (t) => {
  const repo = setup(t);
  write(repo, "src/a.ts", [
    'export function foo(value: string): string { return value.trim() + "!"; }',
    "export function other(value: string): string { return value.toUpperCase(); }",
    "",
  ].join("\n"));
  const report = impact(repo);
  const paths = report.affected.map((entry) => entry.path);
  assert.deepEqual(paths, ["src/consumerA.ts"]);
  assert.equal(paths.includes("src/consumerB.ts"), false, "the other barrel consumer is pruned");
  assert.equal(paths.includes("src/index.ts"), false, "a pure barrel is traversed, not reported");
  assert.ok(report.prunedByBarrel >= 1, "the pruned edge is counted");
  assert.deepEqual(report.tests.map((entry) => entry.path), ["tests/foo.test.ts"]);
  assert.deepEqual(report.affected[0].matchedSymbols, ["foo"]);
  assert.equal(report.affected[0].impactKind, "direct-symbol");
  assert.equal(report.trust.indexSource, "live-overlay");
  assert.equal(report.trust.coverage, "complete");
});

test("an aliased import still matches the original exported name", (t) => {
  const repo = makeTempDir(t, "impact-barrel-alias-");
  write(repo, ".gitignore", "snapshot/\n");
  write(repo, "package.json", JSON.stringify({ name: "alias-barrel", private: true, version: "1.0.0" }));
  write(repo, "src/a.ts", "export function foo(): number { return 1; }\nexport function other(): number { return 2; }\n");
  write(repo, "src/index.ts", 'export { foo as publicFoo } from "./a.js";\n');
  write(repo, "src/use.ts", 'import { publicFoo } from "./index.js";\nexport const value = publicFoo();\n');
  write(repo, "src/other.ts", 'import { other } from "./a.js";\nexport const value = other();\n');
  assert.equal(git(repo, "init", "-q").status, 0);
  assert.equal(git(repo, "add", "-A").status, 0);
  assert.equal(git(repo, "commit", "-qm", "base").status, 0);
  assert.equal(run(repo, ["generate"]).status, 0);
  write(repo, "src/a.ts", "export function foo(): number { return 3; }\nexport function other(): number { return 2; }\n");
  const report = impact(repo);
  assert.deepEqual(report.affected.map((entry) => entry.path), ["src/use.ts"]);
  assert.deepEqual(report.affected[0].matchedSymbols, ["publicFoo"]);
});

test("a module-level side effect changes the answer conservatively", (t) => {
  const repo = setup(t);
  write(repo, "src/a.ts", [
    "export function foo(value: string): string { return value.trim(); }",
    "export function other(value: string): string { return value.toUpperCase(); }",
    'foo("side-effect");',
    "",
  ].join("\n"));
  const report = impact(repo);
  const paths = report.affected.map((entry) => entry.path);
  assert.ok(paths.includes("src/consumerA.ts"), paths.join(","));
  assert.ok(paths.includes("src/consumerB.ts"), "a non-declaration edit widens to every barrel consumer");
  assert.equal(report.affected.every((entry) => entry.impactKind === "file-import"), true);
});

test("a namespace re-export is followed instead of pruned", (t) => {
  const repo = makeTempDir(t, "impact-barrel-ns-");
  write(repo, ".gitignore", "snapshot/\n");
  write(repo, "package.json", JSON.stringify({ name: "ns-barrel", private: true, version: "1.0.0" }));
  write(repo, "src/a.ts", "export function foo(): number { return 1; }\n");
  write(repo, "src/index.ts", 'export * as ns from "./a.js";\n');
  write(repo, "src/use.ts", 'import { ns } from "./index.js";\nexport const value = ns.foo();\n');
  assert.equal(git(repo, "init", "-q").status, 0);
  assert.equal(git(repo, "add", "-A").status, 0);
  assert.equal(git(repo, "commit", "-qm", "base").status, 0);
  assert.equal(run(repo, ["generate"]).status, 0);
  write(repo, "src/a.ts", "export function foo(): number { return 2; }\n");
  const report = impact(repo);
  assert.deepEqual(report.affected.map((entry) => entry.path), ["src/use.ts"]);
  assert.equal(report.affected[0].impactKind, "direct-symbol");
  assert.equal(report.affected[0].matchedSymbols.includes("ns"), true);
});

test("direct non-barrel symbol pruning does not inflate prunedByBarrel", (t) => {
  const repo = makeTempDir(t, "impact-direct-prune-");
  write(repo, ".gitignore", "snapshot/\n");
  write(repo, "package.json", JSON.stringify({ name: "direct-prune", private: true, version: "1.0.0" }));
  write(repo, "src/a.ts", "export function foo(): number { return 1; }\nexport function bar(): number { return 2; }\n");
  write(repo, "src/useBar.ts", 'import { bar } from "./a.js";\nexport const value = bar();\n');
  assert.equal(git(repo, "init", "-q").status, 0);
  assert.equal(git(repo, "add", "-A").status, 0);
  assert.equal(git(repo, "commit", "-qm", "base").status, 0);
  assert.equal(run(repo, ["generate"]).status, 0);
  write(repo, "src/a.ts", "export function foo(): number { return 99; }\nexport function bar(): number { return 2; }\n");
  const report = impact(repo);
  assert.deepEqual(report.affected, []);
  assert.equal(report.prunedByBarrel, 0);
  assert.ok(report.warnings.some((warning) => /consumer edge\(s\) were pruned/.test(warning)));
});

test("a named default export reaches a default importer", (t) => {
  const repo = makeTempDir(t, "impact-default-");
  write(repo, ".gitignore", "snapshot/\n");
  write(repo, "package.json", JSON.stringify({ name: "default-export", private: true, version: "1.0.0" }));
  write(repo, "src/page.ts", "export default function Page(): number { return 1; }\n");
  write(repo, "src/app.ts", 'import Page from "./page.js";\nexport const page = Page();\n');
  assert.equal(git(repo, "init", "-q").status, 0);
  assert.equal(git(repo, "add", "-A").status, 0);
  assert.equal(git(repo, "commit", "-qm", "base").status, 0);
  assert.equal(run(repo, ["generate"]).status, 0);
  write(repo, "src/page.ts", "export default function Page(): number { return 2; }\n");
  const report = impact(repo);
  assert.ok(report.affected.some((entry) => entry.path === "src/app.ts"), JSON.stringify(report.affected));
});

test("a multi-file change propagates through a changed consumer", (t) => {
  const repo = makeTempDir(t, "impact-multi-");
  write(repo, ".gitignore", "snapshot/\n");
  write(repo, "package.json", JSON.stringify({ name: "multi-change", private: true, version: "1.0.0" }));
  write(repo, "src/a.ts", "export function foo(): number { return 1; }\n");
  write(repo, "src/b.ts", 'import { foo } from "./a.js";\nexport function usesFoo(): number { return foo(); }\nexport function other(): number { return 2; }\n');
  write(repo, "src/c.ts", 'import { usesFoo } from "./b.js";\nexport const value = usesFoo();\n');
  assert.equal(git(repo, "init", "-q").status, 0);
  assert.equal(git(repo, "add", "-A").status, 0);
  assert.equal(git(repo, "commit", "-qm", "base").status, 0);
  assert.equal(run(repo, ["generate"]).status, 0);
  write(repo, "src/a.ts", "export function foo(): number { return 3; }\n");
  write(repo, "src/b.ts", 'import { foo } from "./a.js";\nexport function usesFoo(): number { return foo(); }\nexport function other(): number { return 4; }\n');
  const report = impact(repo);
  assert.ok(report.affected.some((entry) => entry.path === "src/c.ts"), JSON.stringify(report.affected));
});
