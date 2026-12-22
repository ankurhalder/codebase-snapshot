import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, createPublicKey, randomUUID, sign } from "node:crypto";
import type { auditSnapshot } from "../auditor/health.js";
import { renderExplainText } from "../explain.js";
import type { ExplainResult } from "../explain.js";
import { computeImpact, renderImpactText, resolveImpactChanges } from "../impact.js";
import type { ImpactReport } from "../impact.js";
import type { LiveIndexResult } from "../live-index.js";
import { DEFAULT_MAX_PROGRAM_FILES } from "../ast/ts-program.js";
import type { MultiSymbolReferencesResult, SymbolQueryTarget, SymbolReference } from "../ast/ts-program.js";
import { isSensitivePath } from "../scanner/files.js";
import { loadSigningKey } from "../signing.js";
import { scanHiddenText } from "../security/hidden.js";
import { planForQuestion } from "./retrieval.js";
import { findSection, parsePartSections, windowText } from "./part.js";
import { estimateTokens } from "../tokenize.js";
import { truncateToBytes } from "../partitioner/preview.js";
import { unsafeRegExpReason } from "../security/regex.js";
import { analysisInWorker } from "./analysis-worker.js";
import { generateInWorker } from "./generate-worker.js";
import { resolveSafeOutputDirs } from "../index.js";
import {
  forgetManifest,
  manifestPathFor,
  openWorkspace,
  partPathFor,
  readLiveManifest,
  readManifest,
  resolveRoot,
} from "./workspace.js";
import type { Workspace, WorkspaceOverrides } from "./workspace.js";
import type { FileEntry, Manifest, TrustEnvelope, ValidationDrift, ValidationResult } from "../types.js";
import type { JsonObject, JsonSchema } from "./protocol.js";
import type { McpTool, ToolAnnotations, ToolContext, ToolCost, ToolOutcome } from "./types.js";

const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const WRITES: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const MAX_RESULT_BYTES = 64 * 1024;
const MAX_SEARCH_BYTES = 4 * 1024 * 1024;
const MAX_PART_READ_BYTES = 16 * 1024 * 1024;

function capResultText(text: string, maxBytes = MAX_RESULT_BYTES): { text: string; clipped: boolean } {
  const clipped = truncateToBytes(text, maxBytes);
  return { text: clipped.isTruncated ? clipped.content : text, clipped: clipped.isTruncated };
}

function capResponseText(text: string): { text: string; clipped: boolean } {
  const notice = "\n\n[response capped at 64 KiB; narrow the request]";
  const budget = MAX_RESULT_BYTES - Buffer.byteLength(notice, "utf8");
  const clipped = truncateToBytes(text, budget);
  return clipped.isTruncated
    ? { text: clipped.content + notice, clipped: true }
    : { text, clipped: false };
}

const ROOT_PROPERTY = {
  type: "string" as const,
  description: "Repository root. Defaults to the directory this server was started in.",
};

const OUT_DIR_PROPERTY = {
  type: "string" as const,
  description:
    "Snapshot directory, relative to the root, and it must resolve inside the served repository. " +
    "Defaults to the project configuration outDir.",
};

const SCOPE_PROPERTIES: Record<string, JsonSchema> = {
  only: { type: "array", items: { type: "string" }, description: "Globs to include for this run." },
  ignore: { type: "array", items: { type: "string" }, description: "Globs to exclude for this run." },
  maxPartTokens: {
    type: ["string", "number"],
    description: 'Token ceiling per part, for example 32000 or "32k".',
  },
  skeleton: { type: "boolean", description: "Replace function bodies with signatures." },
  sarif: { type: "boolean", description: "Also write reports/audit.sarif." },
  changedSince: { type: "string", description: "Only files changed since this git ref." },
  staged: { type: "boolean", description: "Only files staged in the git index." },
  withDependents: { type: "boolean", description: "With changedSince or staged, include reverse importers." },
};

const LIVE_PROPERTY = {
  type: "boolean" as const,
  default: true,
  description: "Use the live index. Set false to require the generated snapshot on disk.",
  };

function outDirOverride(args: JsonObject): WorkspaceOverrides {
  return { outDir: args.outDir };
}

function workspaceOverrides(args: JsonObject): WorkspaceOverrides {
  return {
    outDir: args.outDir,
    maxPartBytes: args.maxPartBytes,
    maxPartTokens: args.maxPartTokens,
    skeleton: args.skeleton,
    sarif: args.sarif,
    changedSince: args.changedSince,
    staged: args.staged,
    withDependents: args.withDependents,
    only: args.only,
    ignore: args.ignore,
    includeDiffs: args.includeDiffs,
    includeLogs: args.includeLogs,
    tokenTree: args.tokenTree,
    stripComments: args.stripComments,
    removeEmptyLines: args.removeEmptyLines,
    pack: args.pack,
  };
}

/** Wires a tool's cancellation hook to the worker that should stop with it. */
function cancellationSignal(context: { onCancel?: (cancel: () => void) => void }): AbortSignal | undefined {
  if (context.onCancel === undefined) return undefined;
  const controller = new AbortController();
  context.onCancel(() => controller.abort());
  return controller.signal;
}

function failure(message: string): ToolOutcome {
  return { text: message, isError: true };
}

function plural(count: number, word: string): string {
  return count + " " + word + (count === 1 ? "" : "s");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " kB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

function relativeFor(workspace: Workspace, absolute: string): string {
  return path.relative(workspace.root, absolute).split(path.sep).join("/");
}

function capped<T>(values: readonly T[], limit = 20): { count: number; sample: T[] } {
  return { count: values.length, sample: values.slice(0, limit) };
}

function summarizeDrift(drift: ValidationDrift): JsonObject {
  return {
    missingInSnapshot: capped(drift.missingInSnapshot),
    missingOnDisk: capped(drift.missingOnDisk),
    unreadable: capped(drift.unreadable),
    hashMismatches: capped(drift.hashMismatches),
    partIssues: capped(drift.partIssues),
    totalsMismatches: capped(drift.totalsMismatches),
    configMismatches: capped(drift.configMismatches),
  };
}

function toRelativePath(root: string, value: string): string | null {
  const cleaned = value.trim();
  if (cleaned.length === 0 || cleaned.includes("\0")) return null;
  const resolvedRoot = path.resolve(root);
  const absolute = path.resolve(resolvedRoot, cleaned);
  const relative = path.relative(resolvedRoot, absolute);
  if (relative === "" || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    return null;
  }
  return relative.split(path.sep).join("/");
}

function symbolsOf(entry: FileEntry): string[] {
  const summary = entry.summary;
  if (!summary || typeof summary !== "object") return [];
  const names: string[] = [];
  const record = summary as unknown as Record<string, unknown>;
  for (const field of [
    "exports",
    "reactComponents",
    "routeHandlers",
    "functions",
    "classes",
    "interfaces",
    "types",
    "enums",
    "hooks",
    "headings",
    "variables",
    "directives",
    "frontmatterKeys",
    "keys",
  ]) {
    const value = record[field];
    if (!Array.isArray(value)) continue;
    for (const item of value) if (typeof item === "string") names.push(item);
  }
  return [...new Set(names)].sort((left, right) => left.localeCompare(right));
}

interface ContextRange {
  startLine: number;
  endLine: number;
}

interface ContextTarget {
  why: string;
  range?: ContextRange;
  symbol?: string;
  explicitRange?: boolean;
}

interface DeclarationSpanLike {
  name: string;
  startLine: number;
  endLine: number;
}

/** Declaration spans exist only when the parser emitted a summary; guard the shape. */
function declarationSpansOf(entry: FileEntry): DeclarationSpanLike[] {
  const summary = entry.summary;
  if (!summary || typeof summary !== "object") return [];
  const spans = (summary as unknown as { declarationSpans?: unknown }).declarationSpans;
  if (!Array.isArray(spans)) return [];
  return spans.filter((span): span is DeclarationSpanLike => {
    if (span === null || typeof span !== "object") return false;
    const candidate = span as { name?: unknown; startLine?: unknown; endLine?: unknown };
    return (
      typeof candidate.name === "string" &&
      typeof candidate.startLine === "number" &&
      Number.isInteger(candidate.startLine) &&
      typeof candidate.endLine === "number" &&
      Number.isInteger(candidate.endLine) &&
      candidate.startLine >= 1 &&
      candidate.endLine >= candidate.startLine
    );
  });
}

function symbolSpanOf(entry: FileEntry, symbol: string): DeclarationSpanLike | null {
  const wanted = symbol.toLowerCase();
  const matches = declarationSpansOf(entry).filter((span) => span.name.toLowerCase() === wanted);
  return matches[0] ?? null;
}

function identifierTokens(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 2);
}

/**
 * Picks the most question-relevant declaration in a file.
 *
 * The old context tool always started at line 1, so a question about a component at line 645 got
 * the file head. A declaration whose name or camel-case tokens occur in the question is a much
 * better anchor. Ambiguous questions fall back to the old head behaviour rather than guessing.
 */
function questionSpanOf(entry: FileEntry, question: string): DeclarationSpanLike | null {
  const asked = question.toLowerCase();
  const tokens = new Set(identifierTokens(question));
  let best: DeclarationSpanLike | null = null;
  let bestScore = 0;
  for (const span of declarationSpansOf(entry)) {
    if (span.name.length < 3) continue;
    const nameTokens = identifierTokens(span.name);
    // A single-word name that happens to be an English word ("Locale") is not a useful anchor.
    // Multi-word declarations (defaultLocale, ThemeSwitcher, generateStaticParams) are.
    if (nameTokens.length < 2) continue;
    let score = asked.includes(span.name.toLowerCase()) ? 8 : 0;
    for (const token of nameTokens) if (tokens.has(token)) score += 2;
    if (score > bestScore) {
      best = span;
      bestScore = score;
    }
  }
  // One matching word is too weak: "locale" matched a one-line `type Locale` and replaced a
  // useful file head with a useless fragment. Require at least two matching name tokens, or an
  // exact name match (which scores 8).
  return bestScore >= 4 ? best : null;
}

