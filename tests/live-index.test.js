import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildTools } from "../dist/mcp.js";
import { makeTempDir } from "./helpers/temp.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "bin.js");

function write(repo, relative, content) {
  const target = path.join(repo, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function run(repo, args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function fixture(t) {
  const repo = makeTempDir(t, "live-index-");
  write(repo, "package.json", JSON.stringify({ name: "live", version: "1.0.0" }));
  write(repo, "src/a.ts", "export function a(): number { return 1; }\n");
  write(repo, "src/use.ts", 'import { a } from "./a.js";\nexport const use = a();\n');
  return repo;
}

function impact(repo, extra = []) {
  const result = run(repo, ["impact", "--paths", "src/a.ts", "--format", "json", ...extra]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("a fresh repository is indexed in memory without creating snapshot output", (t) => {
  const repo = fixture(t);
  const report = impact(repo);
  assert.equal(report.trust.indexSource, "live-memory");
  assert.equal(report.trust.freshness, "live-computed");
  assert.equal(report.affected[0].path, "src/use.ts");
  assert.equal(fs.existsSync(path.join(repo, "snapshot")), false);
  assert.deepEqual(fs.readdirSync(repo).sort(), ["package.json", "src"]);
});

test("a changed working tree switches to a live overlay and sees new callers", (t) => {
  const repo = fixture(t);
  assert.equal(run(repo, ["generate"]).status, 0);
  write(repo, "src/a.ts", "export function a(): number { return 2; }\n");
  write(repo, "src/new-caller.ts", 'import { a } from "./a.js";\nexport const added = a() + 1;\n');
  const report = impact(repo);
  assert.equal(report.trust.indexSource, "live-overlay");
  assert.equal(report.trust.freshness, "live-computed");
  assert.equal(report.trust.overlayStats.reparsedChanged, 1);
  assert.equal(report.trust.overlayStats.added, 1);
  const paths = report.affected.map((entry) => entry.path);
  assert.ok(paths.includes("src/use.ts"), paths.join(","));
  assert.ok(paths.includes("src/new-caller.ts"), "a file added after generate is visible: " + paths.join(","));
});

test("a sensitive path is reported as skipped, never indexed", (t) => {
  const repo = fixture(t);
  write(repo, ".env", "API_KEY=sk_live_this_is_a_secret_value\n");
  const result = run(repo, ["impact", "--paths", ".env", "--format", "json"]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.changed[0].inSnapshot, false);
  assert.match(report.changed[0].reason, /sensitive-file/);
  assert.equal(report.affected.length, 0);
  assert.ok(!JSON.stringify(report).includes("sk_live_this_is_a_secret_value"));
});

test("live reads are redacted and a sensitive file stays unreadable", async (t) => {
  const repo = fixture(t);
  write(repo, "src/secret.ts", [
    'export const API_KEY = "sk_live_12345678901234567890";',
    "export function show(): string { return API_KEY; }",
    "",
  ].join("\n"));
  write(repo, ".env", "API_KEY=sk_live_do_not_leak_this_value\n");
  const tool = buildTools().find((candidate) => candidate.name === "snapshot_read");
  assert.ok(tool);
  const context = { cwd: repo, roots: [repo], log: () => {} };
  const read = await tool.handler({ path: "src/secret.ts", root: repo }, context);
  assert.notEqual(read.isError, true, read.text);
  assert.match(read.text, /REDACTED/);
  assert.equal(read.text.includes("sk_live_12345678901234567890"), false);
  assert.equal(read.structured.trust.indexSource, "live-memory");
  const denied = await tool.handler({ path: ".env", root: repo }, context);
  assert.equal(denied.isError, true);
  assert.equal(denied.text.includes("sk_live_do_not_leak_this_value"), false);
});

test("--no-cache still answers and still writes nothing into the repository", (t) => {
  const repo = fixture(t);
  const report = impact(repo, ["--no-cache"]);
  assert.equal(report.trust.indexSource, "live-memory");
  assert.equal(fs.existsSync(path.join(repo, "snapshot")), false);
});

test("dirty git working tree hits disk cache safely across runs and invalidates on edits", (t) => {
  const repo = fixture(t);
  write(repo, ".gitignore", "snapshot/\n");
  const runGit = (...args) =>
    spawnSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", ...args], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  assert.equal(runGit("init", "-q").status, 0);
  assert.equal(runGit("add", "-A").status, 0);
  assert.equal(runGit("commit", "-qm", "base").status, 0);
  assert.equal(run(repo, ["generate"]).status, 0);
  write(repo, "src/a.ts", "export function a(): number { return 2; }\n");
  const first = impact(repo);
  assert.equal(first.trust.indexSource, "live-overlay");
  assert.equal(first.trust.freshness, "live-computed");
  const second = impact(repo);
  assert.equal(second.trust.indexSource, "live-overlay");
  assert.equal(second.trust.freshness, "live-computed");
  assert.deepEqual(second.affected.map((entry) => entry.path), ["src/use.ts"]);
  write(repo, "src/added.ts", 'import { a } from "./a.js";\nexport const added = a();\n');
  const third = impact(repo);
  assert.ok(third.affected.some((entry) => entry.path === "src/added.ts"));
});

test("read-only impact and brief succeed even when an unrelated snapshot directory already exists", (t) => {
  const repo = fixture(t);
  write(repo, "snapshot/user-fixture.json", '{"keep":true}\n');
  const impactReport = impact(repo);
  assert.equal(impactReport.trust.indexSource, "live-memory");
  assert.deepEqual(impactReport.affected.map((entry) => entry.path), ["src/use.ts"]);
  const briefRes = run(repo, ["brief", "--paths", "src/a.ts", "--format", "json"]);
  assert.equal(briefRes.status, 0, briefRes.stderr);
  assert.equal(fs.readFileSync(path.join(repo, "snapshot", "user-fixture.json"), "utf8"), '{"keep":true}\n');
});

test("a dirty snapshot is not reused after the working tree is reverted", async (t) => {
  const repo = fixture(t);
  const runGit = (...args) =>
    spawnSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", ...args], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  write(repo, ".gitignore", "snapshot/\n");
  assert.equal(runGit("init", "-q").status, 0);
  assert.equal(runGit("add", "-A").status, 0);
  assert.equal(runGit("commit", "-qm", "base").status, 0);
  write(repo, "src/a.ts", "export function a(): number { return 2; }\n");
  assert.equal(run(repo, ["generate"]).status, 0);
  assert.equal(runGit("checkout", "--", "src/a.ts").status, 0);
  const tool = buildTools().find((candidate) => candidate.name === "snapshot_read");
  assert.ok(tool);
  const read = await tool.handler(
    { path: "src/a.ts", root: repo },
    { cwd: repo, roots: [repo], log: () => {} }
  );
  assert.notEqual(read.isError, true, read.text);
  assert.match(read.text, /return 1/);
  assert.equal(read.text.includes("return 2"), false);
});

test("a UTF-16 live file is decoded, not emitted as NUL-interleaved bytes", async (t) => {
  const repo = fixture(t);
  write(repo, "package.json", JSON.stringify({ name: "live", version: "1.0.0" }));
  const target = path.join(repo, "src/utf16.ts");
  fs.writeFileSync(target, Buffer.from("export const greeting = \"h\u00e9llo\";\n", "utf16le"));
  const tool = buildTools().find((candidate) => candidate.name === "snapshot_read");
  assert.ok(tool);
  const read = await tool.handler(
    { path: "src/utf16.ts", root: repo },
    { cwd: repo, roots: [repo], log: () => {} }
  );
  assert.notEqual(read.isError, true, read.text);
  assert.match(read.text, /h\u00e9llo/);
  assert.equal(read.text.includes("\u0000"), false);
});

test("live reads work on a clean tree when the snapshot skipped parts", async (t) => {
  const repo = fixture(t);
  assert.equal(run(repo, ["generate", "--skip-artifacts", "parts"]).status, 0);
  const tool = buildTools().find((candidate) => candidate.name === "snapshot_read");
  assert.ok(tool);
  const read = await tool.handler(
    { path: "src/a.ts", root: repo },
    { cwd: repo, roots: [repo], log: () => {} }
  );
  assert.notEqual(read.isError, true, read.text);
  assert.match(read.text, /return 1/);
  assert.notEqual(read.structured.trust.indexSource, "snapshot");
});
