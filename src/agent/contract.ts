import { ARTIFACT_NAMES, MIN_MAX_PART_BYTES } from "../config.js";
import { GENERATOR_NAME, GENERATOR_VERSION, SCHEMA_VERSION } from "../version.js";
import { buildTools } from "../mcp/tools.js";
import { buildPrompts } from "../mcp/prompts.js";
import {
  DEFAULT_LEGACY_PROTOCOL_VERSION,
  LEGACY_PROTOCOL_VERSIONS,
  MODERN_PROTOCOL_VERSIONS,
} from "../mcp/protocol.js";
import { REPORT_RESOURCE_URIS, RESOURCE_TEMPLATE_URIS, STATIC_RESOURCE_URIS } from "../mcp/uris.js";
import { PRESETS } from "../presets/registry.js";
import { optionAppliesTo } from "./option-scope.js";

/** Version of the shape of this document, independent of the package version. */
export const CONTRACT_VERSION = "1.0.0";

const PACKAGE_NAME = "codebase-snapshot";

/**
 * Major version of the build that generates this contract.
 *
 * A step that probes the floating `@latest` tag may only compare this part: the
 * tag can lag the release (npm propagation) or lead it, so an exact patch in an
 * `expect` makes the contract's own first step impossible to pass.
 */
// Before 1.0 every minor can break, so a check against the floating @latest tag must
// compare major.minor, not just the major (which is 0 for every 0.x release).
const MAJOR_MINOR = GENERATOR_VERSION.split(".").slice(0, 2).join(".");

/**
 * The machine-readable description of this tool.
 *
 * Everything an agent needs to use the tool without prior knowledge lives here:
 * the invocation that works, the ordered workflow, the full option table with
 * defaults, the exit-code contract, the presets, the artifacts, the config file
 * names and the output layout. It exists because `--help` is prose written for a
 * human, and an agent with no context cannot reliably parse prose.
 *
 * `codebase-snapshot describe --format json` prints this. Keep it in sync with the CLI — the
 * test suite asserts that the defaults here match `resolveConfig`'s defaults, so
 * drift fails the build rather than misleading an agent.
 */
export interface AgentContract {
  generator: string;
  package: string;
  version: string;
  schemaVersion: string;
  contractVersion: string;
  summary: string;
  requires: { node: string; dependencies: string[] };
  invocation: {
    oneShot: string;
    installed: string;
    bins: string[];
    notes: string[];
  };
  workflow: Array<{ step: number; id: string; run: string; expect: string; notes?: string }>;
  commands: Array<{
    name: string;
    aliases: string[];
    summary: string;
    positionals: string[];
    exits: number[];
  }>;
  exitCodes: Record<string, string>;
  options: Array<{
    flag: string;
    /**
     * `number` is a distinct type, not a string that happens to parse: `--attachment-slots 20`
     * carries a count, and a consumer that treated it as bytes would be off by three orders of
     * magnitude.
     */
    type: "string" | "boolean" | "number";
    default?: string | number | boolean | null;
    appliesTo: string;
    summary: string;
  }>;
  presets: Array<{
    name: string;
    priority: number;
    recommendedBudget: string | number;
    excludes: string[];
  }>;
  artifacts: Array<{ name: string; default: boolean; summary: string }>;
  config: {
    fileNames: string[];
    settings: Array<{
      key: string;
      type: string;
      default: string | number | boolean | null;
      summary: string;
    }>;
  };
  output: { layout: string[]; notes: string[] };
  safety: string[];
  troubleshooting: Array<{ symptom: string; cause: string; fix: string }>;
  /**
   * The MCP server, described from the same objects the server serves.
   *
   * This block exists so an agent that has only ever run `describe` learns the server exists, and
   * a test compares it against a live `tools/list` so the two cannot describe different tools.
   */
  mcp: {
    command: string;
    transport: "stdio";
    protocolVersions: { modern: string[]; legacy: string[]; default: string };
    tools: Array<{
      name: string;
      title: string;
      summary: string;
      readOnly: boolean;
      cost: "cheap" | "medium" | "expensive";
      parameters: string[];
      required: string[];
    }>;
    prompts: Array<{ name: string; summary: string; arguments: string[] }>;
    resources: string[];
    /** Report resources, served only when the run wrote the file. */
    reportResources: string[];
    resourceTemplates: string[];
    notes: string[];
  };
}

const ARTIFACT_SUMMARY: Record<string, string> = {
  readme: "README.md describing the snapshot at the output root.",
  prompt: "PROMPT.md: the instruction sheet to paste with the snapshot, rendered from its manifest.",
  manifest: "manifest.json: machine-readable index of every file, part, hash and config.",
  parts: "parts/*.md: the packed, budget-limited markdown parts that carry the code.",
  navigation: "reports/navigation.md: links between parts and layers.",
  projectTree: "reports/project-tree.md: the directory tree of included files.",
  audit: "reports/audit.md: secret findings, large files, parse diagnostics, git state.",
  diff: "reports/diff.md: the uncommitted diff, when --include-diffs is on.",
  log: "reports/log.md: the last commits, when --include-logs is on.",
  tokenTree: "reports/tokens.md: per-file token estimates, when --token-tree is on.",
  monolith:
    "full-codebase.json and full-codebase.md: the whole repository in one file (off by default).",
};

const ARTIFACT_DEFAULTS: Record<string, boolean> = {
  readme: true,
  prompt: true,
  manifest: true,
  parts: true,
  navigation: true,
  projectTree: true,
  audit: true,
  diff: false,
  log: false,
  tokenTree: false,
  monolith: false,
};