function clampRange(range: ContextRange, totalLines: number): ContextRange | null {
  const start = Math.max(1, Math.min(range.startLine, Math.max(1, totalLines)));
  const end = Math.max(start, Math.min(range.endLine, Math.max(1, totalLines)));
  if (totalLines > 0 && range.startLine > totalLines) return null;
  return { startLine: start, endLine: end };
}

function stableJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + stableJson(record[key])).join(",") + "}";
}

async function prepare(
  args: JsonObject,
  context: ToolContext,
  overrides: WorkspaceOverrides = {}
): Promise<{ ok: true; workspace: Workspace } | { ok: false; outcome: ToolOutcome }> {
  const rootOutcome = resolveRoot(args.root, context);
  if (!rootOutcome.ok) return { ok: false, outcome: failure(rootOutcome.message) };
  const opened = await openWorkspace(rootOutcome.root, overrides, context.roots, {
    allowExecutableConfig: false,
    ...(context.noConfig === true ? { noConfig: true } : {}),
  });
  if (!opened.ok) return { ok: false, outcome: failure(opened.message) };
  return { ok: true, workspace: opened.workspace };
}

interface LoadedIndex {
  manifest: Manifest;
  trust: TrustEnvelope;
  live: LiveIndexResult | null;
}

function snapshotTrust(manifest: Manifest): TrustEnvelope {
  const readErrors = manifest.skipped.filter((skip) => skip.reason === "read-error").length;
  return {
    indexSource: "snapshot",
    // A persisted manifest describes the run that wrote it, not the working tree this call is
    // answering from. Only `snapshot_validate` drift compares the two, so only drift may claim
    // `current`; stamping it here made a stale snapshot look verified.
    freshness: "unknown",
    coverage: readErrors > 0 ? "partial" : "complete",
    snapshotFingerprint: manifest.fingerprint,
    sensitiveExcludedCount: manifest.skipped.filter((skip) => skip.reason === "sensitive-file").length,
    redactedLines: manifest.totals.redactedLines,
    omittedCount: manifest.incomplete.length,
    unresolvedCount: 0,
    reasons: [
      ...(readErrors > 0 ? [readErrors + " file(s) could not be read"] : []),
      "Freshness is unverified: this response used the persisted snapshot without a live check.",
    ],
  };
}

async function loadIndex(workspace: Workspace, liveEnabled: boolean): Promise<LoadedIndex> {
  const snapshot = readManifest(workspace);
  if (!snapshot.ok && !snapshot.missing) throw new Error(snapshot.message);
  if (liveEnabled) {
    // A live-index failure is surfaced, not traded for a stale manifest. The old fallback answered
    // from whatever was on disk while stamping the result `current`, so a broken `.git` silently
    // turned every read tool into a view of the last successful run.
    const live = await readLiveManifest(workspace);
    return { manifest: live.manifest, trust: live.trust, live };
  }
  if (!snapshot.ok) throw new Error(snapshot.message);
  return { manifest: snapshot.manifest, trust: snapshotTrust(snapshot.manifest), live: null };
}

function entryFor(manifest: Manifest, relativePath: string): FileEntry | null {
  return (
    manifest.files.find((file) => file.relativePath === relativePath) ??
    manifest.files.find((file) => file.relativePath.toLowerCase() === relativePath.toLowerCase()) ??
    null
  );
}

function partTooLargeFor(workspace: Workspace, entry: FileEntry): boolean {
  const partPath = partPathFor(workspace, entry.part);
  if (partPath === null) return false;
  try {
    return fs.statSync(partPath).size > MAX_PART_READ_BYTES;
  } catch {
    return false;
  }
}

type PartSectionsCache = Map<string, ReturnType<typeof parsePartSections> | null>;

/** One parse per part per loaded index, so a loop cannot re-read the same 300 KB part 100 times. */
const partCaches = new WeakMap<LoadedIndex, PartSectionsCache>();

