import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";

import { generateSnapshot, resolveConfig } from "../dist/index.js";
import { makeTempDir } from "./helpers/temp.js";

/**
 * D4: in walk mode a negated directory rule (`!src/`) un-ignored every file inside `src/`.
 * Git's `!src/` re-includes the directory so it can be traversed; it does not re-include a file
 * matched by an earlier `*.generated`. The walker prunes ignored directories, so a directory
 * rule never has to match a file at all.
 */

function write(base, relative, content) {
  const target = path.join(base, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

test("walk mode honours directory negation without un-ignoring its files", (t) => {
  const dir = makeTempDir(t, "walk-gitignore-");
  write(dir, ".gitignore", "*.generated\n!src/\nfixtures-out/\n!fixtures-out/\n");
  write(dir, "src/app.ts", "export const app = 1;\n");
  write(dir, "src/data.generated", "ignored\n");
  write(dir, "fixtures-out/app.js", "console.log(1);\n");

  const config = resolveConfig({
    cwd: dir,
    outDir: "snapshot",
    tmpDir: "snapshot.tmp",
    discovery: "walk",
  });
  const manifest = generateSnapshot(config);

  assert.ok(
    manifest.files.some((file) => file.relativePath === "src/app.ts"),
    "src/app.ts is not ignored"
  );
  assert.ok(
    manifest.files.some((file) => file.relativePath === "fixtures-out/app.js"),
    "fixtures-out/ was re-included by !fixtures-out/"
  );
  assert.ok(
    manifest.skipped.some(
      (record) => record.path === "src/data.generated" && record.reason === "gitignore"
    ),
    "*.generated inside src/ stays ignored: " + JSON.stringify(manifest.skipped)
  );
});
