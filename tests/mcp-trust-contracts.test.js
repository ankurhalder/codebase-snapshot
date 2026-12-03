import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";

import { buildTools } from "../dist/mcp.js";
import { makeTempDir } from "./helpers/temp.js";

/**
 * The deep audit's MCP-side contract defects.
 *
 * F1: `snapshot_locate` stopped its text scan at 4 MiB and still said `coverage: "complete"`.
 * F5: `snapshot_validate` rejected every digest-affecting option `snapshot_generate` accepts.
 * D9: a `live: false, precise: true` impact pass compiled previewed or skeletonised bodies and
 *     called the empty result complete.
 * D10: `snapshot_read` told the model to page past a clipped line.
 * D6: an admitted in-root file symlink was listed but never readable through the live index.
 */

const tools = new Map(buildTools().map((tool) => [tool.name, tool]));

function write(root, relative, content) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function contextFor(root) {
  return { cwd: root, roots: [root], log: () => {} };
}

async function call(name, args, context) {
  const tool = tools.get(name);
  assert.ok(tool, name + " exists");
  return tool.handler(args, context);
}

test("locate reports the 4 MiB text-search cap", async (t) => {
  const root = makeTempDir(t, "locate-cap-");
  write(root, "package.json", JSON.stringify({ name: "cap", version: "1.0.0" }));
  write(root, "aa_big.txt", "x".repeat(4 * 1024 * 1024 + 64 * 1024));
  write(root, "zz_last.txt", "NEEDLE_AT_END\n");
  const outcome = await call("snapshot_locate", { query: "NEEDLE_AT_END", by: "text" }, contextFor(root));
  assert.notEqual(outcome.isError, true, outcome.text);
  assert.equal(outcome.structured.trust.coverage, "partial");
  assert.ok(
    outcome.structured.trust.reasons.some((reason) => /4 MiB/.test(reason)),
    JSON.stringify(outcome.structured.trust.reasons)
  );
  assert.match(outcome.text, /4 MiB/);
});

test("generate and validate accept the same digest-affecting options", async (t) => {
  const root = makeTempDir(t, "mcp-parity-");
  write(root, "package.json", JSON.stringify({ name: "parity", version: "1.0.0" }));
  write(root, "src/app.ts", "// comment\nexport function app(): number {\n  return 1;\n}\n");
  write(root, "README.md", "# parity\n");
  const context = contextFor(root);
  const options = {
    maxPartBytes: "120k",
    stripComments: true,
    removeEmptyLines: true,
    pack: "single",
    includeDiffs: true,
    includeLogs: 3,
    tokenTree: true,
  };
  const generated = await call("snapshot_generate", options, context);
  assert.notEqual(generated.isError, true, generated.text);
  const validated = await call("snapshot_validate", { mode: "drift", ...options }, context);
  assert.notEqual(validated.isError, true, validated.text);
  assert.equal(validated.structured.current, true, JSON.stringify(validated.structured.drift));
});

test("precise impact on a skeleton snapshot reports partial coverage", async (t) => {
  const root = makeTempDir(t, "mcp-precise-");
  write(root, "package.json", JSON.stringify({ name: "precise", version: "1.0.0" }));
  write(root, "src/app.ts", "export function app(): number {\n  return 1;\n}\n");
  write(root, "src/use.ts", 'import { app } from "./app";\nexport function use(): number {\n  return app();\n}\n');
  const context = contextFor(root);
  const generated = await call("snapshot_generate", { skeleton: true }, context);
  assert.notEqual(generated.isError, true, generated.text);
  const impact = await call(
    "snapshot_impact",
    { paths: ["src/app.ts"], live: false, precise: true },
    context
  );
  assert.notEqual(impact.isError, true, impact.text);
  assert.equal(impact.structured.precise.coverage, "partial");
  assert.equal(impact.structured.trust.coverage, "partial");
});

test("read does not offer line pagination past a clipped line", async (t) => {
  const root = makeTempDir(t, "mcp-read-clip-");
  write(root, "package.json", JSON.stringify({ name: "clip", version: "1.0.0" }));
  write(root, "bigline.txt", "y".repeat(100 * 1024) + "\n");
  const outcome = await call("snapshot_read", { path: "bigline.txt", lines: 10 }, contextFor(root));
  assert.notEqual(outcome.isError, true, outcome.text);
  assert.equal(outcome.structured.pageable, false);
  assert.equal(outcome.text.includes("Call snapshot_read with fromLine="), false, outcome.text);
});

test("a live read follows an admitted in-root file symlink", async (t) => {
  const root = makeTempDir(t, "mcp-symlink-");
  write(root, "package.json", JSON.stringify({ name: "link", version: "1.0.0" }));
  write(root, "src/real.ts", "export const real = 1;\n");
  try {
    fs.symlinkSync(path.join(root, "src/real.ts"), path.join(root, "src/alias.ts"), "file");
  } catch (error) {
    t.skip("this filesystem cannot create a file symlink: " + error.message);
    return;
  }
  const outcome = await call("snapshot_read", { path: "src/alias.ts" }, contextFor(root));
  assert.notEqual(outcome.isError, true, outcome.text);
  assert.match(outcome.text, /export const real = 1;/);
});