function sha256Of(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Marks the answer partial when the persisted part cannot be trusted. */
function noteUnverifiedPart(index: LoadedIndex, detail: string): void {
  index.trust.coverage = "partial";
  index.trust.reasons = [...new Set([...index.trust.reasons, detail])];
}

/** Reads the live file when a part is missing, oversized, or fails its recorded digest. */
function liveBody(index: LoadedIndex, entry: FileEntry): string | null {
  return index.live?.readRedactedFile(entry.relativePath)?.text ?? null;
}

function bodyFor(
  workspace: Workspace,
  index: LoadedIndex,
  entry: FileEntry,
  cache?: PartSectionsCache
): string | null {
  if (index.live !== null && index.trust.indexSource !== "snapshot") {
    // When the live tree is authoritative, a null means the file no longer has readable bytes.
    // Falling through would answer from the previous run's part and present stale content as live.
    return index.live.readRedactedFile(entry.relativePath)?.text ?? null;
  }
  const partPath = partPathFor(workspace, entry.part);
  if (partPath === null) {
    // The recorded part is gone (or is not a regular file). If a live index exists, answer from
    // the tree and say the snapshot was incomplete; with `live: false`, refuse rather than guess.
    if (index.live !== null) {
      noteUnverifiedPart(index, entry.part + " is missing; live bytes used");
      return liveBody(index, entry);
    }
    return null;
  }
  const store =
    cache ??
    partCaches.get(index) ??
    (() => {
      const created: PartSectionsCache = new Map();
      partCaches.set(index, created);
      return created;
    })();
  let sections = store.get(entry.part);
  if (sections === undefined) {
    try {
      if (fs.statSync(partPath).size > MAX_PART_READ_BYTES) {
        // The cap is a memory bound, not a damaged part: over it the answer is "unavailable",
        // and the tool names the cap. Reading the live file here would defeat the bound.
        store.set(entry.part, null);
        return null;
      }
      const bytes = fs.readFileSync(partPath);
      const recorded = index.manifest.parts.find((part) => part.filename === entry.part);
      if (
        recorded === undefined ||
        bytes.length !== recorded.byteSize ||
        sha256Of(bytes) !== recorded.sha256
      ) {
        // A manifest that names a part whose bytes no longer match it is evidence of tampering or
        // a partial copy, not evidence of the file's content. Never serve those bytes as current.
        store.set(entry.part, null);
        noteUnverifiedPart(
          index,
          entry.part + " does not match its recorded digest; live bytes used"
        );
        return liveBody(index, entry);
      }
      sections = parsePartSections(bytes.toString("utf8"));
      store.set(entry.part, sections);
    } catch {
      store.set(entry.part, null);
      noteUnverifiedPart(index, entry.part + " could not be read; live bytes used");
      return liveBody(index, entry);
    }
  }
  if (sections === null) return liveBody(index, entry);
  const section = findSection(sections, entry.relativePath);
  if (section === null) {
    noteUnverifiedPart(index, entry.relativePath + " is absent from " + entry.part + "; live bytes used");
    return liveBody(index, entry);
  }
  return section.body;
}

/** Prefixes every line with its 1-based source line number, as docs/answer.md promises. */
function numberWindow(text: string, startLine = 1): string {
  if (text.length === 0) return text;
  return text
    .split("\n")
    .map((line, index) => startLine + index + ": " + line)
    .join("\n");
}

type ToolSpec = Omit<McpTool, "cost">;

const impactTool: ToolSpec = {
  name: "snapshot_impact",
  title: "Change impact and selective tests",
  description:
    "Report changed files, symbol-pruned transitive callers, routes, import cycles and candidate " +
    "tests. Omit paths and base for uncommitted changes against HEAD. Uses the live index unless " +
    "live is false. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      paths: { type: "array", items: { type: "string" }, description: "Repository-relative changed paths." },
      base: { type: "string", description: "Git ref to compare the working tree against." },
      symbols: { type: "array", items: { type: "string" }, description: "Optional changed export names." },
      depth: { type: "integer", minimum: 1, maximum: 8, default: 3 },
      maxResults: { type: "integer", minimum: 1, maximum: 1000, default: 200 },
      includeImports: { type: "boolean", description: "Include outgoing dependencies of changed files." },
      includeCycles: { type: "boolean", description: "Include import cycles in the impacted subgraph." },
      includeSnippets: { type: "boolean", description: "Include bounded redacted source windows." },
      maxTokens: { type: "integer", minimum: 500, maximum: 100000, default: 12000 },
      precise: { type: "boolean", description: "Use compiler-resolved symbol references." },
      live: LIVE_PROPERTY,
      root: ROOT_PROPERTY,
      outDir: OUT_DIR_PROPERTY,
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      changed: { type: "array", items: { type: "object" } },
      affected: { type: "array", items: { type: "object" } },
      tests: { type: "array", items: { type: "object" } },
      unresolved: { type: "array", items: { type: "object" } },
      trust: { type: "object" },
      truncated: { type: "boolean" },
      snapshot: { type: "object" },
    },
  },
  annotations: READ_ONLY,
  async handler(args, context) {
    const prepared = await prepare(args, context, outDirOverride(args));
    if (!prepared.ok) return prepared.outcome;
    const workspace = prepared.workspace;
    let index: LoadedIndex;
    try {
      index = await loadIndex(workspace, args.live !== false);
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
    const requestedPaths = Array.isArray(args.paths)
      ? args.paths.filter((item): item is string => typeof item === "string")
      : undefined;
    const base =
      typeof args.base === "string"
        ? args.base.trim()
        : requestedPaths === undefined
          ? "HEAD"
          : undefined;
    if (requestedPaths !== undefined && requestedPaths.length === 0) return failure('"paths" must not be empty.');
    if (requestedPaths !== undefined && base !== undefined) return failure('Pass either "paths" or "base", not both.');
    let changes;
    try {
      changes = resolveImpactChanges(workspace.root, {
        ...(base === undefined ? {} : { diff: base }),
        ...(requestedPaths === undefined ? {} : { paths: requestedPaths }),
      });
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
    const depth = typeof args.depth === "number" ? Math.floor(args.depth) : 3;
    const maxResults = typeof args.maxResults === "number" ? Math.floor(args.maxResults) : 200;
    const symbols = Array.isArray(args.symbols)
      ? args.symbols.filter((value): value is string => typeof value === "string")
      : undefined;
    let report: ImpactReport & { snippets?: Array<{ path: string; text: string }>; precise?: unknown } =
      computeImpact({
        manifest: index.manifest,
        cwd: workspace.root,
        changes,
        manifestPath: manifestPathFor(workspace),
        depth,
        maxResults,
        ...(symbols === undefined ? {} : { symbols }),
        includeImports: args.includeImports === true,
        includeCycles: args.includeCycles === true,
        trust: index.trust,
      });
    if (args.includeSnippets === true) {
      const maxTokens = typeof args.maxTokens === "number" ? Math.max(500, args.maxTokens) : 12000;
      const snippets: Array<{ path: string; text: string }> = [];
      let used = 0;
      const targets = [...report.changed.map((entry) => entry.path), ...report.affected.slice(0, 12).map((entry) => entry.path)];
      for (const relativePath of targets) {
        if (used >= maxTokens) break;
        const entry = entryFor(index.manifest, relativePath);
        if (entry === null) continue;
        const body = bodyFor(workspace, index, entry);
        if (body === null) continue;
        const window = windowText(body, 1, 80);
        const cappedText = capResultText(window.text).text;
        const tokens = Math.ceil(Buffer.byteLength(cappedText, "utf8") / 4);
        if (used + tokens > maxTokens) continue;
        snippets.push({ path: relativePath, text: cappedText });
        used += tokens;
      }
      if (snippets.length > 0) report = { ...report, snippets };
    }
    if (args.precise === true) {
      const tsEntries = index.manifest.files.filter((entry) => /\.(?:[cm]?[jt]sx?)$/i.test(entry.relativePath));
      const exportCapReasons: string[] = [];
      const targets: SymbolQueryTarget[] =
        symbols !== undefined && symbols.length > 0
          ? symbols.map((symbol) => ({
              symbolName: String(symbol),
              ...(report.changed.length === 1 ? { targetPath: report.changed[0].path } : {}),
            }))
          : report.changed.flatMap((entry) => {
              const file = entryFor(index.manifest, entry.path);
              if (file === null) return [];
              const exportsList =
                file.summary &&
                typeof file.summary === "object" &&
                "exports" in file.summary &&
                Array.isArray(file.summary.exports)
                  ? file.summary.exports
                  : symbolsOf(file);
              if (exportsList.length > 8) {
                exportCapReasons.push(
                  entry.path + " has " + exportsList.length + " exports; the precise pass checked the first 8."
                );
              }
              return exportsList.slice(0, 8).map((symbol) => ({
                symbolName: String(symbol),
                targetPath: entry.path,
              }));
            });
      const lossyBodies =
        index.trust.indexSource === "snapshot" &&
        tsEntries.some(
          (entry) => entry.inclusionMode === "preview" || entry.inclusionMode === "signatures"
        );
      if (lossyBodies) {
        const reason =
          "TypeScript compiler pass skipped: the snapshot holds previewed or skeletonised bodies; " +
          "run snapshot_impact with live: true for compiler-resolved references";
        report = {
          ...report,
          precise: { references: [], coverage: "partial", reasons: [reason] },
        };
        report.trust.coverage = "partial";
        report.trust.reasons = [...new Set([...report.trust.reasons, reason])];
      } else if (tsEntries.length > DEFAULT_MAX_PROGRAM_FILES) {
        const reason =
          "TypeScript compiler pass skipped: " +
          tsEntries.length +
          " TS/JS files exceed the " +
          DEFAULT_MAX_PROGRAM_FILES +
          "-file cap; fell back to import-binding results";
        report = {
          ...report,
          precise: { references: [], coverage: "partial", reasons: [reason] },
        };
        report.trust.coverage = "partial";
        report.trust.reasons = [...new Set([...report.trust.reasons, reason])];
      } else if (targets.length === 0) {
        report = {
          ...report,
          precise: { references: [], coverage: report.trust.coverage, reasons: [] },
        };
      } else {
        const files = tsEntries
          .map((entry) => {
            const body = bodyFor(workspace, index, entry);
            return body === null ? null : { relativePath: entry.relativePath, content: body };
          })
          .filter((entry): entry is { relativePath: string; content: string } => entry !== null);
        const workerResult = await analysisInWorker(
          {
            task: "ts-batch-refs",
            options: {
              root: workspace.root,
              files,
              targets,
            },
          },
          cancellationSignal(context)
        );
        if (!workerResult.ok) return failure(workerResult.message);
        const result = workerResult.result as MultiSymbolReferencesResult;
        const references: SymbolReference[] = [];
        for (const item of result.results) references.push(...item.references);
        const coverage = exportCapReasons.length > 0 ? "partial" : result.coverage;
        const reasons = [...new Set([...result.reasons, ...exportCapReasons])];
        report = {
          ...report,
          precise: { references, coverage, reasons },
        };
        if (coverage === "partial") {
          report.trust.coverage = "partial";
          report.trust.reasons = [...new Set([...report.trust.reasons, ...reasons])];
        }
      }
    }
    const lines = [renderImpactText(report)];
    if (report.snippets !== undefined) {
      lines.push("", "Snippets");
      for (const snippet of report.snippets) {
        lines.push("### " + snippet.path, snippet.text, "");
      }
    }
    return { text: capResponseText(lines.join("\n")).text, structured: report as unknown as JsonObject };
  },
};

const contextTool: ToolSpec = {
  name: "snapshot_context",
  title: "Assemble bounded task context",
  description:
    "Given a question, files or symbols, return the minimum redacted, line-numbered context within " +
    "an estimated token budget. Token counts are approximate, not provider-exact; byte ceilings are " +
    "hard. planOnly returns the ranked reading plan. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", description: "Natural-language question or task." },
      files: { type: "array", items: { type: "string" }, description: "Explicit repository-relative paths." },
      symbols: { type: "array", items: { type: "string" }, description: "Exported or defined symbol names." },
      ranges: {
        type: "array",
        description: "Explicit 1-based line ranges. Each range is honored before the file head or a symbol span.",
        items: {
          type: "object",
          properties: {
            path: { type: "string", description: "Repository-relative path." },
            startLine: { type: "integer", minimum: 1 },
            endLine: { type: "integer", minimum: 1 },
          },
          required: ["path", "startLine", "endLine"],
          additionalProperties: false,
        },
      },
      maxTokens: { type: "integer", minimum: 500, maximum: 200000, default: 20000 },
      linesPerFile: { type: "integer", minimum: 10, maximum: 2000, default: 80 },
      includeTests: { type: "boolean", description: "Include test files (default false)." },
      planOnly: { type: "boolean", description: "Return the reading plan without file bodies." },
      signReceipt: {
        type: "boolean",
        description: "Sign the context receipt with SNAPSHOT_SIGNING_KEY. Requires a configured key.",
      },
      live: LIVE_PROPERTY,
      root: ROOT_PROPERTY,
      outDir: OUT_DIR_PROPERTY,
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      budgetTokens: { type: "integer" },
      usedTokens: { type: "integer" },
      files: { type: "array", items: { type: "object" } },
      omitted: { type: "array", items: { type: "object" } },
      skipped: { type: "array", items: { type: "object" } },
      notes: { type: "array", items: { type: "string" } },
      security: { type: "array", items: { type: "object" } },
      receipt: { type: "object" },
      trust: { type: "object" },
    },
  },
  annotations: READ_ONLY,
  async handler(args, context) {
    const prepared = await prepare(args, context, outDirOverride(args));
    if (!prepared.ok) return prepared.outcome;
    const workspace = prepared.workspace;
    let index: LoadedIndex;
    try {
      index = await loadIndex(workspace, args.live !== false);
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
    const question = typeof args.question === "string" ? args.question.trim() : "";
    const wantedFiles = Array.isArray(args.files) ? args.files.filter((item): item is string => typeof item === "string") : [];
    const wantedSymbols = Array.isArray(args.symbols) ? args.symbols.filter((item): item is string => typeof item === "string") : [];
    if (
      question.length === 0 &&
      wantedFiles.length === 0 &&
      wantedSymbols.length === 0 &&
      !(Array.isArray(args.ranges) && args.ranges.length > 0)
    ) {
      return failure("Provide at least one of question, files, symbols or ranges.");
    }
    const budget = Math.min(200000, Math.max(500, typeof args.maxTokens === "number" ? args.maxTokens : 20000));
    const linesPerFile = Math.min(2000, Math.max(10, typeof args.linesPerFile === "number" ? args.linesPerFile : 80));
    const plan = question.length > 0
      ? planForQuestion(index.manifest, question, {
          maxTokens: budget,
          includeTests: args.includeTests === true,
          cwd: workspace.root,
        })
      : null;
    const wantedRanges: Array<{ path: string; startLine: number; endLine: number }> = [];
    if (args.ranges !== undefined) {
      if (!Array.isArray(args.ranges)) return failure('"ranges" must be an array.');
      for (const raw of args.ranges) {
        if (raw === null || typeof raw !== "object") return failure('"ranges" entries must be objects.');
        const candidate = raw as { path?: unknown; startLine?: unknown; endLine?: unknown };
        if (typeof candidate.path !== "string" || candidate.path.trim().length === 0) {
          return failure('"ranges[].path" must be a non-empty string.');
        }
        if (
          typeof candidate.startLine !== "number" ||
          !Number.isInteger(candidate.startLine) ||
          candidate.startLine < 1
        ) {
          return failure('"ranges[].startLine" must be a positive integer.');
        }
        if (
          typeof candidate.endLine !== "number" ||
          !Number.isInteger(candidate.endLine) ||
          candidate.endLine < 1
        ) {
          return failure('"ranges[].endLine" must be a positive integer.');
        }
        if (candidate.endLine < candidate.startLine) {
          return failure('"ranges[].endLine" must be greater than or equal to startLine.');
        }
        wantedRanges.push({ path: candidate.path.trim(), startLine: candidate.startLine, endLine: candidate.endLine });
      }
    }
    if (question.length === 0 && wantedFiles.length === 0 && wantedSymbols.length === 0 && wantedRanges.length === 0) {
      return failure("Provide at least one of question, files, symbols or ranges.");
    }
    const receiptKey = args.signReceipt === true ? loadSigningKey() : null;
    if (args.signReceipt === true && receiptKey === null) {
      return failure("signReceipt requires SNAPSHOT_SIGNING_KEY to contain an Ed25519 private key.");
    }
    const targets = new Map<string, ContextTarget>();
    const preOmitted: Array<{ path: string; reason: string }> = [];
    if (plan !== null) {
      for (const file of plan.files) {
        const entry = entryFor(index.manifest, file.path);
        const span = entry === null ? null : questionSpanOf(entry, question);
        targets.set(file.path, {
          why: file.why,
          ...(span === null ? {} : { range: { startLine: span.startLine, endLine: span.endLine }, symbol: span.name }),
        });
      }
      for (const file of plan.skipped) {
        preOmitted.push({ path: file.path, reason: file.reason });
      }
    }
    for (const wanted of wantedFiles) {
      const relative = toRelativePath(workspace.root, wanted);
      if (relative === null) {
        preOmitted.push({ path: wanted, reason: "outside the served repository" });
        continue;
      }
      if (isSensitivePath(relative)) {
        preOmitted.push({ path: relative, reason: "sensitive-file" });
        continue;
      }
      targets.set(relative, { why: "requested file" });
    }
    for (const symbol of wantedSymbols) {
      const needle = symbol.toLowerCase();
      for (const file of index.manifest.files) {
        if (symbolsOf(file).some((name) => name.toLowerCase() === needle)) {
          const span = symbolSpanOf(file, symbol);
          targets.set(file.relativePath, {
            why: "defines " + symbol,
            ...(span === null ? {} : { range: { startLine: span.startLine, endLine: span.endLine }, symbol: span.name }),
          });
        }
      }
    }
    for (const wanted of wantedRanges) {
      const relative = toRelativePath(workspace.root, wanted.path);
      if (relative === null) {
        preOmitted.push({ path: wanted.path, reason: "outside the served repository" });
        continue;
      }
      if (isSensitivePath(relative)) {
        preOmitted.push({ path: relative, reason: "sensitive-file" });
        continue;
      }
      targets.set(relative, {
        why: "requested range",
        range: { startLine: wanted.startLine, endLine: wanted.endLine },
        explicitRange: true,
      });
    }
    if (args.planOnly === true) {
      if (plan !== null && wantedFiles.length === 0 && wantedSymbols.length === 0 && wantedRanges.length === 0) {
        return {
          text: [
            "Plan for: " + question,
            "Budget: " + plan.usedTokens + " of " + plan.budgetTokens + " tokens; " + plan.files.length + " file(s).",
            ...plan.files.map((file, position) => (position + 1) + ". " + file.path + " (" + file.tokens + " tokens) - " + file.why),
            ...plan.notes.map((note) => "- " + note),
          ].join("\n"),
          structured: { ...plan, trust: index.trust } as unknown as JsonObject,
        };
      }
      const plannedFiles: Array<{
        path: string;
        part: string;
        layer: string;
        kind: string;
        tokens: number;
        mode: "full" | "range";
        fromLine: number;
        toLine: number;
        symbol?: string;
        why: string;
      }> = [];
      const planSkipped: Array<{ path: string; reason: string }> = [...preOmitted];
      let planUsed = 0;
      for (const [relativePath, target] of targets.entries()) {
        const entry = entryFor(index.manifest, relativePath);
        if (entry === null) {
          planSkipped.push({ path: relativePath, reason: "not in the index" });
          continue;
        }
        const range = target.range === undefined ? null : clampRange(target.range, entry.lines);
        if (target.range !== undefined && range === null) {
          planSkipped.push({ path: target.symbol === undefined ? relativePath : relativePath + " (" + target.symbol + ")", reason: "range is past the end of the file" });
          continue;
        }
        const lineCount = range === null ? null : range.endLine - range.startLine + 1;
        const estimated = range === null
          ? Math.max(1, Math.ceil(entry.includedBytes / 4))
          : Math.max(1, Math.ceil((entry.includedBytes * lineCount!) / Math.max(1, entry.includedLines) / 4));
        if (planUsed + estimated > budget) {
          planSkipped.push({ path: relativePath, reason: "does not fit the remaining budget" });
          continue;
        }
        planUsed += estimated;
        plannedFiles.push({
          path: entry.relativePath,
          part: entry.part,
          layer: entry.layer,
          kind: entry.kind,
          tokens: estimated,
          mode: range === null ? "full" : "range",
          fromLine: range === null ? 1 : range.startLine,
          toLine: range === null ? entry.lines : range.endLine,
          ...(target.symbol === undefined ? {} : { symbol: target.symbol }),
          why: target.why,
        });
      }
      const planNotes = plan === null ? [] : [...plan.notes];
      return {
        text: [
          "Plan" + (question.length > 0 ? " for: " + question : ""),
          "Budget: " + planUsed + " of " + budget + " tokens; " + plannedFiles.length + " file(s).",
          ...plannedFiles.map((file, position) => (position + 1) + ". " + file.path + " (" + file.tokens + " tokens, lines " + file.fromLine + "–" + file.toLine + ") - " + file.why),
          ...planNotes.map((note) => "- " + note),
        ].join("\n"),
        structured: {
          ...(question.length > 0 ? { question } : {}),
          budgetTokens: budget,
          usedTokens: planUsed,
          files: plannedFiles,
          skipped: planSkipped,
          notes: planNotes,
          trust: index.trust,
        } as unknown as JsonObject,
      };
    }
    const omitted: Array<{ path: string; reason: string }> = [...preOmitted];
    const security: Array<{ path: string; kind: string; line: number; detail: string }> = [];
    const blocks: Array<{
      path: string;
      tokens: number;
      why: string;
      fromLine: number;
      toLine: number;
      returnedLines: number;
      totalLines: number;
      truncated: boolean;
      symbol?: string;
      chunkHash: string;
    }> = [];
    const sections: string[] = [];
    let used = 0;
    for (const [relativePath, target] of targets.entries()) {
      if (used >= budget) {
        omitted.push({ path: relativePath, reason: "budget" });
        continue;
      }
      const entry = entryFor(index.manifest, relativePath);
      if (entry === null) {
        omitted.push({ path: relativePath, reason: "not in the index" });
        continue;
      }
      let body = bodyFor(workspace, index, entry);
      if (body === null) {
        omitted.push({
          path: relativePath,
          reason: partTooLargeFor(workspace, entry)
            ? "part is larger than the " + MAX_PART_READ_BYTES + "-byte read cap"
            : "body unavailable",
        });
        continue;
      }
      const hidden = scanHiddenText(body);
      if (hidden.findings.length > 0) {
        body = hidden.text;
        for (const finding of hidden.findings) security.push({ path: relativePath, ...finding });
      }
      const totalLines = body.length === 0 ? 0 : body.split("\n").length;
      const range = target.range === undefined ? null : clampRange(target.range, totalLines);
      if (target.range !== undefined && range === null) {
        omitted.push({ path: relativePath, reason: "range is past the end of the file" });
        continue;
      }
      const startLine = range === null ? 1 : range.startLine;
      const requestedLines = range === null ? linesPerFile : range.endLine - range.startLine + 1;
      const lineLimit = target.explicitRange === true ? Math.min(2000, requestedLines) : Math.min(linesPerFile, requestedLines);
      let window = windowText(body, startLine, lineLimit);
      if (window.pastEnd || window.returnedLines === 0) {
        omitted.push({ path: relativePath, reason: "range is past the end of the file" });
        continue;
      }
      let capped = capResultText(numberWindow(window.text, startLine));
      let text = capped.text;
      let tokens = Math.max(1, estimateTokens(text));
      if (used + tokens > budget) {
        const keep = Math.max(4, Math.floor(((budget - used) / tokens) * window.returnedLines));
        if (keep < 4) {
          omitted.push({ path: relativePath, reason: "budget" });
          continue;
        }
        window = windowText(body, startLine, keep);
        capped = capResultText(numberWindow(window.text, startLine));
        text = capped.text;
        tokens = Math.max(1, estimateTokens(text));
        if (used + tokens > budget || text.length === 0) {
          omitted.push({ path: relativePath, reason: "budget" });
          continue;
        }
      }
      const returnedLines = text.length === 0 ? 0 : text.split("\n").length;
      const truncated = window.truncated || capped.clipped;
      const toLine = startLine + returnedLines - 1;
      sections.push(
        "### " + relativePath + (target.symbol === undefined ? "" : " — " + target.symbol) + " (" + entry.part + ", lines " +
          startLine + "–" + toLine + " of " + window.totalLines + (truncated ? "; more remains" : "") + ")"
      );
      sections.push(text);
      blocks.push({
        path: relativePath,
        tokens,
        why: target.why,
        fromLine: startLine,
        toLine,
        returnedLines,
        totalLines: window.totalLines,
        truncated,
        ...(target.symbol === undefined ? {} : { symbol: target.symbol }),
        chunkHash: sha256Of(Buffer.from(text, "utf8")),
      });
      used += tokens;
    }
    if (security.length > 0) {
      index.trust.reasons = [...new Set([...index.trust.reasons, security.length + " hidden instruction or invisible character(s) removed"])];
    }
    const notes: string[] = [];
    if (omitted.length > 0) notes.push("Not returned: " + omitted.map((entry) => entry.path + " (" + entry.reason + ")").join(", ") + ".");
    if (security.length > 0) notes.push("Security: " + security.length + " hidden item(s) removed.");
    const receiptChunks = blocks.map((block) => ({
      path: block.path,
      fromLine: block.fromLine,
      toLine: block.toLine,
      tokens: block.tokens,
      why: block.why,
      ...(block.symbol === undefined ? {} : { symbol: block.symbol }),
      sha256: block.chunkHash,
    }));
    const receiptPayload: Record<string, unknown> = {
      schemaVersion: 1,
      algorithm: "sha256",
      chunks: receiptChunks,
      omitted,
      security,
      trust: index.trust,
    };
    const receiptDigest = sha256Of(Buffer.from(stableJson(receiptPayload), "utf8"));
    const receipt: Record<string, unknown> = { ...receiptPayload, digest: receiptDigest };
    if (receiptKey !== null) {
      const payloadBytes = Buffer.from(stableJson(receiptPayload), "utf8");
      const publicKey = createPublicKey(receiptKey).export({ type: "spki", format: "der" }).toString("base64");
      receipt.signature = {
        algorithm: "ed25519",
        publicKey,
        value: sign(null, payloadBytes, receiptKey).toString("base64"),
      };
    }
    if (receiptChunks.length > 0) notes.push("Receipt: sha256 " + receiptDigest.slice(0, 16) + "…");
    const response = capResponseText([sections.join("\n\n"), ...notes].filter((part) => part.length > 0).join("\n\n"));
    return {
      text: response.text,
      structured: {
        budgetTokens: budget,
        usedTokens: used,
        files: blocks,
        omitted,
        security,
        receipt,
        ...(response.clipped ? { clippedAtBytes: MAX_RESULT_BYTES } : {}),
        trust: index.trust,
      } as unknown as JsonObject,
    };
  },
};

