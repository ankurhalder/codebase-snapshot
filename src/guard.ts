import * as fs from "node:fs";
import * as path from "node:path";
import type { ImpactAffectedFile, ImpactReport, ImpactRoute, ImpactTestFile } from "./impact.js";
import { findSecretInPath } from "./scanner/files.js";
import { escapeControls } from "./terminal.js";
import type { TrustEnvelope } from "./types.js";

/** The hook hosts this command can shape output for. */
export type GuardClient = "claude" | "copilot" | "codex" | "raw";

/** One thing the change reaches that is not in the change set. */
export interface GuardGap {
  kind: "consumer" | "test" | "route" | "documentation";
  path: string;
  distance?: number;
  via?: string;
  confidence?: string;
  covers?: string[];
  methods?: string[];
  symbols?: string[];
}

/** What guard reports. Deliberately small: the caller is an agent with a token budget. */
export interface GuardReport {
  schemaVersion: 1;
  changed: string[];
  gaps: GuardGap[];
  trust: TrustEnvelope;
  /** How the traversal matched: changed symbols, or file-level imports only. */
  confidence: "symbol-pruned" | "file-import";
  truncated: boolean;
  omitted: { consumers: number; tests: number; routes: number; documentation: number };
}

export interface GuardHookInput {
  paths: string[];
  sessionId?: string;
  event: string;
}

const MAX_CONSUMERS = 10;
const MAX_TESTS = 5;
const MAX_ROUTES = 5;
const MAX_DOCUMENTATION = 5;
const MAX_HOOK_CHARS = 1200;

function take<T>(values: readonly T[], limit: number): { taken: T[]; omitted: number } {
  return { taken: values.slice(0, limit), omitted: Math.max(0, values.length - limit) };
}

/** A path in a report is still untrusted input; mask and escape it the way impact does. */
function safePath(value: string): string {
  return escapeControls(findSecretInPath(value)?.masked ?? value);
}

function toGap(entry: ImpactAffectedFile): GuardGap {
  return {
    kind: "consumer",
    path: safePath(entry.path),
    distance: entry.distance,
    via: safePath(entry.via),
    ...(entry.confidence === undefined ? {} : { confidence: entry.confidence }),
  };
}

function testGap(entry: ImpactTestFile): GuardGap {
  return { kind: "test", path: safePath(entry.path), covers: entry.covers.map(safePath) };
}

function routeGap(entry: ImpactRoute): GuardGap {
  return { kind: "route", path: safePath(entry.path), methods: entry.methods.map(safePath) };
}

/**
 * Turns an impact report into the smallest set of facts an agent is likely to
 * have missed: consumers outside the change, candidate tests outside the change,
 * and affected routes. It never repeats a file the change already touched.
 */
export function buildGuardReport(
  impact: ImpactReport,
  documentation: readonly { path: string; symbols: readonly string[] }[] = []
): GuardReport {
  // A deleted file is part of the change set. Filtering deletions out here made the guard
  // report the deleted route as an untouched gap and a delete-only change as `changed: []`.
  const changedSet = new Set(impact.changed.map((entry) => entry.path));
  const changed = impact.changed.map((entry) => safePath(entry.path));

  const consumers = impact.affected.filter((entry) => !changedSet.has(entry.path));
  const tests = impact.tests.filter((entry) => !changedSet.has(entry.path));
  const routes = (impact.routesAffected ?? []).filter((entry) => !changedSet.has(entry.path));

  const consumerPart = take(consumers, MAX_CONSUMERS);
  const testPart = take(tests, MAX_TESTS);
  const routePart = take(routes, MAX_ROUTES);
  // A documentation gap intentionally names the changed file: that is the thing whose docs are
  // missing. Do not filter it through changedSet (which excludes consumers/tests already in the
  // change) or every docs gap disappears.
  const documentationPart = take(documentation, MAX_DOCUMENTATION);

  const gaps: GuardGap[] = [
    ...consumerPart.taken.map(toGap),
    ...testPart.taken.map(testGap),
    ...routePart.taken.map(routeGap),
    ...documentationPart.taken.map((gap) => ({
      kind: "documentation" as const,
      path: safePath(gap.path),
      symbols: gap.symbols.map((symbol) => escapeControls(symbol)),
    })),
  ];

  const symbolPruned = impact.affected.some(
    (entry) =>
      entry.impactKind === "direct-symbol" ||
      entry.impactKind === "reexport" ||
      entry.impactKind === "namespace-or-cjs"
  );

  return {
    schemaVersion: 1,
    changed,
    gaps,
    trust: impact.trust,
    confidence: symbolPruned ? "symbol-pruned" : "file-import",
    truncated:
      impact.truncated ||
      consumerPart.omitted > 0 ||
      testPart.omitted > 0 ||
      routePart.omitted > 0 ||
      documentationPart.omitted > 0,
    omitted: {
      consumers: consumerPart.omitted,
      tests: testPart.omitted,
      routes: routePart.omitted,
      documentation: documentationPart.omitted,
    },
  };
}

