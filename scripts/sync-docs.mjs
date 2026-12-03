/**
 * Keeps the version numbers inside the documentation in step with `package.json`.
 *
 * Docs that state a version rot the moment the version changes, and the failure is
 * silent: nothing goes red, the published README just starts lying. Hand-updating
 * them at each release is a step someone eventually skips.
 *
 * So the value lives in exactly one place and is injected into marked spans:
 *
 *     | <!--@majorMinor-->0.9<!--/@majorMinor-->.x | supported |
 *     npx codebase-snapshot@<!--@version-->0.9.0<!--/@version-->
 *
 * The markers are HTML comments, so GitHub renders the value and hides the syntax.
 * `--check` rewrites nothing and exits 1 when any span is stale, which is what CI
 * runs; without it the script fixes the files in place.
 *
 * Two shapes cannot hold a marker — a comment inside a fence renders as text — so
 * they are matched by shape instead: `Added devDependency: codebase-snapshot ^x.y.z`
 * and any `codebase-snapshot@x.y.z` install pin.
 *
 * Only the *current* version is synchronised. Changelog history stays a literal:
 * rewriting past entries would be falsifying a record, not maintaining it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const write = (...parts) => process.stdout.write(`${parts.join("")}\n`);

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const parts = pkg.version.split(".");
// The version the registry actually carries. Publication normally happens only at `x.y.0`; docs
// that pin the *current* version sent readers to `npx codebase-snapshot@0.17.36`, which does not
// exist. The two numbers are deliberately separate: `version` moves every release, `published`
// only when a release is uploaded. `PUBLISHED` is the record, and a test compares the docs with it.
//
// The 0.20 line was patched in place at the maintainer's request (0.20.1, 0.20.2, ...), and
// 0.22.1 is a one-off patch release approved by the maintainer after the audit fixes. Those two
// lines may publish a patch; every other line still publishes only at x.y.0, and a pin to a version
// that was never uploaded would still 404.
const publishedPath = path.join(ROOT, "PUBLISHED");
if (!fs.existsSync(publishedPath)) {
  throw new Error("PUBLISHED is missing: it records the last npm version the docs may pin.");
}
const published = fs.readFileSync(publishedPath, "utf8").trim();
const milestone = /^\d+\.\d+\.0$/.test(published);
const patchedLine = /^0\.(?:20|22)\.\d+$/.test(published);
if (!milestone && !patchedLine) {
  throw new Error(
    "PUBLISHED must hold an x.y.0 milestone, or a published patch in the 0.20 line (received " +
      JSON.stringify(published) + ")."
  );
}
const VALUES = {
  version: pkg.version,
  majorMinor: `${parts[0]}.${parts[1]}`,
  major: parts[0],
};

/** Every documentation file that may carry a synchronised value. */
function targets() {
  // CHANGELOG.md is deliberately absent: it records what happened at each version, and
  // rewriting a past entry would falsify that record instead of maintaining it.
  const list = ["README.md", "SECURITY.md", "AGENTS.md", "llms.txt", "CONTRIBUTING.md"];
  const docs = path.join(ROOT, "docs");
  if (fs.existsSync(docs)) {
    for (const name of fs.readdirSync(docs)) {
      if (name.endsWith(".md")) list.push(path.join("docs", name));
    }
  }
  return list.filter((relative) => fs.existsSync(path.join(ROOT, relative)));
}

const check = process.argv.includes("--check");
const stale = [];