const locateTool: ToolSpec = {
  name: "snapshot_locate",
  title: "Locate files, symbols, routes and text",
  description:
    "One index query for paths, symbols, routes, entrypoints or bounded redacted text. Symbol mode " +
    "can return compiler-resolved references. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search string, symbol, route, or regex." },
      by: {
        type: "string",
        enum: ["auto", "path", "symbol", "route", "entrypoint", "text", "layer", "kind"],
        default: "auto",
      },
      layer: { type: "string", description: "Optional layer filter." },
      kind: { type: "string", description: "Optional kind filter." },
      regex: { type: "boolean", description: "Treat query as a regular expression for path/text." },
      includeReferences: { type: "boolean", description: "For symbols, include compiler-resolved references." },
      limit: { type: "integer", minimum: 1, maximum: 200, default: 25 },
      contextLines: { type: "integer", minimum: 0, maximum: 10, default: 2 },
      live: LIVE_PROPERTY,
      root: ROOT_PROPERTY,
      outDir: OUT_DIR_PROPERTY,
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      total: { type: "integer" },
      matches: { type: "array", items: { type: "object" } },
      security: { type: "array", items: { type: "object" } },
    },
  },
  annotations: READ_ONLY,
  async handler(args, context) {
    const prepared = await prepare(args, context, outDirOverride(args));
    if (!prepared.ok) return prepared.outcome;
    const workspace = prepared.workspace;
    const byValue = typeof args.by === "string" ? args.by : "auto";
    const by = ["auto", "path", "symbol", "route", "entrypoint", "text", "layer", "kind"].includes(byValue)
      ? byValue
      : "auto";
    const rawQuery = typeof args.query === "string" ? args.query.trim() : "";
    const requestedLayer = typeof args.layer === "string" ? args.layer.trim() : "";
    const requestedKind = typeof args.kind === "string" ? args.kind.trim() : "";
    if (
      rawQuery.length === 0 &&
      by !== "route" &&
      by !== "entrypoint" &&
      requestedLayer.length === 0 &&
      requestedKind.length === 0
    ) {
      return failure('"query" must not be empty.');
    }
    const regex = args.regex === true;
    if (regex) {
      const unsafe = unsafeRegExpReason(rawQuery);
      if (unsafe !== null) return failure("regex refused: unsafe regular expression: " + unsafe);
    }
    let pattern: RegExp | null = null;
    if (regex) {
      try {
        pattern = new RegExp(rawQuery, "i");
      } catch (error) {
        return failure("not a valid regular expression: " + (error instanceof Error ? error.message : String(error)));
      }
    }
    let index: LoadedIndex;
    try {
      index = await loadIndex(workspace, args.live !== false);
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
    const needle = rawQuery.toLowerCase();
    const limit = Math.min(200, Math.max(1, typeof args.limit === "number" ? args.limit : 25));
    const contextLines = Math.min(10, Math.max(0, typeof args.contextLines === "number" ? args.contextLines : 2));
    const layer = typeof args.layer === "string" ? args.layer.toLowerCase() : null;
    const kind = typeof args.kind === "string" ? args.kind.toLowerCase() : null;
    interface Match {
      path: string;
      layer: string;
      kind: string;
      part: string;
      matchedBy: string;
      detail?: string;
      line?: number;
      text?: string;
    }
    const matches: Match[] = [];
    const textMatches: Match[] = [];
    const allowed = (entry: FileEntry): boolean =>
      (layer === null || entry.layer.toLowerCase() === layer) &&
      (kind === null || entry.kind.toLowerCase() === kind);
    const add = (entry: FileEntry, matchedBy: string, detail?: string): void => {
      if (!allowed(entry)) return;
      if (matches.some((match) => match.path === entry.relativePath)) return;
      matches.push({
        path: entry.relativePath,
        layer: entry.layer,
        kind: entry.kind,
        part: entry.part,
        matchedBy,
        ...(detail === undefined ? {} : { detail }),
      });
    };
    const pathHit = (value: string): boolean => pattern !== null ? pattern.test(value) : value.toLowerCase().includes(needle);
    const want = (category: string): boolean => by === "auto" || by === category;
    if (want("path") && rawQuery.length > 0) {
      for (const entry of index.manifest.files) if (pathHit(entry.relativePath)) add(entry, "path");
    }
    if (want("symbol") && rawQuery.length > 0) {
      for (const entry of index.manifest.files) {
        const symbols = symbolsOf(entry);
        // Prefer an exact symbol over a longer name that merely contains the query. The old
        // `find` took the alphabetically first substring match, so a file exporting `alphaFoo`
        // and `foo` reported `alphaFoo`, and includeReferences then targeted the wrong symbol.
        const exact = symbols.find((name) =>
          pattern === null ? name.toLowerCase() === needle : name === rawQuery
        );
        const symbol = exact ?? symbols.find((name) => pathHit(name));
        if (symbol === undefined) continue;
        const existing = matches.find((match) => match.path === entry.relativePath);
        if (existing !== undefined) {
          // A file named after the symbol was already recorded by the path pass. Left as
          // `matchedBy: "path"`, it cannot be promoted before the limit or chosen as the
          // compiler-reference target even though it defines the exact symbol.
          if (existing.matchedBy === "path" && exact !== undefined && exact === symbol) {
            existing.matchedBy = "symbol";
            existing.detail = symbol;
          }
          continue;
        }
        add(entry, "symbol", symbol);
      }
    }
    if (want("route") && by !== "text") {
      for (const entry of index.manifest.files) {
        const summary = entry.summary as unknown as Record<string, unknown> | undefined;
        const handlers = summary?.routeHandlers;
        if (!Array.isArray(handlers)) continue;
        for (const handler of handlers) {
          if (typeof handler !== "string") continue;
          if (rawQuery.length > 0 && !pathHit(handler) && !pathHit(entry.relativePath)) continue;
          add(entry, "route", handler);
        }
      }
    }
    if (want("entrypoint") && by !== "text") {
      for (const entry of index.manifest.files) {
        if (!/(^|\/)(index|main|cli|server|app|bin)\.[cm]?[jt]sx?$/.test(entry.relativePath)) continue;
        if (rawQuery.length === 0 || pathHit(entry.relativePath)) add(entry, "entrypoint");
      }
    }
    if ((by === "layer" || by === "kind") && rawQuery.length > 0) {
      for (const entry of index.manifest.files) {
        const value = by === "layer" ? entry.layer : entry.kind;
        if (value.toLowerCase().includes(needle)) add(entry, by, value);
      }
    }
    if (rawQuery.length === 0 && (by === "auto" || by === "layer" || by === "kind")) {
      for (const entry of index.manifest.files) add(entry, "filter");
    }
    const shouldText = by === "text" || (by === "auto" && matches.length === 0 && rawQuery.length >= 3);
    let textCapReason: string | null = null;
    const security: Array<{ path: string; kind: string; line: number; detail: string }> = [];
    if (shouldText) {
      let scanned = 0;
      for (const entry of index.manifest.files) {
        if (!allowed(entry)) continue;
        if (scanned >= MAX_SEARCH_BYTES) {
          // The loop stopped with at least this entry still unscanned, so the answer really is
          // incomplete. Leaving `coverage: "complete"` here told an agent the needle was absent
          // from the repository when only its first four megabytes had been read.
          textCapReason =
            "text search stopped after 4 MiB of indexed bodies; later files were not scanned";
          index.trust.coverage = "partial";
          index.trust.reasons = [...new Set([...index.trust.reasons, textCapReason])];
          break;
        }
        const body = bodyFor(workspace, index, entry);
        if (body === null) continue;
        scanned += Buffer.byteLength(body, "utf8");
        const lines = body.split(/\r?\n/);
        for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
          const line = lines[lineIndex];
          if (pattern !== null) pattern.lastIndex = 0;
          if (!(pattern === null ? line.toLowerCase().includes(needle) : pattern.test(line))) continue;
          const from = Math.max(0, lineIndex - contextLines);
          const to = Math.min(lines.length, lineIndex + contextLines + 1);
          const excerpt = scanHiddenText(lines.slice(from, to).join("\n").trim());
          if (excerpt.findings.length > 0) {
            for (const finding of excerpt.findings) {
              security.push({ path: entry.relativePath, ...finding, line: lineIndex + 1 });
            }
          }
          if (excerpt.text.trim().length === 0) continue;
          textMatches.push({
            path: entry.relativePath,
            layer: entry.layer,
            kind: entry.kind,
            part: entry.part,
            matchedBy: "text",
            line: lineIndex + 1,
            text: excerpt.text.slice(0, 500),
          });
          if (textMatches.length >= limit) break;
        }
        if (textMatches.length >= limit) break;
      }
    }
    // Exact symbol matches rank ahead of substring matches before the limit is applied. Without
    // this, a file that exports `alphaFoo` and `foo` could fill the page with substring hits and
    // the exact target would never reach the compiler-reference pass.
    const exactSymbol = (match: Match): boolean =>
      match.matchedBy === "symbol" &&
      (pattern === null ? (match.detail ?? "").toLowerCase() === needle : match.detail === rawQuery);
    matches.sort((left, right) => Number(exactSymbol(right)) - Number(exactSymbol(left)));
    const combined = [...matches, ...textMatches].slice(0, limit);
    let references: SymbolReference[] = [];
    let referenceReasons: string[] = [];
    if (args.includeReferences === true && rawQuery.length > 0) {
      const tsEntries = index.manifest.files.filter((entry) => /\.(?:[cm]?[jt]sx?)$/i.test(entry.relativePath));
      const lossyBodies =
        index.trust.indexSource === "snapshot" &&
        tsEntries.some(
          (entry) => entry.inclusionMode === "preview" || entry.inclusionMode === "signatures"
        );
      const lossyReason =
        "TypeScript compiler pass skipped: the snapshot holds previewed or skeletonised bodies; " +
        "run snapshot_locate with live: true for compiler-resolved references";
      if (lossyBodies) {
        referenceReasons = [lossyReason];
        index.trust.coverage = "partial";
        index.trust.reasons = [...new Set([...index.trust.reasons, lossyReason])];
      } else if (tsEntries.length > DEFAULT_MAX_PROGRAM_FILES) {
        const reason =
          "TypeScript compiler pass skipped: " +
          tsEntries.length +
          " TS/JS files exceed the " +
          DEFAULT_MAX_PROGRAM_FILES +
          "-file cap; fell back to syntactic matches";
        referenceReasons = [reason];
        index.trust.coverage = "partial";
        index.trust.reasons = [...new Set([...index.trust.reasons, reason])];
      } else {
        const files = tsEntries
          .map((entry) => {
            const body = bodyFor(workspace, index, entry);
            return body === null ? null : { relativePath: entry.relativePath, content: body };
          })
          .filter((entry): entry is { relativePath: string; content: string } => entry !== null);
        const exact = combined.find(
          (entry) =>
            entry.matchedBy === "symbol" &&
            (pattern === null
              ? entry.detail?.toLowerCase() === needle
              : entry.detail === rawQuery)
        );
        const target = exact?.path;
        const workerResult = await analysisInWorker(
          {
            task: "ts-refs",
            options: {
              root: workspace.root,
              files,
              symbolName: rawQuery,
              ...(target === undefined ? {} : { targetPath: target }),
            },
          },
          cancellationSignal(context)
        );
        if (!workerResult.ok) return failure(workerResult.message);
        const result = workerResult.result as {
          references: SymbolReference[];
          reasons: string[];
          coverage: "complete" | "partial";
        };
        references = result.references;
        referenceReasons = result.reasons;
        if (result.coverage === "partial") {
          index.trust.coverage = "partial";
          index.trust.reasons = [...new Set([...index.trust.reasons, ...result.reasons])];
        }
      }
    }
    const lines = [
      combined.length === 0
        ? "No match in " + index.manifest.files.length + " indexed file(s)."
        : combined.length + " match(es) shown of " + (matches.length + textMatches.length) + " found.",
      ...combined.map((match) =>
        match.line === undefined
          ? "  - " + match.path + " [" + match.matchedBy + (match.detail === undefined ? "" : ": " + match.detail) + "]"
          : "  - " + match.path + ":" + match.line + "  " + (match.text ?? "")
      ),
      ...(references.length === 0 ? [] : ["", "References:", ...references.slice(0, 25).map((reference) => "  - " + reference.path + ":" + reference.line + " (" + reference.name + ")")]),
      ...(textCapReason === null ? [] : ["Note: " + textCapReason]),
      ...referenceReasons.slice(0, 3).map((reason) => "Note: " + reason),
    ];
    return {
      text: capResponseText(lines.join("\n")).text,
      structured: {
        total: matches.length + textMatches.length,
        matches: combined,
        ...(security.length === 0 ? {} : { security }),
        ...(references.length === 0 ? {} : { references }),
        trust: index.trust,
      } as unknown as JsonObject,
    };
  },
};

