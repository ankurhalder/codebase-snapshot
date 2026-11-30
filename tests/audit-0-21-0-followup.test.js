/**
 * Regression tests for the 0.21.0 follow-up audit.
 *
 * Each test pins one defect with the reproduction from the audit: a parts junction, a stale
 * freshness stamp, a false-positive MCP audit, mixed shell expansions, type-only import edges,
 * a shadowed exact symbol, an import side effect, a sensitive serve response, and JSON stdout.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import test from "node:test";

import {
  DEFAULT_SECRET_PATTERNS,
  generateSnapshot,
  resolveConfig,
  scanAndRedactSecrets,
  startWebServer,
  validateSnapshot,
} from "../dist/index.js";
import { buildResourceProvider, buildTools } from "../dist/mcp.js";
import { makeTempDir } from "./helpers/temp.js";

const BIN = path.resolve("dist/bin.js");

function fixture(t, files = {}) {
  const root = makeTempDir(t, "audit-0-21-0-");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0" }));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
  for (const [relative, text] of Object.entries(files)) {
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  return root;
}

function generate(root) {
  const config = resolveConfig({ outDir: "snapshot" }, {}, root);
  generateSnapshot(config);
  return config;
}

function run(root, args) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: "utf8" });
}

function tool(name) {
  const found = buildTools().find((candidate) => candidate.name === name);
  assert.ok(found, "tool exists: " + name);
  return found;
}

function contextFor(root) {
  return { cwd: root, roots: [root], log: () => {}, noConfig: true };
}

test("F-01: a parts junction cannot escape validation or brief --no-live", (t) => {
  const root = fixture(t);
  const config = generate(root);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "snapshot", "manifest.json"), "utf8"));
  const external = makeTempDir(t, "audit-0-21-0-external-");
  const fence = String.fromCharCode(96).repeat(4);
  fs.writeFileSync(
    path.join(external, manifest.parts[0].filename),
    "# external\n\n### FILE: src/a.ts\n\n#### Content\n\n" + fence + "ts\nHOST_SECRET_MARKER\n" + fence + "\n"
  );
  const parts = path.join(root, "snapshot", "parts");
  fs.rmSync(parts, { recursive: true, force: true });
  try {
    fs.symlinkSync(external, parts, "junction");
  } catch {
    t.skip("this filesystem does not allow creating junctions");
    return;
  }

  const result = validateSnapshot(config);
  assert.equal(result.valid, false);
  assert.ok(result.drift.partIssues.some((issue) => issue.issue.includes("outside")));
  assert.equal(JSON.stringify(result).includes("HOST_SECRET_MARKER"), false);

  const brief = run(root, ["brief", "--paths", "src/a.ts", "--no-live"]);
  assert.equal(brief.status, 0, brief.stderr);
  assert.equal(brief.stdout.includes("HOST_SECRET_MARKER"), false, "the external body must not be read");
});

test("F-02: a persisted snapshot reports unknown freshness, not current", async (t) => {
  const root = fixture(t);
  generate(root);
  fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 2;\n");
  const outcome = await tool("snapshot_impact").handler(
    { paths: ["src/a.ts"], live: false },
    contextFor(root)
  );
  assert.equal(outcome.structured.trust.indexSource, "snapshot");
  assert.equal(outcome.structured.trust.freshness, "unknown");
  assert.ok(outcome.structured.trust.reasons.some((reason) => /unverified/i.test(reason)));
});

test("F-03: snapshot_validate audit does not treat TypeScript expressions as secrets", async (t) => {
  const root = fixture(t, {
    "src/config.ts": "export const cfg = { password: opts.db.password };\n",
  });
  generate(root);
  const outcome = await tool("snapshot_validate").handler({ mode: "audit" }, contextFor(root));
  const secrets = outcome.structured.checks.find((check) => check.id === "secrets.artifacts");
  assert.equal(secrets.status, "pass", JSON.stringify(secrets));
  assert.notEqual(outcome.isError, true);
});

test("F-04: a literal tail after a shell expansion is masked, not exempted", () => {
  const cases = [
    ['API_TOKEN="${PREFIX}hardcoded_live_secret_98765"', "scripts/deploy.sh"],
    ['DB_PASSWORD="$ENV-real_password_123"', "scripts/deploy.sh"],
    ['DB_PASSWORD="${DB_PASSWORD:-my\'secret}"', "scripts/deploy.sh"],
  ];
  for (const [line, file] of cases) {
    const { redacted } = scanAndRedactSecrets(line, DEFAULT_SECRET_PATTERNS, file);
    assert.equal(/hardcoded_live_secret|real_password|my'secret/.test(redacted), false, redacted);
  }
  const pure = 'PASSWORD="${PASSWORD:-$(load secret)}"';
  assert.equal(scanAndRedactSecrets(pure, DEFAULT_SECRET_PATTERNS, "run.sh").redacted, pure);
  const nested = 'CRON_SECRET="${CRON_SECRET:-$(load_var CRON_SECRET "$PROBE_ENV_FILE" || true)}"';
  assert.equal(scanAndRedactSecrets(nested, DEFAULT_SECRET_PATTERNS, "a.sh").redacted, nested);
});

test("F-06: unquoted YAML references survive and the fallback alone is masked", () => {
  const scan = (line) => scanAndRedactSecrets(line, DEFAULT_SECRET_PATTERNS, "docker-compose.yml").redacted;
  assert.equal(scan("password: $DB_PASSWORD"), "password: $DB_PASSWORD");
  assert.equal(scan("password: ${DB_PASSWORD}"), "password: ${DB_PASSWORD}");
  assert.equal(
    scan("POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-hunter2}"),
    "POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:[REDACTED: potential secret-like value omitted from snapshot]}"
  );
  assert.equal(scan("secret: $$w0rdSecr3t"), "secret: [REDACTED: potential secret-like value omitted from snapshot]");
});

test("F-07: a type-only import is not a runtime edge and does not propagate", (t) => {
  const root = fixture(t, {
    "src/a.ts": "export interface A { x: number }\n",
    "src/b.ts": 'import type { A } from "./a";\nexport function f() { return 1; }\n',
    "src/c.ts": 'import { f } from "./b";\nexport const g = f();\n',
  });
  const generated = run(root, ["generate"]);
  assert.equal(generated.status, 0, generated.stderr);
  const impacted = run(root, ["impact", "--paths", "src/a.ts", "--format", "json"]);
  assert.equal(impacted.status, 0, impacted.stderr);
  const report = JSON.parse(impacted.stdout);
  const byPath = new Map(report.affected.map((entry) => [entry.path, entry]));
  assert.equal(byPath.get("src/b.ts")?.impactKind, "type-only");
  assert.equal(byPath.has("src/c.ts"), false, "a type-only import must stop runtime propagation");
});

test("F-08: an exact symbol is promoted over its earlier path match", async (t) => {
  const files = {};
  for (let index = 0; index < 10; index += 1) {
    files["src/a/a-foo-" + index + ".ts"] = "export const v" + index + " = " + index + ";\n";
  }
  files["src/z/foo.ts"] = "export function foo() { return 1; }\n";
  const root = fixture(t, files);
  assert.equal(run(root, ["generate"]).status, 0);
  const outcome = await tool("snapshot_locate").handler(
    { query: "foo", limit: 5, includeReferences: true },
    contextFor(root)
  );
  const first = outcome.structured.matches[0];
  assert.equal(first.path, "src/z/foo.ts");
  assert.equal(first.matchedBy, "symbol");
  assert.equal(outcome.structured.references?.[0]?.name, "foo");
});

test("F-11: importing codebase-snapshot/cli from another cli.js has no side effect", (t) => {
  const root = makeTempDir(t, "audit-0-21-0-cli-");
  // The host file is deliberately named cli.js; without this manifest Node 18 reads it as
  // CommonJS and rejects the ESM import before the side-effect check is exercised.
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  fs.writeFileSync(
    path.join(root, "cli.js"),
    "import { parseCliArgs } from " + JSON.stringify(pathToFileURL(path.resolve("dist/cli.js")).href) + ";\n" +
      'console.log("HOST_OK", typeof parseCliArgs);\n'
  );
  const host = spawnSync(process.execPath, [path.join(root, "cli.js"), "--help"], { encoding: "utf8" });
  assert.equal(host.status, 0, host.stderr);
  assert.match(host.stdout, /^HOST_OK function/);
  assert.equal(host.stderr, "");
});

test("F-12: serve refuses a snapshot generated with --include-sensitive-files", async (t) => {
  const root = fixture(t, { ".env": "DB_PASSWORD=hunter2\n" });
  const generated = run(root, ["generate", "--include-sensitive-files"]);
  assert.equal(generated.status, 0, generated.stderr);
  const server = await startWebServer({ cwd: root, port: 0, log: () => {} });
  t.after(() => server.close());
  for (const target of ["api/snapshot?path=snapshot", "api/snapshot.zip?path=snapshot"]) {
    const response = await fetch(server.url + target, {
      headers: { authorization: "Bearer " + server.token },
    });
    assert.equal(response.status, 403, target);
    assert.match(await response.text(), /--include-sensitive-files/);
  }
});

test("F-13: report URIs are not advertised for a sensitive snapshot", async (t) => {
  const root = fixture(t, { ".env": "DB_PASSWORD=hunter2\n" });
  assert.equal(run(root, ["generate", "--include-sensitive-files"]).status, 0);
  const listed = await buildResourceProvider().list(contextFor(root));
  assert.equal(listed.some((resource) => resource.uri.startsWith("snapshot://reports/")), false);
});

test("F-13: impact --tests-paths --format json emits a JSON array", (t) => {
  const root = fixture(t, {
    "tests/a.test.ts": 'import { a } from "../src/a";\nconsole.log(a);\n',
  });
  assert.equal(run(root, ["generate"]).status, 0);
  const impacted = run(root, ["impact", "--paths", "src/a.ts", "--tests-paths", "--format", "json"]);
  assert.equal(impacted.status, 0, impacted.stderr);
  assert.deepEqual(JSON.parse(impacted.stdout), ["tests/a.test.ts"]);
});
