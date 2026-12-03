import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";

import { explainPath, generateSnapshot, resolveConfig } from "../dist/index.js";
import { makeTempDir } from "./helpers/temp.js";

function write(base, relative, content) {
  const target = path.join(base, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

test("explain reports an existing directory as existing, not missing", (t) => {
  const repo = makeTempDir(t, "explain-dir-");
  write(repo, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(repo, "src/a.ts", "export const a = 1;\n");
  const config = resolveConfig({ cwd: repo, outDir: "snapshot", tmpDir: "snapshot.tmp" });
  const directory = explainPath(config, "src");
  assert.equal(directory.exists, true);
  assert.equal(directory.included, true);
  assert.notEqual(directory.reason, "missing");
  assert.match(directory.detail ?? "", /included file/);

  const missing = explainPath(config, "does-not-exist");
  assert.equal(missing.exists, false);
  assert.equal(missing.reason, "missing");
});

test("explain applies the 2 MB summary cap like generate", (t) => {
  const repo = makeTempDir(t, "explain-oversize-");
  write(repo, "package.json", JSON.stringify({ name: "r", version: "1.0.0" }));
  write(repo, "src/big.ts", "export function big() { return 1; }\n" + "// padding\n".repeat(210000));
  const config = resolveConfig({
    cwd: repo,
    outDir: "snapshot",
    tmpDir: "snapshot.tmp",
    maxPartBytes: "4m",
    largeFileBytes: "100k",
    skeleton: true,
  });
  const explain = explainPath(config, "src/big.ts");
  const manifest = generateSnapshot(config, { dryRun: true });
  const generated = manifest.files.find((file) => file.relativePath === "src/big.ts");
  assert.ok(generated, "the file is in the dry-run manifest");
  assert.equal(explain.inclusionMode, generated.inclusionMode);
  assert.notEqual(explain.inclusionMode, "signatures");
});