const readTool: ToolSpec = {
  name: "snapshot_read",
  title: "Read a redacted line window",
  description:
    "Return lines from one redacted file, served by the live index when available. Sensitive paths " +
    "are never readable, hidden instructions are removed, and one response is capped at 64 KiB. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Repository-relative path." },
      fromLine: { type: "integer", minimum: 1, default: 1 },
      lines: { type: "integer", minimum: 1, maximum: 2000, default: 200 },
      live: LIVE_PROPERTY,
      root: ROOT_PROPERTY,
      outDir: OUT_DIR_PROPERTY,
    },
    required: ["path"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      path: { type: "string" },
      part: { type: "string" },
      fromLine: { type: "integer" },
      returnedLines: { type: "integer" },
      totalLines: { type: "integer" },
      pageable: { type: "boolean" },
      security: { type: "array", items: { type: "object" } },
      trust: { type: "object" },
    },
  },
  annotations: READ_ONLY,
  async handler(args, context) {
    const prepared = await prepare(args, context, outDirOverride(args));
    if (!prepared.ok) return prepared.outcome;
    const workspace = prepared.workspace;
    if (typeof args.path !== "string") return failure('"path" must be a string.');
    const relativePath = toRelativePath(workspace.root, args.path);
    if (relativePath === null) return failure('"' + args.path + '" is outside ' + workspace.root + ".");
    if (isSensitivePath(relativePath)) {
      return failure(relativePath + " is a sensitive path and is never readable. Call snapshot_explain.");
    }
    let index: LoadedIndex;
    try {
      index = await loadIndex(workspace, args.live !== false);
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
    const caseFold = process.platform === "win32" || process.platform === "darwin";
    const matchesSkip = (recordPath: string): boolean =>
      caseFold ? recordPath.toLowerCase() === relativePath.toLowerCase() : recordPath === relativePath;
    const entry = entryFor(index.manifest, relativePath);
    if (entry === null) {
      const skipped = index.manifest.skipped.find((record) => matchesSkip(record.path));
      return failure(
        relativePath + " is not in the index" + (skipped === undefined ? "" : ": " + skipped.reason) +
          ". Call snapshot_explain to learn why."
      );
    }
    if (index.manifest.skipped.some((record) => matchesSkip(record.path) && record.reason === "sensitive-file")) {
      return failure(relativePath + " is a sensitive path and is never readable. Call snapshot_explain.");
    }
    const fromLine = typeof args.fromLine === "number" ? args.fromLine : 1;
    const lineCount = typeof args.lines === "number" ? args.lines : 200;
    if (!Number.isInteger(fromLine) || fromLine < 1) return failure('"fromLine" must be an integer of at least 1.');
    if (!Number.isInteger(lineCount) || lineCount < 1) return failure('"lines" must be an integer of at least 1.');
    if (partTooLargeFor(workspace, entry)) {
      return failure(entry.part + " is larger than the " + MAX_PART_READ_BYTES + "-byte read cap; narrow the snapshot or use snapshot_locate.");
    }
    let body = bodyFor(workspace, index, entry);
    if (body === null) {
      return failure(relativePath + " is recorded in " + entry.part + " but its body could not be read. Run snapshot_generate.");
    }
    const security: Array<{ path: string; kind: string; line: number; detail: string }> = [];
    const hidden = scanHiddenText(body);
    if (hidden.findings.length > 0) {
      body = hidden.text;
      for (const finding of hidden.findings) security.push({ path: entry.relativePath, ...finding });
      index.trust.reasons = [...new Set([...index.trust.reasons, security.length + " hidden instruction or invisible character(s) removed"])];
    }
    const window = windowText(body, fromLine, lineCount);
    // Reserve room for the header and footer before capping the body. Capping the body at the
    // full 64 KiB and then wrapping it in a header let the response cap cut trailing lines while
    // the structured result still claimed they were returned.
    const cappedText = capResultText(window.text, MAX_RESULT_BYTES - 1024);
    const bodyLines = cappedText.text.length === 0 ? 0 : cappedText.text.split("\n").length;
    const header = [
      relativePath + " — " + entry.part + ", " + entry.layer + "/" + entry.kind + ", " + entry.language,
      window.totalLines === 0
        ? "This file is empty."
        : window.pastEnd
          ? "This file has " + window.totalLines + " line(s); fromLine=" + window.fromLine + " is past its end."
          : "Lines " + window.fromLine + "–" + (window.fromLine + bodyLines - 1) + " of " + window.totalLines + ".",
      ...(index.trust.indexSource === "snapshot" && entry.inclusionMode === "preview"
        ? ["Bounded preview: the snapshot holds this file's head and tail only."]
        : []),
      ...(cappedText.clipped
        ? ["Truncated: a line is longer than one result can carry, so this page may end mid-line."]
        : []),
    ];
    const text = [...header, "", cappedText.text];
    // A byte-clipped line has no line to page to: `fromLine = window.fromLine + bodyLines`
    // jumps over the bytes the cap removed. Only a whole-line window can be continued.
    if (!cappedText.clipped && window.truncated) {
      text.push("", "Truncated. Call snapshot_read with fromLine=" + (window.fromLine + bodyLines) + " for the rest.");
    }
    const response = capResponseText(text.join("\n"));
    const clipped = cappedText.clipped || response.clipped;
    // When the response cap fires after the body cap, count the body lines that actually survived
    // the header prefix instead of reporting the pre-wrap body count.
    const headerPrefix = header.join("\n") + "\n\n";
    const delivered = response.text.startsWith(headerPrefix)
      ? response.text.slice(headerPrefix.length)
      : "";
    const returnedLines = response.clipped
      ? delivered.length === 0
        ? 0
        : delivered.split("\n").length
      : bodyLines;
    return {
      text: response.text,
      structured: {
        path: entry.relativePath,
        part: entry.part,
        fromLine: window.fromLine,
        returnedLines,
        totalLines: window.totalLines,
        ...(!clipped && window.truncated
          ? { nextFromLine: window.fromLine + returnedLines }
          : {}),
        truncated: window.truncated || clipped,
        pageable: !clipped,
        security,
        trust: index.trust,
      } as unknown as JsonObject,
    };
  },
};

