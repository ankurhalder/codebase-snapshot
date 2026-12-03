import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { makeTempDir } from "./helpers/temp.js";

/**
 * F9: a hook fires with `cwd` as the editor's symlinked checkout and `file_path` as the
 * canonical path (macOS `/tmp` vs `/private/tmp` is the common case). `path.relative` then
 * produced `../…`, `normalizePath` returned null, and the guard wrote `{}` — silently
 * disabling itself on every edit.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "dist", "bin.js");

function write(base, relative, content) {
  const target = path.join(base, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

test("guard resolves a host path against a symlinked cwd", (t) => {
  const parent = makeTempDir(t, "guard-link-");
  const real = path.join(parent, "real");
  const link = path.join(parent, "link");
  write(real, "package.json", JSON.stringify({ name: "link-fixture", version: "1.0.0" }));
  write(real, "src/lib/a.ts", "export const a = 1;\n");
  write(real, "src/use.ts", 'import { a } from "./lib/a";\nexport const use = a;\n');
  try {
    fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    t.skip("this filesystem cannot create a directory symlink: " + error.message);
    return;
  }

  const payload = JSON.stringify({ tool_input: { file_path: path.join(real, "src/lib/a.ts") } });
  const result = spawnSync(process.execPath, [BIN, "guard", "--cwd", link, "--hook", "claude"], {
    cwd: link,
    input: payload,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  const context = parsed?.hookSpecificOutput?.additionalContext ?? "";
  assert.match(context, /src\/use\.ts/, "the consumer must be reported: " + result.stdout);
});
