import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";

import {
  assertServerSafeConfig,
  generateSnapshot,
  resolveConfig,
} from "../dist/index.js";
import { makeTempDir } from "./helpers/temp.js";

/**
 * D2 and F11.
 *
 * `resolveConfig(config, undefined, root)` preferred the repository's own `cwd` over `root`,
 * so a served config could point the audit at a host directory. The spread-config path also
 * skipped `1 <= largeFileBytes <= maxPartBytes`.
 */

test("a server config may not name an absolute or escaping cwd", () => {
  assert.throws(() => assertServerSafeConfig({ cwd: "/etc" }), /confine every run/);
  assert.throws(() => assertServerSafeConfig({ cwd: "..\\outside" }), /confine every run/);
  assert.throws(() => assertServerSafeConfig({ cwd: "C:..\\outside" }), /confine every run/);
  assert.throws(() => assertServerSafeConfig({ cwd: "C:/outside" }), /confine every run/);
  assert.doesNotThrow(() => assertServerSafeConfig({ cwd: "packages/app" }));
  assert.doesNotThrow(() => assertServerSafeConfig({}));
});

test("an explicit root wins over the repository config cwd", (t) => {
  const root = makeTempDir(t, "serve-root-");
  const outside = makeTempDir(t, "serve-outside-");
  const config = resolveConfig({ cwd: outside }, { cwd: root }, root);
  assert.equal(config.cwd, root);
});

test("a spread resolved config cannot exceed maxPartBytes", (t) => {
  const dir = makeTempDir(t, "config-bounds-");
  fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
  const base = resolveConfig({
    cwd: dir,
    outDir: "snapshot",
    tmpDir: "snapshot.tmp",
    maxPartBytes: "16k",
    largeFileBytes: "8k",
  });
  assert.throws(
    () => generateSnapshot({ ...base, maxPartBytes: 4096 }),
    /largeFileBytes .* is larger than maxPartBytes/
  );
  assert.throws(
    () => generateSnapshot({ ...base, largeFileBytes: 0 }),
    /largeFileBytes must be a positive integer/
  );
});