const validateTool: ToolSpec = {
  name: "snapshot_validate",
  title: "Validate or audit the snapshot",
  description:
    "Check whether a snapshot exists, whether it still matches the repository, or run a deeper " +
    "secret and integrity audit. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["status", "drift", "audit"], default: "drift" },
      deep: { type: "boolean", description: "With audit, replay every full body." },
      maxScanBytes: { type: "integer", minimum: 1, description: "Cap the audit text scan." },
      // `snapshot_generate` accepts every option below, and each one enters `configDigest`.
      // A validator that did not accept them reported permanent drift for a snapshot the same
      // server had just written.
      maxPartBytes: { type: ["string", "number"], description: 'Byte budget per part, for example 307200 or "300k".' },
      maxPartTokens: { type: ["string", "number"], description: 'Token budget per part, for example 32000 or "32k".' },
      skeleton: { type: "boolean", description: "Signature-compress JS/TS bodies." },
      sarif: { type: "boolean", description: "Accepted for digest parity; snapshot_validate writes no files." },
      stripComments: { type: "boolean", description: "Remove comments from JS/TS bodies." },
      removeEmptyLines: { type: "boolean", description: "Drop blank lines from bodies." },
      pack: { type: "string", enum: ["single", "xml", "json"], description: "Accepted for digest parity; snapshot_validate writes no files." },
      includeDiffs: { type: "boolean", description: "Accepted for digest parity; snapshot_validate writes no files." },
      includeLogs: { type: "integer", minimum: 1, maximum: 500, description: "Accepted for digest parity; snapshot_validate writes no files." },
      tokenTree: { type: "boolean", description: "Accepted for digest parity; snapshot_validate writes no files." },
      root: ROOT_PROPERTY,
      outDir: OUT_DIR_PROPERTY,
      ...SCOPE_PROPERTIES,
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      present: { type: "boolean" },
      current: { type: "boolean" },
      files: { type: "integer" },
      parts: { type: "integer" },
    },
  },
  annotations: READ_ONLY,
  async handler(args, context) {
    const prepared = await prepare(args, context, workspaceOverrides(args));
    if (!prepared.ok) return prepared.outcome;
    const workspace = prepared.workspace;
    if (args.mode !== undefined && args.mode !== "status" && args.mode !== "drift" && args.mode !== "audit") {
      return failure('"mode" must be one of "status", "drift" or "audit".');
    }
    const mode = args.mode === "status" || args.mode === "audit" ? args.mode : "drift";
    const read = readManifest(workspace);
    if (!read.ok) {
      if (!read.missing || mode === "audit") return failure(read.message);
      return {
        text: "No snapshot manifest is present. Run snapshot_generate to create one.",
        structured: {
          present: false,
          current: false,
          files: 0,
          parts: 0,
          missing: read.missing,
        },
      };
    }
    if (mode === "status") {
      return {
        text:
          read.manifest.counts.totalFiles + " file(s) in " + read.manifest.counts.partsCount +
          " part(s); fingerprint " + read.manifest.fingerprint.slice(0, 12) + ".",
        structured: {
          present: true,
          files: read.manifest.counts.totalFiles,
          parts: read.manifest.counts.partsCount,
          fingerprint: read.manifest.fingerprint,
          generatedAt: read.manifest.generatedAt,
          layers: read.manifest.layers,
          kinds: read.manifest.kinds,
        } as unknown as JsonObject,
      };
    }
    if (mode === "audit") {
      const analysis = await analysisInWorker(
        {
          task: "health",
          options: {
            snapshotDir: path.resolve(workspace.root, workspace.config.outDir),
            repoDir: workspace.root,
            // Only the project's own rules: `auditSnapshot` adds the built-in set itself for the
            // section scan. Passing all 32 here re-scans every raw part under its Markdown path,
            // where an unquoted TypeScript expression looks like an unmasked credential.
            ...((workspace.config.customSecretRules ?? []).length === 0
              ? {}
              : { secretRules: workspace.config.customSecretRules }),
            deep: args.deep === true,
            ...(typeof args.maxScanBytes === "number" ? { maxScanBytes: args.maxScanBytes } : {}),
          },
        },
        cancellationSignal(context)
      );
      if (!analysis.ok) return failure(analysis.message);
      const report = analysis.result as ReturnType<typeof auditSnapshot>;
      const failed = report.checks.filter((check) => check.status === "fail");
      const warned = report.checks.filter((check) => check.status === "warn");
      return {
        text: [
          "Audit score: " + report.score + "/100 (" + report.counts.pass + " pass, " + report.counts.warn + " warn, " + report.counts.fail + " fail).",
          ...failed.slice(0, 8).map((check) => "  FAIL " + check.id + ": " + check.detail),
          ...warned.slice(0, 8).map((check) => "  WARN " + check.id + ": " + check.detail),
        ].join("\n"),
        isError: failed.length > 0 ? true : undefined,
        structured: {
          score: report.score,
          counts: report.counts,
          checks: report.checks,
          present: true,
        } as unknown as JsonObject,
      };
    }
    const analysis = await analysisInWorker(
      {
        task: "validate-workspace",
        root: workspace.root,
        sourceConfig: workspace.sourceConfig,
        cliOptions: workspace.cliOptions,
      },
      cancellationSignal(context)
    );
    if (!analysis.ok) return failure(analysis.message);
    const result = analysis.result as ValidationResult;
    const lines = [result.valid ? "The snapshot matches the repository." : "The snapshot is out of date."];
    if (!result.valid) {
      const observations: Array<[string, number]> = [
        ["file(s) changed on disk", result.drift.hashMismatches.length],
        ["file(s) added since the snapshot", result.drift.missingInSnapshot.length],
        ["file(s) gone since the snapshot", result.drift.missingOnDisk.length],
        ["part file(s) damaged or missing", result.drift.partIssues.length],
        ["file(s) that could not be read", result.drift.unreadable.length],
        ["setting(s) changed since the snapshot", result.drift.configMismatches.length],
        ["internal count(s) disagreeing", result.drift.totalsMismatches.length],
      ];
      for (const [label, count] of observations) if (count > 0) lines.push("  - " + count + " " + label);
      for (const error of result.errors.slice(0, 5)) lines.push("  - " + error);
      if (result.errors.length > 5) {
        lines.push("  … and " + (result.errors.length - 5) + " more error(s); see structured errors.");
      }
      lines.push("Run snapshot_generate to refresh it.");
    }
    for (const warning of result.warnings.slice(0, 5)) lines.push("Note: " + warning);
    if (result.warnings.length > 5) {
      lines.push("… and " + (result.warnings.length - 5) + " more warning(s); see structured warnings.");
    }
    return {
      text: lines.join("\n"),
      structured: {
        present: result.manifestPresent,
        current: result.valid,
        files: read.manifest.counts.totalFiles,
        parts: read.manifest.counts.partsCount,
        drift: summarizeDrift(result.drift),
        errors: result.errors.slice(0, 10),
        errorsTotal: result.errors.length,
        warnings: result.warnings.slice(0, 10),
        warningsTotal: result.warnings.length,
      } as unknown as JsonObject,
    };
  },
};