/** Renders the contract for a human. `--format json` is the machine version. */
export function renderContractText(contract: AgentContract): string {
  const lines: string[] = [];
  lines.push(`${contract.package} v${contract.version}`);
  lines.push(contract.summary);
  lines.push("");
  lines.push(`Node        : ${contract.requires.node}`);
  lines.push(`Schema      : ${contract.schemaVersion} (contract ${contract.contractVersion})`);
  lines.push(`One-shot    : ${contract.invocation.oneShot} <command>`);
  lines.push(`Installed   : ${contract.invocation.installed} <command>`);
  lines.push("");
  lines.push("Workflow:");
  for (const step of contract.workflow) {
    lines.push(`  ${step.step}. ${step.id}`);
    lines.push(`     run    : ${step.run}`);
    lines.push(`     expect : ${step.expect}`);
    if (step.notes) lines.push(`     note   : ${step.notes}`);
  }
  lines.push("");
  lines.push("Commands:");
  for (const command of contract.commands) {
    const args = command.positionals.length > 0 ? ` ${command.positionals.join(" ")}` : "";
    lines.push(`  ${(command.name + args).padEnd(26)} ${command.summary}`);
  }
  lines.push("");
  lines.push("Exit codes:");
  for (const [code, meaning] of Object.entries(contract.exitCodes)) {
    lines.push(`  ${code}  ${meaning}`);
  }
  lines.push("");
  lines.push(`Presets (${contract.presets.length}): ${contract.presets.map((p) => p.name).join(", ")}`);
  lines.push("");
  lines.push("Artifacts:");
  for (const artifact of contract.artifacts) {
    lines.push(`  ${artifact.name.padEnd(12)} ${artifact.default ? "on " : "off"}  ${artifact.summary}`);
  }
  lines.push("");
  lines.push("Options:");
  for (const option of contract.options) {
    const fallback =
      option.default === undefined ? "" : ` [${JSON.stringify(option.default)}]`;
    lines.push(`  ${option.flag.padEnd(24)} ${option.appliesTo.padEnd(32)}${fallback}`);
    lines.push(`  ${"".padEnd(24)} ${option.summary}`);
  }
  lines.push("");
  lines.push("MCP:");
  lines.push(`  command    ${contract.mcp.command}`);
  lines.push(`  transport  ${contract.mcp.transport}`);
  lines.push(
    `  versions   modern ${contract.mcp.protocolVersions.modern.join(", ")}` +
      ` / legacy ${contract.mcp.protocolVersions.legacy.join(", ")}`
  );
  lines.push(
    `  tools      ${contract.mcp.tools
      .map((tool) => (tool.readOnly ? tool.name : `${tool.name} (writes)`))
      .join(", ")}`
  );
  lines.push(`  prompts    ${contract.mcp.prompts.map((prompt) => prompt.name).join(", ")}`);
  lines.push(`  resources  ${contract.mcp.resources.join(", ")}`);
  lines.push(`  templates  ${contract.mcp.resourceTemplates.join(", ")}`);
  lines.push("");
  lines.push("Safety:");
  for (const note of contract.safety) lines.push(`  - ${note}`);
  lines.push("");
  lines.push("Troubleshooting:");
  for (const item of contract.troubleshooting) {
    lines.push(`  ${item.symptom}`);
    lines.push(`     cause: ${item.cause}`);
    lines.push(`     fix  : ${item.fix}`);
  }
  lines.push("");
  lines.push("This is the human rendering. Agents should use: describe --format json");
  return lines.join("\n");
}

