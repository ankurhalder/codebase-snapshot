import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

import { checkPartBodies, generateSnapshot, resolveConfig, validateSnapshot } from "../dist/index.js";

/**
 * The deep audit's D3 and D7.
 *
 * D3: a file shorter than the preview window but larger than the part budget is byte-clipped,
 * which appends an omission notice. `includedLines` counted that notice, so a one-line file
 * could record two included lines; `generate` exited 0 and every consumer then rejected the
 * manifest. D7: a cut inside the preview's tail counted the half-cut line as kept, so
 * `omittedRanges` claimed a line was present in full when its trailing bytes were gone.
 */

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "part-lines-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(base, relativePath, content) {
  const target = path.join(base, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

test("a single-line file larger than the part budget validates", async (t) => {
  const dir = tempDir(t);
  write(dir, "data.json", '{"a":"' + "x".repeat(350000) + '"}');
  const config = resolveConfig({
    cwd: dir,
    outDir: "snapshot",
    tmpDir: "snapshot.tmp",
    maxPartBytes: "8k",
  });
  const manifest = generateSnapshot(config);
  assert.equal(manifest.validation.status, "passed");
  const record = manifest.incomplete.find((entry) => entry.relativePath === "data.json");
  assert.ok(record, "the clipped file must be recorded as incomplete");
  assert.ok(
    record.includedLines <= record.lines + 1,
    `includedLines ${record.includedLines} exceeds ${record.lines} by more than the notice`
  );
  const result = validateSnapshot(config);
  assert.equal(result.valid, true, result.errors.join("; "));
});

test("a cut inside the preview tail marks the half-cut line as omitted", async (t) => {
  const dir = tempDir(t);
  const lines = Array.from({ length: 200 }, (_, index) => `const line${index + 1} = ${index + 1};`);
  lines[174] = "const huge = \"" + "y".repeat(120000) + "\";";
  write(dir, "big.ts", lines.join("\n") + "\n");
  const config = resolveConfig({
    cwd: dir,
    outDir: "snapshot",
    tmpDir: "snapshot.tmp",
    largeFileBytes: "4k",
    previewHeadLines: 80,
    previewTailLines: 40,
    maxPartBytes: "8k",
  });
  const manifest = generateSnapshot(config);
  const record = manifest.incomplete.find((entry) => entry.relativePath === "big.ts");
  assert.ok(record, "the previewed file must be recorded as incomplete");
  assert.ok(
    record.omittedRanges.some(([from, to]) => from <= 175 && to >= 175),
    "line 175 was clipped mid-line but is missing from omittedRanges: " +
      JSON.stringify(record.omittedRanges)
  );
});

test("a part body that disagrees with the manifest accounting is reported", () => {
  const part =
    "### FILE: a.ts\n" +
    "- Meta: src/code | typescript | full | 2 lines (24 B)\n" +
    "#### Content\n" +
    "\u0060\u0060\u0060\u0060typescript\n" +
    "const a = 1;\n" +
    "const b = 2;\n" +
    "\u0060\u0060\u0060\u0060\n";
  const file = {
    relativePath: "a.ts",
    part: "part-001.md",
    includedBytes: Buffer.byteLength("const a = 1;\nconst b = 2;", "utf8"),
    includedLines: 2,
  };
  const consistent = checkPartBodies([file], [{ filename: "part-001.md", markdown: part }]);
  assert.deepEqual(consistent.problems, []);
  assert.equal(consistent.checked, 1);
  assert.equal(consistent.bodyByPath.get("a.ts"), "const a = 1;\nconst b = 2;");

  const lying = checkPartBodies(
    [{ ...file, includedLines: 3 }],
    [{ filename: "part-001.md", markdown: part }]
  );
  assert.equal(lying.problems.length, 1);
  assert.match(lying.problems[0], /manifest says 3 line\(s\), part holds 2/);
});

test("a part section with no manifest entry is reported as an orphan", () => {
  const part =
    "### FILE: a.ts\n" +
    "- Meta: src/code | typescript | full | 1 lines (14 B)\n" +
    "#### Content\n" +
    "\u0060\u0060\u0060\u0060typescript\n" +
    "const a = 1;\n" +
    "\u0060\u0060\u0060\u0060\n" +
    "### FILE: ghost.ts\n" +
    "- Meta: src/code | typescript | full | 1 lines (20 B)\n" +
    "#### Content\n" +
    "\u0060\u0060\u0060\u0060typescript\n" +
    "const ghost = 1;\n" +
    "\u0060\u0060\u0060\u0060\n";
  const file = {
    relativePath: "a.ts",
    part: "part-001.md",
    includedBytes: Buffer.byteLength("const a = 1;", "utf8"),
    includedLines: 1,
  };
  const checked = checkPartBodies([file], [{ filename: "part-001.md", markdown: part }]);
  assert.equal(checked.checked, 1);
  assert.equal(checked.problems.length, 1);
  assert.match(checked.problems[0], /ghost\.ts.*no files\[\] entry/);
});