const explainTool: ToolSpec = {
  name: "snapshot_explain",
  title: "Explain one path",
  description:
    "Explain how the snapshot treats one path: its layer, kind, language and part, or the exact " +
    "reason it is excluded. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Repository-relative path. Directories are explained as a whole." },
      root: ROOT_PROPERTY,
      outDir: OUT_DIR_PROPERTY,
      ...SCOPE_PROPERTIES,
    },
    required: ["path"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: { path: { type: "string" }, included: { type: "boolean" }, reason: { type: "string" } },
  },
  annotations: READ_ONLY,
  async handler(args, context) {
    const prepared = await prepare(args, context, workspaceOverrides(args));
    if (!prepared.ok) return prepared.outcome;
    const workspace = prepared.workspace;
    if (typeof args.path !== "string") return failure('"path" must be a string.');
    const relativePath = toRelativePath(workspace.root, args.path);
    if (relativePath === null) return failure('"' + args.path + '" is outside ' + workspace.root + ".");
    const analysis = await analysisInWorker(
      {
        task: "explain",
        root: workspace.root,
        sourceConfig: workspace.sourceConfig,
        cliOptions: workspace.cliOptions,
        path: relativePath,
      },
      cancellationSignal(context)
    );
    if (!analysis.ok) return failure(analysis.message);
    const result = analysis.result as ExplainResult;
    return {
      text: renderExplainText(result),
      structured: {
        path: result.path,
        included: result.included,
        ...(result.reason === undefined ? {} : { reason: result.reason }),
        ...(result.detail === undefined ? {} : { detail: result.detail }),
        ...(result.layer === undefined ? {} : { layer: result.layer }),
        ...(result.kind === undefined ? {} : { kind: result.kind }),
        ...(result.language === undefined ? {} : { language: result.language }),
        ...(result.part === undefined ? {} : { part: result.part }),
        ...(result.inclusionMode === undefined ? {} : { inclusion: result.inclusionMode }),
        ...(typeof result.lines === "number" ? { lines: result.lines } : {}),
        ...(typeof result.bytes === "number" ? { bytes: result.bytes } : {}),
        ...(typeof result.secretCount === "number" ? { secretCount: result.secretCount } : {}),
      } as unknown as JsonObject,
    };
  },
};