function label(gap: GuardGap): string {
  if (gap.kind === "test") return "test";
  if (gap.kind === "route") return "route";
  if (gap.kind === "documentation") return "docs";
  return "consumer";
}

/** Human-readable output for a terminal. */
export function renderGuardText(report: GuardReport): string {
  if (report.gaps.length === 0) {
    return (
      "Change Guard: no gaps in this change.\n" +
      "  changed: " + report.changed.length + " file(s); coverage: " + report.trust.coverage + "\n"
    );
  }
  const lines: string[] = [];
  lines.push("Change Guard: " + report.gaps.length + " gap(s) in this change");
  for (const gap of report.gaps) {
    const parts: string[] = [gap.path];
    if (gap.kind === "consumer") {
      const meta: string[] = [];
      if (gap.distance !== undefined) meta.push(gap.distance + " hop" + (gap.distance === 1 ? "" : "s"));
      if (gap.confidence !== undefined) meta.push(gap.confidence);
      if (gap.via !== undefined) meta.push("via " + gap.via);
      if (meta.length > 0) parts.push("(" + meta.join(", ") + ")");
    } else if (gap.kind === "test") {
      parts.push("(test" + (gap.covers && gap.covers.length > 0 ? ": " + gap.covers.join(", ") : "") + ")");
    } else if (gap.kind === "documentation") {
      parts.push("(documentation" + (gap.symbols && gap.symbols.length > 0 ? ": " + gap.symbols.join(", ") : "") + ")");
    } else {
      parts.push("(route" + (gap.methods && gap.methods.length > 0 ? ": " + gap.methods.join(", ") : "") + ")");
    }
    lines.push("  " + label(gap).padEnd(9) + parts.join(" "));
  }
  if (report.truncated) {
    const omitted = report.omitted;
    lines.push(
      "  … truncated: " +
        omitted.consumers +
        " consumer(s), " +
        omitted.tests +
        " test(s), " +
        omitted.routes +
        " route(s), " +
        omitted.documentation +
        " documentation gap(s) omitted"
    );
  }
  lines.push("  coverage: " + report.trust.coverage + " · confidence: " + report.confidence);
  return lines.join("\n");
}

/** Truncate a hook message at a character boundary, with a pointer to the full command. */
export function truncateGuardText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n… run codebase-snapshot guard --changed for the full list";
  const room = Math.max(0, maxChars - marker.length);
  // Cut on code-point boundaries and never leave a half-emitted `\uXXXX` escape
  // (escapeControls renders controls in that literal form), so a truncated hook
  // message cannot become invalid text or hide a control character.
  let head = "";
  for (const character of text) {
    if (head.length + character.length > room) break;
    head += character;
  }
  const tailEscape = /\\u[0-9a-fA-F]{0,3}$/.exec(head);
  if (tailEscape !== null) head = head.slice(0, tailEscape.index);
  return head.trimEnd() + marker;
}

/** Compact text for a model-facing hook. Never includes JSON or a full report. */
export function renderGuardHookText(report: GuardReport, maxChars = MAX_HOOK_CHARS): string {
  if (report.gaps.length === 0) return "";
  const lines: string[] = ["[change-guard] " + report.gaps.length + " gap(s) in this change:"];
  for (const gap of report.gaps) {
    if (gap.kind === "consumer") {
      lines.push(
        "  " +
          gap.path +
          (gap.distance === undefined
            ? ""
            : " (" + gap.distance + " hop" + (gap.distance === 1 ? "" : "s") + ")")
      );
    } else if (gap.kind === "test") {
      lines.push("  test " + gap.path);
    } else if (gap.kind === "documentation") {
      lines.push("  docs " + gap.path + (gap.symbols && gap.symbols.length > 0 ? " (" + gap.symbols.join(", ") + ")" : ""));
    } else {
      lines.push("  route " + gap.path + (gap.methods && gap.methods.length > 0 ? " (" + gap.methods.join(", ") + ")" : ""));
    }
  }
  lines.push("coverage: " + report.trust.coverage + " · confidence: " + report.confidence);
  lines.push("run: npx codebase-snapshot brief --diff HEAD");
  return truncateGuardText(lines.join("\n"), maxChars);
}