for (const relative of targets()) {
  const absolute = path.join(ROOT, relative);
  const before = fs.readFileSync(absolute, "utf8");
  let after = before;

  for (const [key, value] of Object.entries(VALUES)) {
    const pattern = new RegExp(`(<!--@${key}-->)[\\s\\S]*?(<!--/@${key}-->)`, "g");
    after = after.replace(pattern, (_match, open, close) => `${open}${value}${close}`);
  }

  // Code-block examples cannot carry HTML-comment markers: inside a fence the
  // comment is literal text, so the syntax leaks into the rendered page. They are
  // matched by shape instead, which keeps the source readable.
  // This one stays the *current* version: it reproduces what `init` prints, and `init` writes the
  // version it was installed at, not the last milestone on the registry.
  after = after.replace(
    /(Added devDependency: codebase-snapshot \^)\d+\.\d+\.\d+/g,
    `$1${VALUES.version}`
  );
  // An install pin has the same problem in a different costume: an MCP client config is JSON
  // inside a fence, and `"args": ["-y", "codebase-snapshot@0.9.6", …]` cannot carry a marker
  // either. A pinned example naming the previous release is worse than a stale sentence —
  // copying it installs the wrong version — so it is rewritten by shape too. `@latest` does not
  // match, which is what the guides that do not want a pin use.
  after = after.replace(/(codebase-snapshot@)\d+\.\d+\.\d+/g, `$1${published}`);
  // The run banner prints the version it is running and where it came from:
  // `Generator: 1.2.3 (project dependency ^1.2.3)`. It is inside a fence too, so it is matched
  // by shape. Without this, the sample output in `docs/cli.md` silently described the previous
  // release from the day after every publish.
  after = after.replace(
    /(Generator: )\d+\.\d+\.\d+( \(project dependency \^)\d+\.\d+\.\d+/g,
    `$1${VALUES.version}$2${VALUES.version}`
  );
  if (after !== before) {
    stale.push(relative);
    if (!check) fs.writeFileSync(absolute, after, "utf8");
  }
}

/**
 * The version also lives in two manifests that no document references.
 *
 * `src/version.ts` is what the CLI reports and what every manifest records as
 * `generator.version`; `packages/create/package.json` pins the scaffolder to the release it
 * installs. Bumping `package.json` alone left both behind, and the failure is quiet: the
 * package publishes, and `create-codebase-snapshot` then installs the *previous* release
 * while the CLI reports a version it is not. Three files, one source of truth.
 *
 * `--check` covers these too, so a release cannot drift by forgetting a step.
 */
function syncManifests() {
  const version = VALUES.version;

  const versionTs = path.join(ROOT, "src", "version.ts");
  const versionTsBefore = fs.readFileSync(versionTs, "utf8");
  const versionTsAfter = versionTsBefore.replace(
    /(export const GENERATOR_VERSION = ")\d+\.\d+\.\d+(")/,
    `$1${version}$2`
  );
  if (versionTsAfter === versionTsBefore && !versionTsBefore.includes(`"${version}"`)) {
    // A silent no-op here would publish a package that reports the wrong version, which is
    // exactly the class of lie this project forbids. Fail instead.
    throw new Error(
      "sync-docs: src/version.ts no longer declares `export const GENERATOR_VERSION = \"x.y.z\"`"
    );
  }
  if (versionTsAfter !== versionTsBefore) {
    stale.push("src/version.ts");
    if (!check) fs.writeFileSync(versionTs, versionTsAfter, "utf8");
  }

  const createPath = path.join(ROOT, "packages", "create", "package.json");
  if (!fs.existsSync(createPath)) return;
  const createBefore = fs.readFileSync(createPath, "utf8");
  const createJson = JSON.parse(createBefore);
  createJson.version = version;
  createJson.dependencies = { ...(createJson.dependencies ?? {}), [pkg.name]: `^${version}` };
  const createAfter = `${JSON.stringify(createJson, null, 2)}\n`;
  if (createAfter !== createBefore) {
    stale.push("packages/create/package.json");
    if (!check) fs.writeFileSync(createPath, createAfter, "utf8");
  }

  const serverPath = path.join(ROOT, "server.json");
  if (!fs.existsSync(serverPath)) {
    throw new Error("sync-docs: server.json is missing from the registry metadata.");
  }
  const serverBefore = fs.readFileSync(serverPath, "utf8");
  const serverJson = JSON.parse(serverBefore);
  serverJson.version = version;
  if (Array.isArray(serverJson.packages) && serverJson.packages.length > 0) {
    serverJson.packages[0].version = version;
    serverJson.packages[0].identifier = pkg.name;
  }
  const serverAfter = JSON.stringify(serverJson, null, 2) + "\n";
  if (serverAfter !== serverBefore) {
    stale.push("server.json");
    if (!check) fs.writeFileSync(serverPath, serverAfter, "utf8");
  }
}

/**
 * The agent plugin carries the same version in four manifests and pins the CLI in its hooks and
 * documentation. None of those files is a documentation target, so a release that only ran the
 * docs pass left every marketplace entry pointing at the previous release. Keep the package
 * manifests on the current version and the runnable pins on the published one.
 */
function syncPluginSurfaces() {
  const version = VALUES.version;
  const manifests = [
    "agent-plugin/plugin.json",
    "agent-plugin/.claude-plugin/plugin.json",
    "agent-plugin/.codex-plugin/plugin.json",
    "agent-plugin/.qoder-plugin/plugin.json",
  ];
  for (const relative of manifests) {
    const absolute = path.join(ROOT, relative);
    if (!fs.existsSync(absolute)) continue;
    const before = fs.readFileSync(absolute, "utf8");
    const json = JSON.parse(before);
    let changed = false;
    if (json.version !== version) {
      json.version = version;
      changed = true;
    }
    if (changed) {
      stale.push(relative);
      if (!check) fs.writeFileSync(absolute, JSON.stringify(json, null, 2) + "\n", "utf8");
    }
  }

  const catalogs = [
    ".claude-plugin/marketplace.json",
    ".qoder-plugin/marketplace.json",
    ".github/plugin/marketplace.json",
    ".agents/plugins/marketplace.json",
  ];
  for (const relative of catalogs) {
    const absolute = path.join(ROOT, relative);
    if (!fs.existsSync(absolute)) continue;
    const before = fs.readFileSync(absolute, "utf8");
    const json = JSON.parse(before);
    let changed = false;
    if (json.metadata && json.metadata.version !== version) {
      json.metadata.version = version;
      changed = true;
    }
    if (Array.isArray(json.plugins)) {
      for (const plugin of json.plugins) {
        if (plugin.version !== undefined && plugin.version !== version) {
          plugin.version = version;
          changed = true;
        }
      }
    }
    if (changed) {
      stale.push(relative);
      if (!check) fs.writeFileSync(absolute, JSON.stringify(json, null, 2) + "\n", "utf8");
    }
  }

  const pinned = [
    "agent-plugin/hooks/hooks.json",
    "agent-plugin/com.github.copilot/hooks.json",
    "agent-plugin/skills/change-guard/SKILL.md",
    "agent-plugin/README.md",
  ];
  for (const relative of pinned) {
    const absolute = path.join(ROOT, relative);
    if (!fs.existsSync(absolute)) continue;
    const before = fs.readFileSync(absolute, "utf8");
    const after = before.replace(/(codebase-snapshot@)\d+\.\d+\.\d+/g, "$1" + published);
    if (after !== before) {
      stale.push(relative);
      if (!check) fs.writeFileSync(absolute, after, "utf8");
    }
  }
}

syncManifests();
syncPluginSurfaces();

if (check) {
  if (stale.length > 0) {
    write(`sync-docs: ${stale.length} file(s) out of step with package.json ${pkg.version}:`);
    for (const file of stale) write(`  - ${file}`);
    write("sync-docs: run `npm run sync-docs` and commit the result");
    process.exit(1);
  }
  write(`sync-docs: every marked version agrees with package.json ${pkg.version}`);
} else {
  write(
    stale.length === 0
      ? `sync-docs: already current with package.json ${pkg.version}`
      : `sync-docs: updated ${stale.join(", ")} to ${pkg.version}`
  );
}