const generateTool: ToolSpec = {
  name: "snapshot_generate",
  title: "Generate or refresh the snapshot",
  description:
    "Write the snapshot to disk, or preview it with dryRun. This is the only writable tool.",
  inputSchema: {
    type: "object",
    properties: {
      root: ROOT_PROPERTY,
      outDir: OUT_DIR_PROPERTY,
      dryRun: { type: "boolean", description: "Compute the manifest without writing anything." },
      maxPartBytes: { type: ["string", "number"], description: 'Byte budget per part, for example 307200 or "300k".' },
      includeDiffs: { type: "boolean", description: "Also write reports/diff.md." },
      includeLogs: { type: "integer", minimum: 1, maximum: 500, description: "Also write reports/log.md." },
      tokenTree: { type: "boolean", description: "Also write reports/tokens.md." },
      stripComments: { type: "boolean", description: "Remove comments from JS/TS bodies." },
      removeEmptyLines: { type: "boolean", description: "Drop blank lines from bodies." },
      pack: { type: "string", enum: ["single", "xml", "json"], description: "Write one full-repository file." },
      slice: { type: "string", maxLength: 500, description: "Narrow to the planner's answer for a question." },
      sliceTokens: { type: "integer", minimum: 500, description: "Token budget for slice." },
      budgetTokens: { type: "integer", minimum: 500, description: "Fit the snapshot into this token budget." },
      ...SCOPE_PROPERTIES,
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      fingerprint: { type: "string" },
      files: { type: "integer" },
      skipped: { type: "integer" },
      parts: { type: "integer" },
      emittedBytes: { type: "integer" },
      validationStatus: { type: "string", enum: ["passed", "failed"] },
    },
  },
  annotations: WRITES,
  async handler(args, context) {
    const controller = new AbortController();
    context.onCancel?.(() => controller.abort());
    const prepared = await prepare(args, context, workspaceOverrides(args));
    if (!prepared.ok) return prepared.outcome;
    const workspace = prepared.workspace;
    const dryRun = args.dryRun === true;
    context.notify?.({ message: dryRun ? "previewing" : "generating", progress: 1, total: 2 });
    const reportOptions = {
      ...(typeof args.includeDiffs === "boolean" ? { includeDiffs: args.includeDiffs } : {}),
      ...(typeof args.includeLogs === "number" ? { includeLogs: args.includeLogs } : {}),
      ...(typeof args.tokenTree === "boolean" ? { tokenTree: args.tokenTree } : {}),
      ...(typeof args.stripComments === "boolean" ? { stripComments: args.stripComments } : {}),
      ...(typeof args.removeEmptyLines === "boolean" ? { removeEmptyLines: args.removeEmptyLines } : {}),
      ...(typeof args.pack === "string" ? { pack: args.pack as "single" | "xml" | "json" } : {}),
      ...(Array.isArray(args.only) ? { only: args.only.filter((value) => typeof value === "string") } : {}),
      ...(Array.isArray(args.ignore) ? { ignore: args.ignore.filter((value) => typeof value === "string") } : {}),
    };
    if (typeof args.slice === "string" && typeof args.budgetTokens === "number") {
      return failure("slice and budgetTokens both narrow the selection; pass one.");
    }
    const narrow = {
      ...(typeof args.slice === "string"
        ? { slice: { question: args.slice, ...(typeof args.sliceTokens === "number" ? { maxTokens: args.sliceTokens } : {}) } }
        : {}),
      ...(typeof args.budgetTokens === "number" ? { budgetTokens: args.budgetTokens } : {}),
    };
    let lockRoots: [string, string];
    try {
      const safe = resolveSafeOutputDirs(workspace.config);
      lockRoots = [safe.outDir, safe.tmpDir];
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
    const result = await generateInWorker(
      workspace.root,
      { ...workspace.cliOptions, ...reportOptions },
      {
        dryRun,
        signal: controller.signal,
        narrow,
        runId: randomUUID(),
        lockRoots,
        config: workspace.sourceConfig,
        configLoaded: true,
        noConfig: workspace.cliOptions.noConfig === true,
      }
    );
    if (!result.ok) return failure(result.message);
    context.notify?.({ message: dryRun ? "preview ready" : "writing the snapshot", progress: 2, total: 2 });
    const summary = result.summary;
    if (!dryRun) forgetManifest(manifestPathFor(workspace));
    const validationFailed = summary.validationStatus === "failed";
    const written = relativeFor(workspace, path.resolve(workspace.root, workspace.config.outDir));
    const lines = dryRun
      ? [
          "Dry run — nothing was written.",
          "Would include " + summary.totalFiles + " file(s) in " + summary.partsCount + " part(s).",
          "Would skip " + summary.skippedCount + " file(s).",
          ...summary.skipReasons.slice(0, 5).map((entry) => "  - " + entry.reason + " (" + entry.count + ")"),
        ]
      : [
          "Wrote " + written + "/",
          "Files: " + summary.totalFiles + " included, " + summary.skippedCount + " skipped, " + plural(summary.partsCount, "part"),
          "Parts: " + summary.parts.map((part) => part.filename + " (" + formatBytes(part.byteSize) + ")").join(", "),
          "Fingerprint: " + summary.fingerprint,
        ];
    if (summary.warnings.length > 0) {
      lines.push("Warnings (" + summary.warnings.length + "):");
      for (const warning of summary.warnings.slice(0, 5)) lines.push("  - " + warning);
    }
    if (validationFailed) {
      lines.push("Validation failed (" + summary.validationErrors.length + " error(s)).");
      for (const error of summary.validationErrors.slice(0, 5)) lines.push("  - " + error);
    }
    return {
      text: lines.join("\n"),
      isError: validationFailed ? true : undefined,
      structured: {
        fingerprint: summary.fingerprint,
        files: summary.totalFiles,
        skipped: summary.skippedCount,
        parts: summary.partsCount,
        emittedBytes: summary.totalContentBytes,
        sourceBytes: summary.totalSizeBytes,
        maxPartBytes: workspace.config.maxPartBytes,
        preset: summary.preset,
        skipReasons: summary.skipReasons,
        warnings: summary.warnings.slice(0, 5),
        outDir: written,
        dryRun,
        partFiles: summary.parts.map((part) => part.filename),
        warningCount: summary.warnings.length,
        validationStatus: summary.validationStatus,
        validationErrors: summary.validationErrors.slice(0, 10),
      } as unknown as JsonObject,
    };
  },
};

const TOOL_COSTS: Record<string, ToolCost> = {
  snapshot_impact: "medium",
  snapshot_context: "medium",
  snapshot_locate: "cheap",
  snapshot_read: "medium",
  snapshot_validate: "cheap",
  snapshot_explain: "expensive",
  snapshot_generate: "expensive",
};

const TOOL_SPECS: ToolSpec[] = [
  impactTool,
  contextTool,
  locateTool,
  readTool,
  validateTool,
  explainTool,
  generateTool,
];

export function buildTools(): McpTool[] {
  return TOOL_SPECS.map((tool) => ({ ...tool, cost: TOOL_COSTS[tool.name] ?? "medium" }));
}
