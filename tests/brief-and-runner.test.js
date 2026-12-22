import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildBrief, generateSnapshot, planTestRun, resolveConfig } from "../dist/index.js";
import { makeTempDir } from "./helpers/temp.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "bin.js");

function write(root, relative, content) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function run(root, args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function git(root, ...args) {
  return spawnSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function repo(t) {
  const root = makeTempDir(t, "brief-");
  write(root, "package.json", JSON.stringify({ name: "brief", private: true, version: "1.0.0" }));
  write(root, "src/a.ts", "export function a(): number { return 1; }\n");
  write(root, "src/b.ts", 'import { a } from "./a.js";\nexport const b = a();\n');
  write(root, "tests/a.test.ts", 'import { a } from "../src/a.js";\nexport const value = a();\n');
  write(root, ".gitignore", "snapshot/\n");
  return root;
}

test("brief redacts a credential in the diff and keeps JSON stdout pure", (t) => {
  const root = repo(t);
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  write(root, "src/a.ts", 'export const API_KEY = "sk_live_abcdefghijklmnopqrstuvwx";\nexport function a(): number { return 1; }\n');
  const result = run(root, ["brief", "--diff", "HEAD", "--format", "json"]);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.ok(parsed.markdown.startsWith("# Change brief"));
  assert.equal(parsed.markdown.includes("sk_live_abcdefghijklmnopqrstuvwx"), false);
  assert.match(parsed.markdown, /REDACTED/);
  assert.match(parsed.markdown, /## Diff \(redacted\)/);
});

test("brief writes inside the repository and refuses an escape", (t) => {
  const root = repo(t);
  const written = run(root, ["brief", "--paths", "src/a.ts", "--out", "notes/brief.md"]);
  assert.equal(written.status, 0, written.stderr);
  assert.ok(fs.existsSync(path.join(root, "notes", "brief.md")));
  const escaped = run(root, ["brief", "--paths", "src/a.ts", "--out", "../escape.md"]);
  assert.notEqual(escaped.status, 0);
  assert.match(escaped.stderr, /inside the repository/);
});

test("brief --out refuses a symlinked parent before creating anything outside", (t) => {
  const root = repo(t);
  const outside = makeTempDir(t, "brief-outside-parent-");
  const link = path.join(root, "linked-dir");
  try {
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  } catch {
    t.skip("this filesystem does not allow creating directory links");
    return;
  }
  const result = run(root, ["brief", "--paths", "src/a.ts", "--out", "linked-dir/newdir/brief.md"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /outside the repository/);
  assert.equal(fs.existsSync(path.join(outside, "newdir")), false);
});

test("brief --out refuses a hard link and a symlink at the target", (t) => {
  const root = repo(t);
  const outside = makeTempDir(t, "brief-outside-");
  const outsideFile = path.join(outside, "outside.txt");
  fs.writeFileSync(outsideFile, "keep\n");
  const hard = path.join(root, "hard.md");
  fs.linkSync(outsideFile, hard);
  const hardResult = run(root, ["brief", "--paths", "src/a.ts", "--out", "hard.md"]);
  assert.notEqual(hardResult.status, 0);
  assert.match(hardResult.stderr, /regular file|hard link/);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "keep\n");

  const link = path.join(root, "link.md");
  try {
    fs.symlinkSync(outsideFile, link);
  } catch {
    return;
  }
  const linkResult = run(root, ["brief", "--paths", "src/a.ts", "--out", "link.md"]);
  assert.notEqual(linkResult.status, 0);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "keep\n");
});

test("brief --diff omits a tracked sensitive file and redacts a Dockerfile assignment", (t) => {
  const root = repo(t);
  write(root, ".env", "DB_PASSWORD=old\n");
  write(root, "Dockerfile", "FROM node:18\n");
  git(root, "init", "-q");
  git(root, "add", "-A", "-f");
  git(root, "commit", "-qm", "base");
  write(root, ".env", "DB_PASSWORD=leaked_env_value\n");
  write(root, "Dockerfile", "FROM node:18\nENV API_KEY docker_leaked_value\n");
  const result = run(root, ["brief", "--diff", "HEAD", "--format", "json"]);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.markdown.includes("leaked_env_value"), false);
  assert.equal(parsed.markdown.includes("docker_leaked_value"), false);
  assert.match(parsed.markdown, /sensitive or excluded file section/);
});

test("brief question mode includes the planner's files", (t) => {
  const root = repo(t);
  const result = run(root, ["brief", "how does a work?", "--format", "json"]);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.match(parsed.markdown, /# Question brief/);
  assert.ok(parsed.files.some((file) => file.path === "src/a.ts"), JSON.stringify(parsed.files));
});

test("planTestRun selects vitest related mode without a shell", (t) => {
  const root = makeTempDir(t, "runner-vitest-");
  write(root, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(root, "node_modules/vitest/package.json", JSON.stringify({ name: "vitest", version: "1.0.0" }));
  write(root, "node_modules/vitest/vitest.mjs", "export {};\n");
  const plan = planTestRun(root, {
    changedPaths: ["src/a.ts", "packages/x/src/b.ts"],
    testPaths: ["tests/a.test.ts"],
  });
  assert.equal(plan.kind, "vitest");
  assert.equal(plan.command, process.execPath);
  assert.deepEqual(plan.args.slice(0, 3), [path.join(root, "node_modules/vitest/vitest.mjs"), "related", "src/a.ts"]);
  assert.ok(plan.args.includes("--run"));
  assert.equal(plan.warning, undefined);
});

test("planTestRun warns when a build or test configuration moved", (t) => {
  const root = makeTempDir(t, "runner-config-");
  write(root, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(root, "node_modules/jest/package.json", JSON.stringify({ name: "jest", version: "1.0.0" }));
  write(root, "node_modules/jest/bin/jest.js", "module.exports = {};\n");
  const plan = planTestRun(root, {
    changedPaths: ["jest.config.js", "src/a.ts"],
    testPaths: [],
  });
  assert.equal(plan.kind, "jest");
  assert.match(plan.warning, /full suite/);
  assert.ok(plan.args.includes("--findRelatedTests"));
});

test("planTestRun falls back to node --test with candidate paths", (t) => {
  const root = makeTempDir(t, "runner-node-");
  write(root, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  const plan = planTestRun(root, {
    changedPaths: ["src/a.ts"],
    testPaths: ["tests/a.test.ts", "../../escape.test.ts"],
  });
  assert.equal(plan.kind, "node-test");
  assert.deepEqual(plan.args, ["--test", "tests/a.test.ts"]);
});

test("impact --tests-paths prints one candidate path per line", (t) => {
  const root = repo(t);
  const result = run(root, ["impact", "--paths", "src/a.ts", "--tests-paths"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "tests/a.test.ts");
});

test("skill --install --target agents --with-mcp writes the portable target and merges .mcp.json", (t) => {
  const root = makeTempDir(t, "skill-agents-");
  write(root, ".mcp.json", JSON.stringify({ mcpServers: { other: { command: "other" } } }, null, 2) + "\n");
  const result = run(root, ["skill", "--install", "--target", "agents", "--with-mcp"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(root, ".agents", "skills", "codebase-snapshot", "SKILL.md")));
  const config = JSON.parse(fs.readFileSync(path.join(root, ".mcp.json"), "utf8"));
  assert.deepEqual(config.mcpServers.other, { command: "other" });
  assert.deepEqual(config.mcpServers["codebase-snapshot"], {
    command: "npx",
    args: ["-y", "codebase-snapshot@latest", "mcp"],
  });
  const second = run(root, ["skill", "--install", "--target", "agents", "--with-mcp"]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, ".mcp.json"), "utf8")).mcpServers.other.command, "other");
});

test("runner refuses empty changed sets for vitest and custom test runners instead of falling back", (t) => {
  const vitestRoot = makeTempDir(t, "runner-vitest-empty-");
  write(vitestRoot, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(vitestRoot, "node_modules/vitest/package.json", JSON.stringify({ name: "vitest", version: "1.0.0" }));
  write(vitestRoot, "node_modules/vitest/vitest.mjs", "export {};\n");
  const vitestEmpty = planTestRun(vitestRoot, { changedPaths: [], testPaths: ["tests/a.test.ts"] });
  assert.equal(vitestEmpty.kind, "none");
  assert.match(vitestEmpty.warning, /Vitest related mode/);

  const customRoot = makeTempDir(t, "runner-custom-");
  write(customRoot, "package.json", JSON.stringify({ name: "r", version: "1.0.0", scripts: { test: "mocha" } }));
  const customPlan = planTestRun(customRoot, { changedPaths: ["src/a.ts"], testPaths: ["tests/a.test.js"] });
  assert.equal(customPlan.kind, "none");
  assert.match(customPlan.warning, /Vitest, Jest, or node --test/);
});

test("cli brief enforces option rules, forwards depth, includes trust, and impact precise renders in text/markdown", (t) => {
  const root = repo(t);
  write(root, "src/c.ts", 'import { b } from "./b.js";\nexport const c = b;\n');
  const badMix = run(root, ["brief", "why?", "--paths", "src/a.ts"]);
  assert.equal(badMix.status, 2);
  const badWindow = run(root, ["brief", "--paths", "src/a.ts", "--lines-per-file", "5"]);
  assert.equal(badWindow.status, 2);
  const badSkillFlag = run(root, ["skill", "--with-mcp"]);
  assert.equal(badSkillFlag.status, 2);

  const briefDepth1 = run(root, ["brief", "--paths", "src/a.ts", "--depth", "1", "--format", "json"]);
  assert.equal(briefDepth1.status, 0, briefDepth1.stderr);
  const parsedBrief = JSON.parse(briefDepth1.stdout);
  assert.ok(parsedBrief.trust);
  assert.equal(parsedBrief.files.some((entry) => entry.path === "src/c.ts"), false);

  const preciseMd = run(root, ["impact", "--paths", "src/a.ts", "--precise", "--include-imports", "--format", "markdown"]);
  assert.equal(preciseMd.status, 0, preciseMd.stderr);
  assert.match(preciseMd.stdout, /## Precise symbol references/);
  assert.match(preciseMd.stdout, /src\/b\.ts:2/);
});

test("brief and impact work cleanly on an unborn git repository with no commits yet", (t) => {
  const root = repo(t);
  assert.equal(git(root, "init", "-q").status, 0);
  assert.equal(git(root, "add", "src/a.ts").status, 0);
  const impactRes = run(root, ["impact", "--format", "json"]);
  assert.equal(impactRes.status, 0, impactRes.stderr);
  const impactJson = JSON.parse(impactRes.stdout);
  assert.ok(impactJson.changed.some((entry) => entry.path === "src/a.ts"));
  const briefRes = run(root, ["brief", "--format", "json"]);
  assert.equal(briefRes.status, 0, briefRes.stderr);
  const briefJson = JSON.parse(briefRes.stdout);
  assert.match(briefJson.markdown, /# Change brief/);
});

test("brief caps large diffs and labels truncated file windows honestly", (t) => {
  const root = makeTempDir(t, "brief-budget-");
  write(root, "package.json", JSON.stringify({ name: "brief-cap", private: true, version: "1.0.0" }));
  write(root, "src/big.ts", Array.from({ length: 40 }, (_, i) => `export const line${i} = ${i};`).join("\n") + "\n");
  assert.equal(git(root, "init", "-q").status, 0);
  assert.equal(git(root, "add", "-A").status, 0);
  assert.equal(git(root, "commit", "-qm", "base").status, 0);
  write(root, "src/big.ts", Array.from({ length: 120 }, (_, i) => `export const line${i} = ${i + 1};`).join("\n") + "\n");
  const res = run(root, ["brief", "--diff", "HEAD", "--max-tokens", "500", "--lines-per-file", "10", "--format", "json"]);
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.ok(parsed.usedTokens <= 500 || parsed.markdown.includes("diff truncated"), `used=${parsed.usedTokens}`);
  assert.equal(parsed.overBudget, parsed.usedTokens > 500, "overBudget reports the actual total");
  const win = run(root, ["brief", "--paths", "src/big.ts", "--lines-per-file", "10", "--format", "json"]);
  assert.equal(win.status, 0, win.stderr);
  const winJson = JSON.parse(win.stdout);
  assert.match(winJson.markdown, /\[Lines 1-10 of 121\]/);
});

test("brief reports an over-budget whole document with a budget note", (t) => {
  const root = makeTempDir(t, "brief-over-");
  write(root, "package.json", JSON.stringify({ name: "brief-over", private: true, version: "1.0.0" }));
  for (let index = 0; index < 30; index += 1) {
    write(root, `src/f${String(index).padStart(2, "0")}.ts`, `export const value${index} = ${index};\n`);
  }
  assert.equal(git(root, "init", "-q").status, 0);
  assert.equal(git(root, "add", "-A").status, 0);
  assert.equal(git(root, "commit", "-qm", "base").status, 0);
  for (let index = 0; index < 30; index += 1) {
    write(root, `src/f${String(index).padStart(2, "0")}.ts`, `export const value${index} = ${index + 1};\n`);
  }
  const res = run(root, ["brief", "--diff", "HEAD", "--max-tokens", "500", "--format", "json"]);
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.overBudget, true, "the impact preamble exceeds the file-window budget");
  assert.ok(parsed.usedTokens > 500);
  assert.match(parsed.markdown, /Budget note: the selected source windows fit/);
});


test("a candidate test named like a flag is passed as a path", (t) => {
  const root = makeTempDir(t, "runner-dash-");
  write(root, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(root, "-bad.test.ts", "export {};\n");
  const plan = planTestRun(root, { changedPaths: [], testPaths: ["-bad.test.ts"] });
  assert.equal(plan.kind, "node-test");
  assert.ok(plan.args.includes("./-bad.test.ts"), plan.args.join(" "));
});


test("brief --no-live reads the persisted part, not the edited working tree", (t) => {
  const root = repo(t);
  assert.equal(run(root, ["generate"]).status, 0);
  write(root, "src/a.ts", "export function a(): number { return 99; }\n");
  const result = run(root, ["brief", "--paths", "src/a.ts", "--no-live", "--format", "json"]);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.match(parsed.markdown, /return 1/);
  assert.equal(parsed.markdown.includes("return 99"), false);
});

test("brief escapes route and test paths, including bidi controls and backticks", (t) => {
  const root = repo(t);
  assert.equal(run(root, ["generate"]).status, 0);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "snapshot", "manifest.json"), "utf8"));
  const source = manifest.files.find((file) => file.relativePath === "src/a.ts");
  const testFile = manifest.files.find((file) => file.relativePath === "tests/a.test.ts");
  assert.ok(source, "the fixture source is in the snapshot");
  assert.ok(testFile, "the fixture test is in the snapshot");
  const routePath = "src/a\u202E`<img src=x>.ts";
  const testPath = "tests/a\u202E`b.test.ts";
  manifest.files.push({ ...source, relativePath: routePath, hashSha256: "0".repeat(64) });
  testFile.relativePath = testPath;
  const testImport = manifest.indexes.imports.byFile.find((entry) => entry.path === "tests/a.test.ts");
  assert.ok(testImport, "the fixture test has an import index");
  testImport.path = testPath;
  manifest.indexes.imports.byFile.push({ path: routePath, imports: [], exports: ["a"] });
  manifest.indexes.routes.push({ path: routePath, methods: ["GET"], part: source.part });

  const brief = buildBrief({
    cwd: root,
    manifest,
    changes: { base: { kind: "paths", value: "explicit" }, paths: [routePath, "src/a.ts"], detail: "explicit paths" },
    readBody: (relativePath) =>
      relativePath === routePath || relativePath === testPath
        ? "export const a = 1;\n"
        : fs.readFileSync(path.join(root, relativePath), "utf8"),
    secretRules: [],
    includeTests: true,
    prComment: true,
  });
  assert.equal(brief.markdown.includes("\u202E"), false, "a raw bidi control must not reach Markdown");
  assert.match(brief.markdown, /\\u202E/);
  const routes = brief.markdown.split("\n").find((line) => line.startsWith("**Routes affected:**"));
  assert.ok(routes && routes.includes("`"), "the route is code-spanned: " + routes);
  const tests = brief.markdown.split("\n").find((line) => line.includes("candidate test") || line.startsWith("- tests/a"));
  assert.ok(tests && tests.includes("\\u202E"), "the test path is escaped: " + tests);
});

test("brief --diff omits a tracked file the config excludes", (t) => {
  const root = repo(t);
  write(root, "snapshot.config.json", JSON.stringify({ excludePatterns: ["internal/**"], outDir: "snapshot" }));
  write(root, "internal/notes.txt", "base\n");
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  write(root, "internal/notes.txt", "secret-diff-content\n");
  const result = run(root, ["brief", "--diff", "HEAD", "--format", "json"]);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.markdown.includes("secret-diff-content"), false);
  assert.equal(parsed.markdown.includes("+++ b/internal/notes.txt"), false);
});