/**
 * Shapes a hook response for the host. An empty report is an empty object on
 * purpose: a guard that speaks when there is nothing to say is a guard users disable.
 */
export function renderGuardHook(
  report: GuardReport,
  client: GuardClient,
  event: string,
  maxChars = MAX_HOOK_CHARS
): string {
  const text = renderGuardHookText(report, maxChars);
  if (text.length === 0) return "{}";
  if (client === "claude") {
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: event,
        additionalContext: text,
      },
    });
  }
  return JSON.stringify({ additionalContext: text });
}

/**
 * Resolves symlinks without requiring the final path to exist.
 *
 * A hook can fire for a file the editor is about to create, and macOS reports the same checkout
 * as both `/tmp/repo` and `/private/tmp/repo`. Canonicalising only an existing leaf missed both
 * cases; canonicalising the parent still resolves the symlinked root.
 */
function canonicalForRelative(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    try {
      return path.join(fs.realpathSync.native(path.dirname(target)), path.basename(target));
    } catch {
      return path.resolve(target);
    }
  }
}

function normalizePath(cwd: string, raw: string): string | null {
  const value = raw.trim();
  if (value.length === 0 || value.includes("\0")) return null;
  const absolute = path.isAbsolute(value) ? value : path.resolve(cwd, value);
  // The host resolves `file_path` and the spawned hook's cwd independently: a symlinked
  // checkout or macOS's `/tmp` versus `/private/tmp` made `path.relative` produce `../…`,
  // so the guard silently returned `{}` on every edit in those trees.
  const relative = path
    .relative(canonicalForRelative(cwd), canonicalForRelative(absolute))
    .split(path.sep)
    .join("/");
  if (relative === "" || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
    return null;
  }
  return relative;
}

function collectPaths(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectPaths(item, out, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === "string" && /^(file_path|filePath|path|file|filename|fileName)$/i.test(key)) {
      out.add(item);
      continue;
    }
    if (Array.isArray(item) && /^(files|paths|file_paths|filePaths)$/i.test(key)) {
      for (const entry of item) if (typeof entry === "string") out.add(entry);
      continue;
    }
    if (typeof item === "object" && item !== null) collectPaths(item, out, depth + 1);
  }
}

/**
 * Normalizes the hook payloads the supported hosts send. It deliberately reads
 * only path-like fields and never echoes the payload back: a hook that logs the
 * whole event can leak a prompt or a command into the transcript.
 */
export function parseGuardHookInput(
  client: GuardClient,
  raw: string,
  cwd: string
): GuardHookInput {
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error("guard --hook expects one JSON object on stdin.");
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("guard --hook expects one JSON object on stdin.");
  }
  const record = payload as Record<string, unknown>;
  const candidates = new Set<string>();

  if (client === "claude") {
    const toolInput = record.tool_input;
    if (toolInput !== null && typeof toolInput === "object") collectPaths(toolInput, candidates);
    const toolResponse = record.tool_response;
    if (toolResponse !== null && typeof toolResponse === "object") collectPaths(toolResponse, candidates);
    if (typeof record.file_path === "string") candidates.add(record.file_path);
  } else if (client === "copilot") {
    if (typeof record.toolArgs === "string") {
      try {
        collectPaths(JSON.parse(record.toolArgs), candidates);
      } catch {
        // A non-JSON argument string is not a path; ignore it.
      }
    } else if (record.toolArgs !== null && typeof record.toolArgs === "object") {
      collectPaths(record.toolArgs, candidates);
    }
    if (record.tool_input !== null && typeof record.tool_input === "object") {
      collectPaths(record.tool_input, candidates);
    }
  } else {
    if (record.tool_input !== null && typeof record.tool_input === "object") {
      collectPaths(record.tool_input, candidates);
    }
    if (record.toolArgs !== null && typeof record.toolArgs === "object") {
      collectPaths(record.toolArgs, candidates);
    }
    if (typeof record.path === "string") candidates.add(record.path);
  }

  const paths: string[] = [];
  for (const candidate of candidates) {
    const normalized = normalizePath(cwd, candidate);
    if (normalized !== null) paths.push(normalized);
  }

  const sessionId =
    typeof record.session_id === "string"
      ? record.session_id
      : typeof record.sessionId === "string"
        ? record.sessionId
        : undefined;
  const event =
    typeof record.hook_event_name === "string"
      ? record.hook_event_name
      : typeof record.hookEventName === "string"
        ? record.hookEventName
        : "PostToolUse";

  return {
    paths: [...new Set(paths)].sort((left, right) => left.localeCompare(right)),
    ...(sessionId === undefined ? {} : { sessionId }),
    event,
  };
}
