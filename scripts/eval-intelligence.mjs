#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist", "bin.js");
const JSON_FLAG = process.argv.includes("--json");

function run(cwd, args, timeout = 120000) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CI: "1", SNAPSHOT_NO_UPDATE_CHECK: "1" }
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    elapsedMs: Date.now() - started
  };
}

function mustRun(cwd, args, label) {
  const result = run(cwd, args);
  if (result.status !== 0) {
    throw new Error(
      label + " failed with exit " + result.status + "\n" + result.stderr.trim() + "\n" + result.stdout.trim()
    );
  }
  return result;
}

function writeFixture(root, files) {
  for (const [relative, text] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

function git(root, args) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (result.status !== 0) {
    throw new Error("git " + args.join(" ") + " failed: " + (result.stderr ?? "").trim());
  }
}

function prepare(name, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-eval-" + name + "-"));
  writeFixture(root, files);
  mustRun(root, ["init", "--yes"], "init " + name);
  mustRun(root, ["generate", "--format", "json"], "generate " + name);
  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.email=eval@example.com", "-c", "user.name=eval", "commit", "-qm", "base"]);
  return root;
}

function parseJson(result, label) {
  try {
    return JSON.parse(result.stdout);
  } catch (err) {
    throw new Error(label + " did not print JSON: " + (err instanceof Error ? err.message : String(err)));
  }
}

function affectedPaths(report) {
  return (report.affected ?? []).map((entry) => entry.path).sort();
}

function testPaths(report) {
  return (report.tests ?? []).map((entry) => entry.path).sort();
}

function overlap(expected, actual) {
  const wanted = new Set(expected);
  return actual.filter((item) => wanted.has(item)).length;
}

function evaluate(name, root, changed, expectedAffected, expectedTests, extra = {}) {
  const cold = run(root, ["impact", "--diff", "HEAD", "--format", "json", "--depth", "4"]);
  if (cold.status !== 0) throw new Error(name + " impact failed: " + cold.stderr.trim());
  const report = parseJson(cold, name);
  const actual = affectedPaths(report);
  const tests = testPaths(report);
  const truePositive = overlap(expectedAffected, actual);
  const precision = actual.length === 0 ? 1 : truePositive / actual.length;
  const recall = expectedAffected.length === 0 ? 1 : truePositive / expectedAffected.length;
  const falsePositive = actual.filter((item) => !expectedAffected.includes(item));
  const testsHit = overlap(expectedTests, tests);
  const warm = run(root, ["impact", "--diff", "HEAD", "--format", "json", "--depth", "4"]);
  const warmReport = parseJson(warm, name);
  const result = {
    fixture: name,
    base: report.base,
    changed,
    expectedAffected,
    affected: actual,
    expectedTests,
    tests,
    precision,
    recall,
    falsePositive,
    testsHit,
    prunedByBarrel: report.prunedByBarrel ?? 0,
    trust: report.trust ?? null,
    coldMs: cold.elapsedMs,
    warmMs: warm.elapsedMs,
    pass:
      expectedAffected.every((item) => actual.includes(item)) &&
      falsePositive.length === 0 &&
      expectedTests.every((item) => tests.includes(item)) &&
      (extra.requirePruned === undefined || (report.prunedByBarrel ?? 0) >= extra.requirePruned) &&
      (extra.trustSource === undefined || report.trust?.indexSource === extra.trustSource)
  };
  return { result, report, warmReport };
}

function schemaMetrics() {
  const entry = path.join(ROOT, "dist", "mcp.js");
  if (!fs.existsSync(entry)) return null;
  try {
    return import(pathToFileURL(entry).href + "?eval=" + Date.now()).then((module) => {
      const built = module.buildTools();
      return {
        tools: built.length,
        tokens: Math.ceil(JSON.stringify(built).length / 4)
      };
    });
  } catch {
    return null;
  }
}

const fixtures = [];
const tempRoots = [];

try {
  if (!fs.existsSync(CLI)) throw new Error("Build first: " + CLI + " is missing");

  {
    const root = prepare("barrel", {
      "package.json": JSON.stringify({ name: "barrel", private: true, version: "1.0.0" }, null, 2) + "\n",
      "src/a.ts": "export function foo(value: string): string { return value.trim(); }\n",
      "src/b.ts": "export function bar(value: string): string { return value.toLowerCase(); }\n",
      "src/index.ts": "export * from \"./a.js\";\nexport * from \"./b.js\";\n",
      "src/consumerA.ts": "import { foo } from \"./index.js\";\nexport const a = foo(\" a \");\n",
      "src/consumerB.ts": "import { bar } from \"./index.js\";\nexport const b = bar(\"B\");\n",
      "tests/foo.test.ts": "import { foo } from \"../src/index.js\";\nexport const result = foo(\"x\");\n"
    });
    tempRoots.push(root);
    fs.writeFileSync(
      path.join(root, "src", "a.ts"),
      "export function foo(value: string): string { return value.trim() + \"!\"; }\n"
    );
    fixtures.push(evaluate("barrel", root, "src/a.ts", ["src/consumerA.ts"], ["tests/foo.test.ts"], {
      requirePruned: 1
    }).result);
  }

  {
    const root = prepare("alias", {
      "package.json": JSON.stringify({ name: "alias", private: true, version: "1.0.0" }, null, 2) + "\n",
      "jsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }, null, 2) + "\n",
      "src/util.ts": "export function util(): number { return 1; }\n",
      "src/app.ts": "import { util } from \"@/util\";\nexport const app = util();\n",
      "tests/app.test.ts": "import { app } from \"../src/app.js\";\nexport const result = app;\n"
    });
    tempRoots.push(root);
    fs.writeFileSync(path.join(root, "src", "util.ts"), "export function util(): number { return 2; }\n");
    fixtures.push(evaluate("alias", root, "src/util.ts", ["src/app.ts"], ["tests/app.test.ts"]).result);
  }

  {
    const root = prepare("workspace", {
      "package.json": JSON.stringify({ name: "workspace", private: true, version: "1.0.0", workspaces: ["packages/*", "apps/*"] }, null, 2) + "\n",
      "packages/core/package.json": JSON.stringify({ name: "@acme/core", version: "1.0.0", exports: { ".": "./src/index.ts", "./button": "./src/button.ts" } }, null, 2) + "\n",
      "packages/core/src/index.ts": "export const core = 1;\n",
      "packages/core/src/button.ts": "export function button(): string { return \"button\"; }\n",
      "apps/web/package.json": JSON.stringify({ name: "@acme/web", version: "1.0.0", private: true }, null, 2) + "\n",
      "apps/web/src/app.ts": "import { button } from \"@acme/core/button\";\nexport const app = button();\n"
    });
    tempRoots.push(root);
    fs.writeFileSync(
      path.join(root, "packages", "core", "src", "button.ts"),
      "export function button(): string { return \"button2\"; }\n"
    );
    fixtures.push(evaluate("workspace", root, "packages/core/src/button.ts", ["apps/web/src/app.ts"], []).result);
  }

  {
    const root = prepare("bindings", {
      "package.json": JSON.stringify({ name: "bindings", private: true, version: "1.0.0" }, null, 2) + "\n",
      "src/types.ts": "export type Foo = { id: string };\nexport function foo(): Foo { return { id: \"1\" }; }\n",
      "src/index.ts": "export * as types from \"./types.js\";\nexport { foo as publicFoo } from \"./types.js\";\n",
      "src/use.ts": "import { publicFoo } from \"./index.js\";\nexport const value = publicFoo();\n",
      "src/useNamespace.ts": "import { types } from \"./index.js\";\nexport const value: types.Foo = { id: \"2\" };\n"
    });
    tempRoots.push(root);
    fs.writeFileSync(
      path.join(root, "src", "types.ts"),
      "export type Foo = { id: string };\nexport function foo(): Foo { return { id: \"2\" }; }\n"
    );
    fixtures.push(evaluate("bindings", root, "src/types.ts", ["src/use.ts", "src/useNamespace.ts"], []).result);
  }

  {
    const root = prepare("live", {
      "package.json": JSON.stringify({ name: "live", private: true, version: "1.0.0" }, null, 2) + "\n",
      "src/a.ts": "export function a(): number { return 1; }\n",
      "src/caller.ts": "import { a } from \"./a.js\";\nexport const value = a();\n"
    });
    tempRoots.push(root);
    fs.writeFileSync(path.join(root, "src", "a.ts"), "export function a(): number { return 2; }\n");
    fs.writeFileSync(
      path.join(root, "src", "new-caller.ts"),
      "import { a } from \"./a.js\";\nexport const added = a() + 1;\n"
    );
    const evaluated = evaluate("live", root, "src/a.ts", ["src/caller.ts"], [], {
      trustSource: "live-overlay"
    });
    fixtures.push(evaluated.result);
  }

  const schema = await schemaMetrics();
  const summary = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    fixtures,
    passed: fixtures.filter((entry) => entry.pass).length,
    total: fixtures.length,
    schema
  };
  if (JSON_FLAG) {
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  } else {
    for (const fixture of fixtures) {
      process.stdout.write(
        (fixture.pass ? "PASS " : "FAIL ") +
          fixture.fixture +
          " precision=" +
          fixture.precision.toFixed(2) +
          " recall=" +
          fixture.recall.toFixed(2) +
          " affected=" +
          fixture.affected.length +
          " pruned=" +
          fixture.prunedByBarrel +
          " coldMs=" +
          fixture.coldMs +
          " warmMs=" +
          fixture.warmMs +
          "\n"
      );
    }
    process.stdout.write(
      "schema tools=" +
        (schema === null ? "unknown" : schema.tools) +
        " tokens=" +
        (schema === null ? "unknown" : schema.tokens) +
        "\n"
    );
    process.stdout.write(summary.passed + "/" + summary.total + " fixtures passed\n");
  }
  process.exitCode = summary.passed === summary.total ? 0 : 1;
} finally {
  for (const root of tempRoots) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      process.stderr.write("cleanup failed: " + root + "\n");
    }
  }
}