/** Builds the contract document. Cheap enough to call on every `describe`. */
export function buildAgentContract(): AgentContract {
  return {
    generator: GENERATOR_NAME,
    package: PACKAGE_NAME,
    version: GENERATOR_VERSION,
    schemaVersion: SCHEMA_VERSION,
    contractVersion: CONTRACT_VERSION,
    summary:
      "Turns a repository into an LLM-ready snapshot: code packed into size-budgeted " +
      "markdown parts, plus a manifest, a project tree, navigation and a secret audit. " +
      "Auto-detects the project shape (framework, language, monorepo, docs, infra).",
    requires: { node: ">=20.0.0", dependencies: ["typescript"] },
    invocation: {
      oneShot: `npx ${PACKAGE_NAME}@latest`,
      installed: "npx codebase-snapshot",
      bins: ["codebase-snapshot", "snapshot"],
      notes: [
        `The bare package name also works: npx ${PACKAGE_NAME} <command>.`,
        "`codebase-snapshot` is the canonical name and the one to script against. `snapshot` is the short alias a global install provides; in a project that has the package installed, `npx snapshot` resolves the local bin first.",
        `Pin an exact version — for example \`npx ${PACKAGE_NAME}@${GENERATOR_VERSION} --version\` — when you need the same build on every machine. A major range is not enough before 1.0: npm's caret on a 0.x version pins the minor, and 0.x minors are breaking by convention.`,
        "Both bin names point at the same file. npm resolves a package by its bin entries, so they must stay aliases of one executable.",
        "A bare run in a project with no configuration asks once, sets the project up and generates — but only at a terminal. With no TTY it exits 2 and names the alternatives, so an unattended caller must say what it wants: `generate` after `init --yes`, or `--autopilot`.",
        "Human progress goes to stderr. With --format json the payload on stdout is pure JSON.",
        "A failing run also writes pure JSON to stdout: { error: { message, exitCode } }. The exit code and the stderr line are unchanged.",
      ],
    },
    workflow: [
      {
        step: 1,
        id: "verify",
        run: `npx ${PACKAGE_NAME}@latest --version`,
        // The requirement is the major.minor line; the exact build is context. A
        // floating tag may print a different patch today than next week, and an agent
        // must not conclude that a working tool is broken because of a patch.
        expect:
          `prints v${MAJOR_MINOR} or newer on stdout and exits 0 ` +
          `(this build is v${GENERATOR_VERSION}: compare major.minor before 1.0, not the patch)`,
        notes:
          "If it prints an older major.minor than this contract's, the @latest tag is behind the release: " +
          `pin the exact version with \`npx ${PACKAGE_NAME}@${GENERATOR_VERSION} --version\` instead of retrying @latest. ` +
          "If it prints nothing, clear the npm cache and retry, or use `npx -p <pkg> codebase-snapshot`.",
      },
      {
        step: 2,
        id: "understand",
        run: `npx ${PACKAGE_NAME}@latest describe --format json`,
        expect: "the full contract as JSON: commands, options, presets, exit codes",
        notes: "Read this before acting if you have no prior knowledge of the tool.",
      },
      {
        step: 3,
        id: "configure",
        run: `npx ${PACKAGE_NAME}@latest init --yes`,
        expect:
          "writes snapshot.config.json by default: every setting at its current value, in a " +
          "data-only form the CLI, MCP server and serve command all load without executing repository code",
        notes:
          "Non-interactive. The detected preset is chosen automatically; override with --preset <name>. " +
          "Skip this step to run on built-in defaults.",
      },
      {
        step: 4,
        id: "generate",
        run: `npx ${PACKAGE_NAME}@latest generate`,
        expect: "exit 0, and ./snapshot/ written with parts, reports and manifest.json",
      },
      {
        step: 5,
        id: "verify-output",
        run: `npx ${PACKAGE_NAME}@latest validate`,
        expect: "exit 0 means the snapshot matches the files on disk",
        notes: "Exit 1 means drift or a damaged snapshot; re-run generate.",
      },
      {
        step: 6,
        id: "consume",
        run: "read ./snapshot/PROMPT.md first, then ./snapshot/parts/*.md, ./snapshot/manifest.json and ./snapshot/reports/audit.md",
        expect: "the code, the index of what was included, and the risk findings",
        notes:
          "manifest.json.files[] lists every included file with layer, kind, language, part and summary. " +
          "manifest.skipped[] explains every file that was left out and why; " +
          "manifest.incomplete[] lists every included file that is not present in full, with its " +
          "missing line ranges. " +
          "PROMPT.md is the instruction sheet for whoever reads the snapshot; it is rendered from " +
          "the manifest, so it names this run's omissions rather than describing snapshots in general.",
      },
    ],
    commands: [
      {
        name: "generate",
        aliases: ["default"],
        summary:
          "Write the snapshot. This is the command you normally want. In a project with no " +
          "configuration, the bare command asks once at a terminal and sets the project up first; " +
          "without a terminal it exits 2 and names `--autopilot` and `init --yes`. Naming the " +
          "command (`generate`) is an instruction to run on the built-in defaults, so it continues " +
          "without a config unless `--autopilot` asks for setup.",
        positionals: [],
        exits: [0, 1, 2],
      },
      {
        name: "validate",
        aliases: ["check"],
        summary:
          "Compare the snapshot on disk with the repository; exit 1 on drift. " +
          "`check` is an alias of `validate`.",
        positionals: [],
        exits: [0, 1],
      },
      {
        name: "health",
        aliases: [],
        summary:
          "Audit a generated snapshot against the repository it describes: manifest shape, part " +
          "hashes, artifact claims, summary and report truthfulness, pack bodies, unmasked secrets in " +
          "any artifact, values from excluded sensitive files, host paths, the recorded token count and " +
          "freshness; --deep also replays every full body from the source. Exits 0 clean, 1 when a " +
          "check fails, 2 with --strict when a critical check fails.",
        positionals: [],
        exits: [0, 1, 2],
      },
      {
        name: "report",
        aliases: [],
        summary: "Print snapshot health, layer metrics and the secret audit.",
        positionals: [],
        exits: [0, 1],
      },
      {
        name: "impact",
        aliases: [],
        summary:
          "Report the changed files, their symbol-pruned transitive importers, and candidate tests " +
          "from the live index (no generated snapshot required) or a persisted snapshot with " +
          "--no-live. Defaults to --diff HEAD when neither --diff nor --paths is given.",
        positionals: [],
        exits: [0, 1, 2],
      },
      {
        name: "guard",
        aliases: [],
        summary:
          "Check whether a change is complete: untouched consumers, candidate tests, affected " +
          "routes, and a trust stamp, in one small report. With --hook <claude|copilot|codex|raw>, " +
          "read one hook payload from stdin and emit the host-shaped additionalContext, or an empty " +
          "object when there is nothing to say. Defaults to the working tree against HEAD.",
        positionals: [],
        exits: [0, 1, 2],
      },
      {
        name: "brief",
        aliases: [],
        summary:
          "Pack one redacted, bounded Markdown review or question brief. Use a question, --diff <ref> " +
          "or --paths <a,b>; --copy copies it, --out writes it, --format json returns the same brief " +
          "as a structured document.",
        positionals: ["[question]"],
        exits: [0, 1, 2],
      },
      {
        name: "setup",
        aliases: [],
        summary:
          "Everything a repository needs in one command, with defaults: write the config when there " +
          "is none (an existing one is kept), add the npm scripts, devDependency and .gitignore " +
          "entries, install dependencies with the project's package manager, then generate the " +
          "snapshot. --no-install skips the install; --dry-run writes nothing.",
        positionals: [],
        exits: [0, 1, 2],
      },
      {
        name: "init",
        aliases: [],
        summary:
          "Write a data-only snapshot.config.json (an existing executable config is preserved by " +
          "--force), add the snapshot scripts and the devDependency, ignore the snapshot directories, " +
          "and write a BRIEF.md scaffold for the owner half of PROMPT.md. No agent file is written. " +
          "Interactive, or --yes for CI.",
        positionals: [],
        exits: [0, 1, 2],
      },
      {
        name: "explain",
        aliases: [],
        summary:
          "Explain how one path would be treated: layer, kind, part, skip reason. " +
          "Always exits 0 when it can report; read `included` and `reason` instead of the exit code.",
        positionals: ["<path>"],
        exits: [0],
      },
      {
        name: "diff",
        aliases: [],
        summary: "Compare two snapshots (directories or manifest.json files).",
        positionals: ["<before>", "<after>"],
        exits: [0, 1],
      },
      {
        name: "describe",
        aliases: [],
        summary: "Print this contract. --format json for machines, text for humans.",
        positionals: [],
        exits: [0],
      },
      {
        name: "update",
        aliases: [],
        summary:
          "Ask the npm registry whether a newer release exists and print the version it compared " +
          "against. Exit 0 when current, 1 when an update is available, 2 when the registry could " +
          "not be reached. The passive notice is suppressed in CI and JSON output; this command " +
          "always asks and bypasses the cache.",
        positionals: [],
        exits: [0, 1, 2],
      },
      {
        name: "skill",
        aliases: [],
        summary:
          "Print the agent skill, or --install it into the tool registries this repository's " +
          "agent reads (.agents/skills, .claude/skills, .cursor/rules). Files it creates are added to " +
          ".gitignore. It never writes AGENTS.md: that file belongs to the repository.",
        positionals: [],
        exits: [0, 1, 2],
      },
      {
        name: "mcp",
        aliases: [],
        summary:
          "Serve this repository to an MCP client. stdio by default; --http serves Streamable " +
          "HTTP at /mcp with a bearer token and a loopback bind by default. The tools, resources " +
          "and protocol versions are listed in this contract's `mcp` block.",
        positionals: [],
        exits: [0, 2],
      },
      {
        name: "serve",
        aliases: [],
        summary:
          "A browser UI on loopback: paste a path, generate, read the brief, download the " +
          "snapshot as a zip. The same process serves MCP at POST /mcp with the same bearer " +
          "token, which is generated on first run and printed.",
        positionals: [],
        exits: [0, 1, 2],
      },
    ],
    exitCodes: {
      "0": "success (and validate: no drift)",
      "1": "drift detected, or generation refused/failed (nothing was written)",
      "2": "usage error (unknown flag/command, bad value, wrong argument count), an unconfigured bare first run with no terminal, update when the registry is unreachable, and health --strict when a critical check fails",
    },
    options: [
      {
        flag: "--out-dir",
        type: "string",
        default: "snapshot",
        appliesTo: optionAppliesTo("out-dir"),
        summary: "Where the snapshot is written. Must not be the repo root or a directory the tool did not create.",
      },
      {
        flag: "--diff",
        type: "string",
        default: null,
        appliesTo: optionAppliesTo("diff"),
        summary:
          "impact, guard and brief: compare the working tree against this git ref. The set includes committed, " +
          "staged, unstaged and untracked changes relative to the ref.",
      },
      {
        flag: "--paths",
        type: "string",
        default: null,
        appliesTo: optionAppliesTo("paths"),
        summary:
          "impact, guard and brief: comma-separated repository-relative paths to treat as the change. Mutually " +
          "exclusive with --diff.",
      },
      {
        flag: "--depth",
        type: "number",
        default: 3,
        appliesTo: optionAppliesTo("depth"),
        summary: "impact, guard and brief: reverse-import hops to follow, 1-8 (default 3).",
      },
      {
        flag: "--max-results",
        type: "number",
        default: 200,
        appliesTo: optionAppliesTo("max-results"),
        summary: "impact, guard and brief: maximum affected files, 1-1000 (default 200).",
      },
      {
        flag: "--no-cache",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("no-cache"),
        summary: "impact, guard and brief: bypass the OS live-index summary cache.",
      },
      {
        flag: "--no-live",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("no-live"),
        summary: "impact, guard and brief: require the generated snapshot instead of using the live index.",
      },
      {
        flag: "--tests-paths",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("tests-paths"),
        summary: "impact only: print candidate test paths, one per line.",
      },
      {
        flag: "--run",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("run"),
        summary:
          "impact only: run the repository's own Vitest, Jest or node --test entry against the " +
          "candidate tests. shell:false; build/config changes add a full-suite warning.",
      },
      {
        flag: "--precise",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("precise"),
        summary: "impact only: add compiler-resolved symbol references to the report.",
      },
      {
        flag: "--include-imports",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("include-imports"),
        summary: "impact only: include outgoing dependencies of changed files.",
      },
      {
        flag: "--include-cycles",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("include-cycles"),
        summary: "impact only: include import cycles in the impacted subgraph.",
      },
      {
        flag: "--hook",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("hook"),
        summary:
          "guard only: read one hook payload from stdin and shape the response for claude, " +
          "copilot, codex, or raw. Fail-open: an error returns an empty object and a stderr note.",
      },
      {
        flag: "--changed",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("changed"),
        summary:
          "guard only: check the working tree against HEAD. This is the default when --hook is not given.",
      },
      {
        flag: "--max-chars",
        type: "number",
        default: 1200,
        appliesTo: optionAppliesTo("max-chars"),
        summary:
          "guard only: cap on the model-facing hook text (minimum 200, maximum 10000).",
      },
      {
        flag: "--copy",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("copy"),
        summary: "brief only: copy the brief to the platform clipboard.",
      },
      {
        flag: "--out",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("out"),
        summary: "brief only: write the brief to this repository-relative path.",
      },
      {
        flag: "--max-tokens",
        type: "number",
        default: 12000,
        appliesTo: optionAppliesTo("max-tokens"),
        summary:
          "brief only: budget for the selected source windows. The trust/impact/diff preamble and " +
          "the omission list are not counted; usedTokens reports the whole document and overBudget " +
          "is true when it exceeds this number.",
      },
      {
        flag: "--lines-per-file",
        type: "number",
        default: 80,
        appliesTo: optionAppliesTo("lines-per-file"),
        summary: "brief only: line window per included file (minimum 10).",
      },
      {
        flag: "--include-tests",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("include-tests"),
        summary: "brief only: include candidate test files.",
      },
      {
        flag: "--with-mcp",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("with-mcp"),
        summary: "skill --install only: merge a codebase-snapshot server entry into .mcp.json.",
      },
      {
        flag: "--max-part-bytes",
        type: "string",
        default: 307200,
        appliesTo: optionAppliesTo("max-part-bytes"),
        summary: 'Byte budget per markdown part. Accepts "120k" / "1.5mb". Minimum 4096.',
      },
      {
        flag: "--max-part-tokens",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("max-part-tokens"),
        summary:
          "Ceiling on a part expressed in tokens. Converted to bytes at 4 bytes/token and enforced " +
          "as that byte ceiling — the estimate in manifest.parts[].estimatedTokens is not a hard " +
          "bound, and a warning names any part whose estimate exceeds it. Minimum 1024.",
      },
      {
        flag: "--large-file-bytes",
        type: "string",
        default: 307200,
        appliesTo: optionAppliesTo("large-file-bytes"),
        summary: "Above this size a file gets a head/tail preview instead of the full body. It defaults to maxPartBytes and may not exceed it: a file between the two could not fit a part.",
      },
      {
        flag: "--max-monolith-bytes",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("max-monolith-bytes"),
        summary: "Skip the monolith artifacts when they would exceed this size.",
      },
      {
        flag: "--include-monolith",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("include-monolith"),
        summary:
          "Also write full-codebase.json and full-codebase.md. validate accepts the flag for config-digest " +
          "parity only and writes no file.",
      },
      {
        flag: "--include-sensitive-files",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("include-sensitive-files"),
        summary: "Also emit .env / *.pem / .npmrc style files. Off by default; they are recorded as skipped.",
      },
      {
        flag: "--discovery",
        type: "string",
        default: "auto",
        appliesTo: optionAppliesTo("discovery"),
        summary:
          "How files are discovered: auto (git when usable), git (require git), walk (read .gitignore " +
          "files directly, including nested ones; the escape hatch for a .git that cannot be listed).",
      },
      {
        flag: "--attachment-slots",
        type: "number",
        default: 10,
        appliesTo: optionAppliesTo("attachment-slots"),
        summary:
          "Files the destination accepts in one message (0 = no limit). PROMPT.md plans the " +
          "delivery against it: which parts to attach, what to leave behind, and the part budget " +
          "that would merge them. It does not change the payload.",
      },
      {
        flag: "--brief",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("brief"),
        summary:
          "Path to the owner-written half of PROMPT.md: Stakes, The system, What came before, The " +
          "bar and Calibration replace or extend the generated prose; any other heading is kept as " +
          "Owner notes. The measured headings cannot be redefined; fenced code is content, not " +
          "headings. The file is capped at 64 KiB. A missing file is an error and an edited file is " +
          "config drift.",
      },
      {
        flag: "--prompt-task",
        type: "string",
        default: "audit",
        appliesTo: optionAppliesTo("prompt-task"),
        summary:
          "Which job the brief is written for: audit (default), review or explain. It changes the " +
          "opening section, not the standard.",
      },
      {
        flag: "--max-parts",
        type: "number",
        default: null,
        appliesTo: optionAppliesTo("max-parts"),
        summary:
          "Experimental: grow the per-part budget until the snapshot has at most this many parts. " +
          "The budget it settles on is recorded in manifest.budgets.maxPartBytes and may exceed " +
          "maxPartBytes; a warning says so.",
      },
      {
        flag: "--skip-artifacts",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("skip-artifacts"),
        summary: "Comma-separated artifacts to omit (readme, prompt, manifest, parts, navigation, projectTree, audit, diff, log, tokenTree, monolith).",
      },
      {
        flag: "--only-artifacts",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("only-artifacts"),
        summary: "Write only these artifacts. Cannot be combined with --skip-artifacts.",
      },
      {
        flag: "--skeleton",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("skeleton"),
        summary:
          "Replace function and method bodies with `{ /* ... */ }` in JS, JSX, TS and TSX files " +
          "(including .mjs/.cjs; .d.ts files have nothing to collapse), keeping signatures and " +
          "comments. The part records inclusionMode \"signatures\" for each file it touched.",
      },
      {
        flag: "--sarif",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("sarif"),
        summary:
          "Also write reports/audit.sarif (SARIF 2.1.0) so a CI security gate can read the redaction " +
          "findings. The matched value is never included. validate accepts the flag only for " +
          "config-digest parity and writes no file.",
      },
      {
        flag: "--remote",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("remote"),
        summary:
          "generate: fetch a repository instead of scanning the current directory. https only, " +
          "shallow clone (depth 1, no tags, no submodules), public addresses only unless " +
          "--allow-private, and the manifest records the URL, host, owner, repo, ref, commit and " +
          "fetch time. GITHUB_TOKEN is used when set, through the environment.",
      },
      {
        flag: "--ref",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("ref"),
        summary: "generate --remote: branch or tag to clone (a #ref in the URL also works).",
      },
      {
        flag: "--allow-private",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("allow-private"),
        summary:
          "generate --remote: allow private addresses and file: URLs. Off by default because a " +
          "repository URL decides which machine this process reaches.",
      },
      {
        flag: "--keep-clone",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("keep-clone"),
        summary: "generate --remote: keep the temporary clone and print where it is.",
      },
      {
        flag: "--http",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("http"),
        summary:
          "mcp: serve MCP over HTTP (Streamable HTTP: POST a JSON-RPC message to /mcp) instead of " +
          "stdio. Loopback by default; a bearer token is generated and printed unless --token or " +
          "--no-auth is given. Health endpoint: GET /healthz.",
      },
      {
        flag: "--port",
        type: "string",
        default: "4789 (mcp) / 4788 (serve)",
        appliesTo: optionAppliesTo("port"),
        summary: "mcp --http: port to bind. 0 picks an ephemeral port and prints it.",
      },
      {
        flag: "--host",
        type: "string",
        default: "127.0.0.1",
        appliesTo: optionAppliesTo("host"),
        summary:
          "mcp --http: address to bind. Anything other than loopback requires a token; --no-auth " +
          "is refused there.",
      },
      {
        flag: "--token",
        type: "string",
        default: "generated",
        appliesTo: optionAppliesTo("token"),
        summary: "mcp --http: bearer token clients must send. Generated per run when omitted.",
      },
      {
        flag: "--no-auth",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("no-auth"),
        summary: "mcp --http: accept requests without Authorization. Refused on a non-loopback bind.",
      },
      {
        flag: "--allow-origin",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("allow-origin"),
        summary:
          "mcp --http: comma-separated extra CORS origins. Loopback origins are always allowed.",
      },
      {
        flag: "--only",
        type: "string",
        default: "unset",
        summary: "Comma-separated globs to include: overrides the config include list for this run.",
        appliesTo: optionAppliesTo("only"),
      },
{
        flag: "--ignore",
        type: "string",
        default: "unset",
        summary: "Comma-separated globs to exclude, added to the config exclude list for this run.",
        appliesTo: optionAppliesTo("ignore"),
      },
{
        flag: "--remove-empty-lines",
        type: "boolean",
        default: false,
        summary: "Drop blank and whitespace-only lines from emitted bodies; line numbers no longer match the source.",
        appliesTo: optionAppliesTo("remove-empty-lines"),
      },
{
        flag: "--all-members",
        type: "boolean",
        default: false,
        summary: "Audit every snapshot a --workspace run wrote, not only the one at outDir.",
        appliesTo: optionAppliesTo("all-members"),
      },
{
  flag: "--strip-comments",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("strip-comments"),
        summary:
          "Remove comment text from JavaScript and TypeScript bodies before emission. Newlines are " +
          "kept, so every line number in the manifest still points at the same source line, and " +
          "the file records inclusionMode \"comments-stripped\". The scanner decides what is a " +
          "comment, so `//` inside a string or template is left alone.",
      },
      {
        flag: "--workspace",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("workspace"),
        summary:
          "generate: write one snapshot per comma-separated member directory under <outDir>/<name>, " +
          "on the defaults (a member config is not loaded), plus WORKSPACE.json listing each " +
          "member fingerprint, file count, part count and token estimate. Exits 1 if any member " +
          "failed, after writing the ones that succeeded.",
      },
      {
        flag: "--budget-tokens",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("budget-tokens"),
        summary:
          "generate: fit the snapshot into this token budget by selecting whole files (entry " +
          "points, then the most-imported, configuration before source) instead of truncating " +
          "them. Records a `budget` block; the rest are in skipped[] with reason \"not-selected\".",
      },
      {
        flag: "--sign",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("sign"),
        summary:
          "Sign manifest.json with Ed25519 and write signature.json beside it. The key comes from " +
          "SNAPSHOT_SIGNING_KEY (PEM); with none set, a fresh key is generated and its public half " +
          "is written in the record, which the file states as trust on first use. health verifies " +
          "a signature when one is present.",
      },
      {
        flag: "--pack",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("pack"),
        summary:
          "generate: write one full-repository file: `single` = full-codebase.md, `json` = " +
          "full-codebase.json, `xml` = full-codebase.xml. Unset keeps the historical " +
          "--include-monolith pair; a named pack is gated by --max-monolith-bytes like the pair. " +
          "validate accepts the flag only for config-digest parity and writes no file.",
      },
      {
        flag: "--slice",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("slice"),
        summary:
          "generate: narrow the snapshot to what the retrieval planner would choose for this " +
          "question at the given budget. Records a `slice` block with the question, the budget, " +
          "the chosen paths and the count dropped; the rest are in skipped[] with reason " +
          "\"not-selected\". Mutually exclusive with --delta.",
      },
      {
        flag: "--slice-tokens",
        type: "string",
        default: "30000",
        appliesTo: optionAppliesTo("slice-tokens"),
        summary: "generate --slice: the token budget the selection is planned within.",
      },
      {
        flag: "--delta",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("delta"),
        summary:
          "generate: narrow the snapshot to the files that changed since a base snapshot, plus " +
          "the one-hop dependents of the changed files. Compares content hashes, records a `delta` " +
          "block with added/changed/removed/unchanged, and lists every unchanged file in skipped[] " +
          "with reason \"unchanged\".",
      },
      {
        flag: "--include-diffs",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("include-diffs"),
        summary:
          "Also write reports/diff.md: the unstaged and staged diff, with the command that produced " +
          "each, bounded to 200 KiB and truncated with a note. Absent when there is no change; " +
          "outside a git repository the run warns and writes nothing. validate accepts the flag only " +
          "for config-digest parity and writes no file.",
      },
      {
        flag: "--include-logs",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("include-logs"),
        summary:
          "Also write reports/log.md: the last n commits (1-500), one line each, newest first. " +
          "Outside a git repository the run warns and writes nothing. validate accepts the flag only " +
          "for config-digest parity and writes no file.",
      },
      {
        flag: "--token-tree",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("token-tree"),
        summary:
          "Also write reports/tokens.md: per-file token estimates sorted by cost, with directory " +
          "rollups. The same estimate the manifest carries, broken down. validate accepts the flag only " +
          "for config-digest parity and writes no file.",
      },
      {
        flag: "--strict",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("strict"),
        summary:
          "health only: exit 2 when a critical check fails, and 1 when a warning is the only thing " +
          "left. Without it a critical check exits 1 and warnings exit 0.",
      },
      {
        flag: "--deep",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("deep"),
        summary:
          "health only: replay every full body from the source bytes on disk and compare it with the " +
          "part. The only allowed difference is a redaction marker. Costs one full read of the tree.",
      },
      {
        flag: "--changed-since",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("changed-since"),
        summary:
          "Snapshot only the files that differ from this git ref, plus untracked ones. Everything else " +
          "is recorded in skipped[] with reason \"unchanged\". Requires a git checkout.",
      },
      {
        flag: "--staged",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("staged"),
        summary: "Snapshot only the files staged in the index. The pre-commit counterpart of --changed-since.",
      },
      {
        flag: "--with-dependents",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("with-dependents"),
        summary:
          "Widen a changed-files scope by one hop: files that import a changed file are included too. " +
          "Only meaningful with --changed-since or --staged.",
      },
      {
        flag: "--format",
        type: "string",
        default: "text",
        // `optionAppliesTo` always returns the explicit slash list, so this is the same scoped form
        // as every other option — no prose sentinel a machine consumer could misread.
        appliesTo: optionAppliesTo("format"),
        summary:
          'Output format: "text" or "json"; impact and brief also accept "markdown" and "pr-comment". ' +
          "JSON goes to stdout, progress to stderr.",
      },
      {
        flag: "--mode",
        type: "string",
        default: "generate",
        appliesTo: optionAppliesTo("mode"),
        summary:
          "Select the command when no command word is given. Values: generate, validate, check, " +
          "report, impact, guard, brief, init, setup, explain, diff, describe, skill, mcp, health, update, serve. " +
          "A command word and --mode must name the same command; a contradiction is a usage error (exit 2).",
      },
      {
        flag: "--cwd",
        type: "string",
        default: "process.cwd()",
        appliesTo: optionAppliesTo("cwd"),
        summary: "Repository to operate on. Must be an existing directory.",
      },
      {
        flag: "--dry-run",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("dry-run"),
        summary: "Compute everything and print the result without writing.",
      },
      {
        flag: "--watch",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("watch"),
        summary: "Regenerate on every change until interrupted.",
      },
      {
        flag: "--no-config",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("no-config"),
        summary: "Ignore the config file and run on the built-in defaults.",
      },
      {
        flag: "--preset",
        type: "string",
        default: "detected",
        appliesTo: optionAppliesTo("preset"),
        summary: "Force a project preset instead of detecting one. Unknown names are a usage error.",
      },
      {
        flag: "--include",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("include"),
        summary: "Comma-separated allow-list of globs to record in the generated config.",
      },
      {
        flag: "--exclude",
        type: "string",
        default: "unset",
        appliesTo: optionAppliesTo("exclude"),
        summary: "Comma-separated globs to record in the generated config.",
      },
      {
        flag: "--yes",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("yes"),
        summary: "Accept every default without prompting. Required in a non-TTY.",
      },
      {
        flag: "--force",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("force"),
        summary: "Overwrite an existing config file.",
      },
      {
        flag: "--autopilot",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("autopilot"),
        summary:
          "Set the project up without asking, then generate: detect the preset, write the config " +
          "and .gitignore, add the npm scripts and devDependency, install with the project's own " +
          "package manager, generate. Autopilot chooses the preset and takes no --preset/--include/" +
          "--exclude/--install-hook: those belong to `setup` or `init`. Never overwrites an " +
          "existing config, and never prompts. Refuses an empty directory (exit 1); contradicts " +
          "--no-config (exit 2).",
      },
      {
        flag: "--install",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("install"),
        summary: "Write the skill into the repository instead of printing it.",
      },
      {
        flag: "--target",
        type: "string",
        default: "all",
        appliesTo: optionAppliesTo("target"),
        summary: 'Where to install: "agents", "claude", "cursor" or "all".',
      },
      {
        flag: "--no-install",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("no-install"),
        summary:
          "Skip installing the dependency before generating: `setup`, or `generate --autopilot` " +
          "(CI, offline, or a lockfile you do not want a package manager to touch).",
      },
      {
        flag: "--install-hook",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("install-hook"),
        summary:
          "After writing the config, install a pre-commit hook that runs `validate`. An existing hook " +
          "this tool did not write is left alone.",
      },
      {
        flag: "--no-update-check",
        type: "boolean",
        default: false,
        appliesTo: optionAppliesTo("no-update-check"),
        summary:
          "Skip the check for a newer published version. The check is already skipped " +
          "when stdout is not a terminal, in CI, in a JSON invocation, and in `mcp`, which makes " +
          "no network requests.",
      },
    ],
    presets: PRESETS.map((preset) => ({
      name: preset.name,
      priority: preset.priority,
      recommendedBudget: preset.recommendedBudget ?? "300k",
      excludes: preset.exclude ? [...preset.exclude] : [],
    })),
    artifacts: ARTIFACT_NAMES.map((name) => ({
      name,
      default: ARTIFACT_DEFAULTS[name] ?? true,
      summary: ARTIFACT_SUMMARY[name] ?? name,
    })),
    config: {
      fileNames: [
        "snapshot.config.ts",
        "snapshot.config.js",
        "snapshot.config.mjs",
        "snapshot.config.cjs",
        "snapshot.config.json",
        ".snapshotrc.json",
        ".snapshotrc",
        'package.json → "snapshot" key',
      ],
      settings: [
        { key: "outDir", type: "string", default: "snapshot", summary: "Snapshot output directory." },
        { key: "tmpDir", type: "string", default: "snapshot.tmp", summary: "Scratch directory used for the atomic swap." },
        { key: "branch", type: "string", default: "main", summary: "Branch recorded when git cannot report one." },
        { key: "preset", type: "string", default: "detected", summary: "Force a preset. Unknown names are an error." },
        { key: "maxPartBytes", type: "number | string", default: 307200, summary: "Per-part byte budget." },
        { key: "maxPartTokens", type: "number | string | null", default: null, summary: "Per-part token ceiling; narrows maxPartBytes. Minimum 1024." },
        { key: "skeleton", type: "boolean", default: false, summary: "Collapse function bodies to `{ /* ... */ }` in TS, JS, TSX and JSX files." },
        { key: "stripComments", type: "boolean", default: false, summary: "Remove comment text from JS/TS bodies." },
        { key: "removeEmptyLines", type: "boolean", default: false, summary: "Drop blank lines from emitted bodies; the part's line numbers move, and files[] records emptyLinesRemoved." },
        { key: "pack", type: '"single" | "xml" | "json" | null', default: null, summary: "Write one single-file pack in this format." },
        { key: "logCount", type: "number", default: 20, summary: "Commit lines in reports/log.md (also set by --include-logs <n>)." },
        { key: "sarif", type: "boolean", default: false, summary: "Also write reports/audit.sarif." },
        { key: "changedSince", type: "string | null", default: null, summary: "Snapshot only files that differ from this git ref." },
        { key: "staged", type: "boolean", default: false, summary: "Snapshot only files staged in the index." },
        { key: "withDependents", type: "boolean", default: false, summary: "With a changed-files scope, also include one hop of importers." },
        { key: "largeFileBytes", type: "number | string", default: 307200, summary: "Preview threshold for large files; defaults to maxPartBytes and may not exceed it." },
        { key: "previewHeadLines", type: "number", default: 80, summary: "Lines kept from the head of a large file." },
        { key: "previewTailLines", type: "number", default: 40, summary: "Lines kept from the tail of a large file." },
        { key: "includeMonolith", type: "boolean", default: false, summary: "Also write the single-file monolith." },
        { key: "maxMonolithBytes", type: "number | string | null", default: null, summary: "Skip the monolith above this size." },
        { key: "includeSensitiveFiles", type: "boolean", default: false, summary: "Emit .env / *.pem / credential files." },
        { key: "include", type: "string[]", default: "[]", summary: "Allow-list of globs; empty means everything." },
        { key: "excludePatterns", type: "string[]", default: "[]", summary: "Extra exclude globs." },
        { key: "brief", type: "string", default: "unset", summary: "Path to the owner-written half of PROMPT.md. Recognised headings: Stakes, The system, What came before, The bar, Calibration; unknown headings are kept as Owner notes; measured headings are refused. The file is digested, so editing it is drift." },
        { key: "promptTask", type: "string", default: "audit", summary: "Which job the brief is written for: audit, review or explain. The standard and the coverage duty are the same in all three." },
        { key: "maxParts", type: "number | null", default: null, summary: "Experimental: the most parts a snapshot may have. The per-part budget grows to fit, up to the run's own needs; the effective ceiling is recorded in manifest.budgets.maxPartBytes and may exceed maxPartBytes." },
        { key: "attachmentSlots", type: "number", default: 10, summary: "Files the destination accepts in one message (0 = no limit); PROMPT.md plans the delivery to fit. It does not change the payload, and it is not part of the config digest." },
        { key: "discovery", type: '"auto" | "git" | "walk"', default: "auto", summary: "How files are discovered; `walk` scans the tree and reads .gitignore directly when a .git directory cannot be listed." },
        { key: "artifacts", type: "object", default: "all on except monolith, diff, log and tokenTree", summary: "Per-artifact opt-out." },
        { key: "budgets", type: "object", default: "{ default, byLayer }", summary: "Per-layer byte budgets." },
        { key: "layersMode", type: '"merge" | "replace"', default: "merge", summary: "Whether custom layers extend or replace the preset's." },
        { key: "layers", type: "array", default: "preset layers", summary: "Custom layer rules (glob or RegExp)." },
        { key: "kinds", type: "array", default: "preset kinds", summary: "Custom kind rules." },
        { key: "secrets", type: "object", default: "{}", summary: "Custom secret patterns, or disable the defaults." },
        { key: "secretRules", type: "array", default: "[]", summary: "Full secret-rule list: the library spelling of secrets.customPatterns. The built-ins are prepended unless secrets.disableDefaultPatterns is set." },
        { key: "hooks", type: "object", default: "{}", summary: "afterGenerate(manifest) runs after a successful generate." },
      ],
    },
    output: {
      layout: [
        "<outDir>/README.md",
        "<outDir>/PROMPT.md",
        "<outDir>/manifest.json",
        "<outDir>/parts/part-NNN.md",
        "<outDir>/reports/project-tree.md",
        "<outDir>/reports/navigation.md",
        "<outDir>/reports/audit.md",
        "<outDir>/.codebase-snapshot  (ownership marker, always written)",
      ],
      notes: [
        "Parts are ordered and budget-limited; a file that cannot fit one part is emitted as a head/tail preview, and every file not present in full is listed in manifest.json incomplete[] with the missing line ranges.",
        "manifest.json.files[] carries relativePath, layer, kind, language, part, inclusionMode, truncationReason, omittedRanges and hash; manifest.json.incomplete[] lists every file not present in full; `summary` is conditional — it is absent for languages with no structural summary, and `summaryOmitted: true` marks a summary dropped to fit the part budget; encoding appears when the file was not plain UTF-8.",
        "indexes.imports.byFile includes previewed files (their import specifiers are still extracted); such an entry carries `exportsOmitted: true` instead of pretending it exports nothing.",
        "validate re-checks manifest.incomplete[] against files[] and refuses a manifest whose two statements of what is missing disagree.",
        "manifest.skipped[] carries the path and the exact reason it was excluded.",
        "PROMPT.md is rendered from the manifest of the run that wrote it — its parts, partial files, skip tallies and fingerprint are that run's — and manifest.artifacts.prompt records its digest, so an edited prompt fails validate.",
        `The output directory is replaced atomically; ${MIN_MAX_PART_BYTES} bytes is the smallest legal budget.`,
      ],
    },
    safety: [
      "Sensitive files (.env, *.pem, .npmrc, .ssh/, .tfstate) are excluded by default and listed in manifest.skipped[].",
      "Secret-shaped strings in ordinary source files are redacted in the emitted parts.",
      "The tool refuses to replace an outDir that it did not create, so a mistyped outDir cannot delete source code.",
      "Nothing is ever written above the repository root; --out-dir may not be the root or an ancestor.",
    ],
    mcp: {
      command: `npx ${PACKAGE_NAME} mcp`,
      transport: "stdio",
      protocolVersions: {
        modern: [...MODERN_PROTOCOL_VERSIONS],
        legacy: [...LEGACY_PROTOCOL_VERSIONS],
        default: DEFAULT_LEGACY_PROTOCOL_VERSION,
      },
      tools: buildTools().map((tool) => ({
        name: tool.name,
        title: tool.title,
        summary: tool.description,
        readOnly: tool.annotations.readOnlyHint,
        cost: tool.cost,
        parameters: Object.keys(tool.inputSchema.properties),
        required: tool.inputSchema.required ?? [],
      })),
      prompts: buildPrompts().map((prompt) => ({
        name: prompt.name,
        summary: prompt.description,
        arguments: prompt.arguments.map((argument) => argument.name),
      })),
      resources: [...STATIC_RESOURCE_URIS],
      reportResources: [...REPORT_RESOURCE_URIS],
      resourceTemplates: [...RESOURCE_TEMPLATE_URIS],
      notes: [
        "stdout carries JSON-RPC messages only; every note and log line goes to stderr.",
        "The server speaks both protocol eras: the legacy `initialize` handshake and the stateless revision, which is detected from `server/discover` or from per-request `_meta`.",
        "Everything it can do is a subset of the CLI. It never installs packages and never writes a config file.",
        "A `root` argument may name a sub-directory of the server's --cwd, and nothing outside it is readable.",
      ],
    },
    troubleshooting: [
      {
        symptom: "Command prints nothing and exits 0",
        cause:
          "A stale global install of this package (often a leftover `npm link`) is shadowing npx: " +
          "npm runs the global binary instead of installing the published one.",
        fix:
          "Check `npm ls -g --depth=0` for codebase-snapshot and remove it with " +
          "`npm rm -g codebase-snapshot`. If it is not installed globally, clear the npx " +
          "cache with `npm cache clean --force` and retry.",
      },
      {
        symptom: "Exit 1 with 'Refusing to replace outDir'",
        cause: "The outDir exists and contains files this tool did not write.",
        fix: "Choose a new/empty --out-dir, or delete the existing directory yourself.",
      },
      {
        symptom: "Exit 1 with 'The config file could not be read'",
        cause: "snapshot.config.* exists but does not parse.",
        fix: "Fix the syntax, or delete the config to use the defaults.",
      },
      {
        symptom: "Exit 1 from validate",
        cause: "The snapshot no longer matches the files on disk.",
        fix: "Re-run generate.",
      },
      {
        symptom: "A directory you expected is missing from the snapshot",
        cause: "It is excluded by the preset, by default ignores, or by your own globs.",
        fix: "Run `explain <path>`; manifest.skipped[] also records the reason for every file.",
      },
    ],
  };
}
