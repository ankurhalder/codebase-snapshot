import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN = path.join(ROOT, "agent-plugin");

function readJson(relative) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relative), "utf8"));
}

const MARKETPLACES = [
  ".claude-plugin/marketplace.json",
  ".qoder-plugin/marketplace.json",
  ".github/plugin/marketplace.json",
  ".agents/plugins/marketplace.json",
];

test("every marketplace points at the same complete plugin", () => {
  for (const relative of MARKETPLACES) {
    const catalog = readJson(relative);
    const entry = catalog.plugins.find((plugin) => plugin.name === "codebase-snapshot-change-guard");
    assert.ok(entry, relative + " lists the plugin");
    const source = typeof entry.source === "string" ? entry.source : entry.source.path;
    assert.equal(source, "./agent-plugin", relative + " points at agent-plugin");
  }

  for (const relative of [
    "plugin.json",
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    ".qoder-plugin/plugin.json",
    "skills/change-guard/SKILL.md",
    "hooks/hooks.json",
  ]) {
    assert.ok(fs.existsSync(path.join(PLUGIN, relative)), relative + " exists");
  }
});

test("every plugin manifest agrees on name and version", () => {
  const pkg = readJson("package.json");
  for (const relative of [
    "agent-plugin/plugin.json",
    "agent-plugin/.claude-plugin/plugin.json",
    "agent-plugin/.codex-plugin/plugin.json",
    "agent-plugin/.qoder-plugin/plugin.json",
  ]) {
    const manifest = readJson(relative);
    assert.equal(manifest.name, "codebase-snapshot-change-guard", relative);
    assert.equal(manifest.version, pkg.version, relative);
  }
});

test("declared component paths exist and stay inside the plugin", () => {
  for (const relative of [
    "agent-plugin/.codex-plugin/plugin.json",
    "agent-plugin/.qoder-plugin/plugin.json",
  ]) {
    const manifest = readJson(relative);
    for (const key of ["skills", "hooks", "mcpServers"]) {
      const value = manifest[key];
      if (typeof value !== "string" || value === "") continue;
      assert.ok(value.startsWith("./"), relative + "." + key + " is plugin-relative");
      assert.ok(fs.existsSync(path.join(PLUGIN, value)), relative + "." + key + " exists");
    }
  }
});

test("the Claude hook targets edits and pins the published CLI", () => {
  const published = fs.readFileSync(path.join(ROOT, "PUBLISHED"), "utf8").trim();
  const hooks = readJson("agent-plugin/hooks/hooks.json");
  const entry = hooks.hooks.PostToolUse[0];
  const command = entry.hooks[0].command;

  assert.equal(entry.matcher, "Edit|Write");
  assert.match(command, /^npx -y codebase-snapshot@\d+\.\d+\.\d+ guard --hook claude$/);
  assert.ok(command.includes("codebase-snapshot@" + published + " "), "hook pins " + published);
});

test("the shipped skill documents the guard report it receives", () => {
  const skill = fs.readFileSync(
    path.join(PLUGIN, "skills/change-guard/SKILL.md"),
    "utf8"
  );
  for (const field of ["gaps", "confidence", "trust.coverage", "truncated", "omitted", "changed"]) {
    assert.ok(skill.includes("`" + field + "`"), "SKILL.md documents " + field);
  }
  for (const legacy of ["untouchedConsumers", "candidateTests", "symbol-resolved"]) {
    assert.equal(skill.includes(legacy), false, "SKILL.md must not name " + legacy);
  }
});

test("the MCP registry publish waits for the npm release", () => {
  const workflow = fs.readFileSync(".github/workflows/publish-mcp.yml", "utf8");
  assert.match(workflow, /workflow_run:/);
  assert.match(workflow, /workflows: \["Publish to NPM"\]/);
  assert.doesNotMatch(workflow, /tags: \["v\*"\]/);
  assert.match(fs.readFileSync("scripts/sync-docs.mjs", "utf8"), /agent-plugin\/plugin\.json/);
});
