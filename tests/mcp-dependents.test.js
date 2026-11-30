import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { buildTools } from "../dist/mcp.js";

const tools = new Map(buildTools().map((tool) => [tool.name, tool]));
const contextFor = (root) => ({ cwd: root, roots: [root], log: () => {} });

async function call(name, args, context) {
  const tool = tools.get(name);
  assert.ok(tool, "tool " + name + " exists");
  return tool.handler(args, context);
}

function makeProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-impact-"));
  const write = (relative, content) => {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  };
  write("package.json", '{"name":"fixture","version":"1.0.0"}\n');
  write("src/b.ts", "export const b = 1;\n");
  write("src/a.ts", 'import { b } from "./b.js";\nimport fs from "node:fs";\nexport const a = b + 1;\n');
  write("src/c.ts", 'import { a } from "./a.js";\nexport const c = a + 1;\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("impact answers importers and outgoing imports", async (t) => {
  const root = makeProject(t);
  const context = contextFor(root);
  await call("snapshot_generate", {}, context);

  const middle = await call("snapshot_impact", {
    paths: ["src/a.ts"],
    includeImports: true,
    depth: 2,
  }, context);
  assert.notEqual(middle.isError, true, middle.text);
  assert.deepEqual(middle.structured.affected.map((entry) => entry.path), ["src/c.ts"]);
  assert.deepEqual(middle.structured.imports["src/a.ts"], ["src/b.ts"]);
  assert.deepEqual(middle.structured.unresolved, [], "node:fs is external, not a broken internal edge");

  const leaf = await call("snapshot_impact", { paths: ["src/b.ts"], depth: 1 }, context);
  assert.deepEqual(leaf.structured.affected.map((entry) => entry.path), ["src/a.ts"]);
});

test("depth bounds the reverse walk", async (t) => {
  const root = makeProject(t);
  const context = contextFor(root);
  await call("snapshot_generate", {}, context);

  const shallow = await call("snapshot_impact", { paths: ["src/b.ts"], depth: 1 }, context);
  assert.deepEqual(shallow.structured.affected.map((entry) => entry.path), ["src/a.ts"]);
  const deep = await call("snapshot_impact", { paths: ["src/b.ts"], depth: 2 }, context);
  assert.deepEqual(deep.structured.affected.map((entry) => entry.path), ["src/a.ts", "src/c.ts"]);
});

test("a path outside the index is reported, not treated as safe", async (t) => {
  const root = makeProject(t);
  const context = contextFor(root);
  const missing = await call("snapshot_impact", { paths: ["src/nope.ts"] }, context);
  assert.notEqual(missing.isError, true, missing.text);
  assert.equal(missing.structured.changed[0].inSnapshot, false);
  assert.match(missing.structured.changed[0].reason, /not in the snapshot/);
  assert.ok(missing.structured.warnings.some((warning) => /not in the snapshot/.test(warning)));
});

test("the tool and the manifest count the same direct importers", async (t) => {
  const root = makeProject(t);
  const context = contextFor(root);
  await call("snapshot_generate", {}, context);

  const manifest = JSON.parse(fs.readFileSync(path.join(root, "snapshot", "manifest.json"), "utf8"));
  const central = manifest.indexes.imports.centralFiles.find((entry) => entry.path === "src/b.ts");
  assert.ok(central);
  assert.equal(central.importedByCount, 1);

  const answer = await call("snapshot_impact", { paths: ["src/b.ts"], depth: 1 }, context);
  assert.equal(answer.structured.affected.length, central.importedByCount);
});

test("a previewed importer is still an importer", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-impact-preview-"));
  const write = (relative, content) => {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  };
  write("package.json", '{"name":"fixture","version":"1.0.0"}\n');
  write("snapshot.config.json", '{ "outDir": "snapshot", "largeFileBytes": 1024 }\n');
  write("src/changed.ts", "export const changed = 1;\n");
  write(
    "src/big-consumer.ts",
    'import { changed } from "./changed.js";\n' +
      Array.from({ length: 200 }, (_, index) => "export const value" + index + " = changed + " + index + ";").join("\n") +
      "\n"
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const context = contextFor(root);
  const generated = await call("snapshot_generate", {}, context);
  assert.notEqual(generated.isError, true, generated.text);

  const manifest = JSON.parse(fs.readFileSync(path.join(root, "snapshot", "manifest.json"), "utf8"));
  const consumer = manifest.files.find((file) => file.relativePath === "src/big-consumer.ts");
  assert.equal(consumer.inclusionMode, "preview");
  assert.equal(consumer.summary, undefined);
  const entry = manifest.indexes.imports.byFile.find((file) => file.path === "src/big-consumer.ts");
  assert.deepEqual(entry.imports, ["./changed.js"]);

  const answer = await call("snapshot_impact", { paths: ["src/changed.ts"], depth: 1 }, context);
  assert.notEqual(answer.isError, true, answer.text);
  assert.deepEqual(answer.structured.affected.map((item) => item.path), ["src/big-consumer.ts"]);
});
