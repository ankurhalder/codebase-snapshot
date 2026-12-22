import * as fs from "node:fs";
import * as path from "node:path";
import { resolveChangedScope, resolveDiffChangedLines } from "./scanner/changed.js";
import {
  buildImportResolver,
  resolveSpecifier,
  resolveSpecifierDetailed,
  tsconfigFromWorkspace,
  workspaceResolutionFor,
} from "./scanner/dependents.js";
import type { ImportResolver } from "./scanner/dependents.js";
import type { SymbolReference } from "./ast/ts-program.js";
import { findSecretInPath } from "./scanner/files.js";
import { escapeControls } from "./terminal.js";
import type {
  EdgeProvenance,
  FileEntry,
  ImportBinding,
  Manifest,
  ReExportBinding,
  SourceSummary,
  TrustEnvelope,
} from "./types.js";

export type ImpactBaseKind = "diff" | "paths";
export type ImpactLevel =
  | "direct-symbol"
  | "file-import"
  | "type-only"
  | "reexport"
  | "namespace-or-cjs";

export interface ImpactBase {
  kind: ImpactBaseKind;
  value: string;
}

export interface ImpactChangeRequest {
  diff?: string;
  paths?: readonly string[];
}

export interface ImpactChanges {
  base: ImpactBase;
  paths: string[];
  detail: string;
}

export interface ImpactChangedFile {
  path: string;
  inSnapshot: boolean;
  deleted: boolean;
  reason?: string;
}

export interface ImpactAffectedFile {
  path: string;
  distance: number;
  via: string;
  specifier: string;
  confidence?: EdgeProvenance;
  impactKind?: ImpactLevel;
  matchedSymbols?: string[];
}

export interface ImpactTestFile {
  path: string;
  covers: string[];
  reason: "imports-changed" | "imports-affected";
}

export interface ImpactUnresolvedImport {
  path: string;
  specifier: string;
}

export interface ImpactRoute {
  path: string;
  methods: string[];
}

export interface ImpactReport {
  schemaVersion: 1;
  base: ImpactBase;
  snapshot: {
    manifest: string;
    fingerprint: string;
    generatedAt: string;
    git: { commit: string; isDirty: boolean };
  };
  changed: ImpactChangedFile[];
  affected: ImpactAffectedFile[];
  tests: ImpactTestFile[];
  unresolved: ImpactUnresolvedImport[];
  routesAffected?: ImpactRoute[];
  prunedByBarrel?: number;
  cycles?: string[][];
  imports?: Record<string, string[]>;
  precise?: {
    references: SymbolReference[];
    coverage: "complete" | "partial";
    reasons: string[];
  };
  trust: TrustEnvelope;
  truncated: boolean;
  limits: { depth: number; maxResults: number; affected: number };
  warnings: string[];
}

export interface ImpactInput {
  manifest: Manifest;
  cwd: string;
  changes: ImpactChanges;
  manifestPath?: string;
  depth?: number;
  maxResults?: number;
  symbols?: readonly string[];
  changedLines?: ReadonlyMap<string, Array<[number, number]>>;
  includeImports?: boolean;
  includeCycles?: boolean;
  trust?: TrustEnvelope;
}

function normalizeRequestedPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("--paths contains an empty path.");
  }
  const normalized = trimmed.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (
    normalized.length === 0 ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.split("/").includes("..")
  ) {
    throw new Error(
      "--paths accepts repository-relative paths only; \"" +
        trimmed +
        "\" is absolute or escapes the repository."
    );
  }
  return normalized;
}

export function resolveImpactChanges(cwd: string, request: ImpactChangeRequest): ImpactChanges {
  if (request.diff !== undefined && request.paths !== undefined) {
    throw new Error("impact accepts either --diff <ref> or --paths <path,...>, not both.");
  }
  if (request.diff !== undefined) {
    const ref = request.diff.trim();
    if (ref.length === 0) throw new Error("--diff requires a git ref.");
    const scope = resolveChangedScope(cwd, { changedSince: ref });
    return {
      base: { kind: "diff", value: ref },
      paths: [...scope.paths].sort((left, right) => left.localeCompare(right)),
      detail: scope.detail,
    };
  }
  if (request.paths !== undefined) {
    const paths = [...new Set(request.paths.map(normalizeRequestedPath))].sort((left, right) =>
      left.localeCompare(right)
    );
    if (paths.length === 0) throw new Error("--paths requires at least one path.");
    return { base: { kind: "paths", value: "explicit" }, paths, detail: "explicit paths" };
  }
  throw new Error("impact needs --diff <ref> or --paths <path,...>.");
}

function isTestPath(filePath: string): boolean {
  const base = filePath.slice(filePath.lastIndexOf("/") + 1);
  return (
    // Jest/Vitest/Mocha and their Ruby equivalents.
    /\.(?:test|spec)\.[a-z0-9]+$/i.test(base) ||
    // Python: test_auth.py, auth_test.py, auth_tests.py.
    /^test_.*\.py$/i.test(base) ||
    /_tests?\.py$/i.test(base) ||
    // Go and Rust put the suffix before the extension.
    /_test\.(?:go|rs|exs?)$/i.test(base) ||
    // Ruby spec files.
    /_spec\.rb$/i.test(base) ||
    // JUnit/NUnit/XCTest/PHPUnit class names.
    /(?:Test|Tests)\.(?:java|kt|cs|swift|php)$/.test(base)
  );
}

function isTestSupportPath(filePath: string): boolean {
  return !isTestPath(filePath) && /(^|\/)(tests?|__tests__|spec)\//.test(filePath);
}

function summaryOf(file: FileEntry | undefined): SourceSummary | null {
  if (file === undefined || file.summary === undefined) return null;
  const record = file.summary as unknown as Record<string, unknown>;
  if (!Array.isArray(record.imports) || !Array.isArray(record.exports)) return null;
  return file.summary as SourceSummary;
}

function internalSpecifier(specifier: string, resolver: ImportResolver): boolean {
  if (specifier.startsWith(".") || specifier.startsWith("#") || specifier.startsWith("/")) {
    return true;
  }
  for (const entry of resolver.workspace?.packages ?? []) {
    if (entry.name !== undefined && (specifier === entry.name || specifier.startsWith(entry.name + "/"))) {
      return true;
    }
  }
  for (const entry of resolver.workspace?.configs ?? []) {
    for (const rule of entry.paths) {
      const star = rule.pattern.indexOf("*");
      if (star === -1) {
        if (specifier === rule.pattern) return true;
        continue;
      }
      const prefix = rule.pattern.slice(0, star);
      const suffix = rule.pattern.slice(star + 1);
      if (
        specifier.length >= prefix.length + suffix.length &&
        specifier.startsWith(prefix) &&
        specifier.endsWith(suffix)
      ) {
        return true;
      }
    }
  }
  const config = resolver.tsconfig;
  if (config === null) return false;
  for (const rule of config.paths) {
    const star = rule.pattern.indexOf("*");
    if (star === -1) {
      if (specifier === rule.pattern) return true;
      continue;
    }
    const prefix = rule.pattern.slice(0, star);
    const suffix = rule.pattern.slice(star + 1);
    if (
      specifier.length >= prefix.length + suffix.length &&
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix)
    ) {
      return true;
    }
  }
  return config.baseUrl !== null && (specifier === config.baseUrl || specifier.startsWith(config.baseUrl + "/"));
}

function manifestLabel(cwd: string, manifestPath: string | undefined): string {
  if (manifestPath === undefined) return "manifest.json";
  const relative = path.relative(cwd, manifestPath).replace(/\\/g, "/");
  if (relative.length === 0) return "manifest.json";
  if (relative.startsWith("../") || path.isAbsolute(relative)) return path.basename(manifestPath);
  return relative;
}

function isPureBarrel(summary: SourceSummary, file: FileEntry): boolean {
  if (summary.parseErrors !== undefined && summary.parseErrors > 0) return false;
  if (summary.declarationSpansOmitted === true) return false;
  const declarations = [
    summary.functions,
    summary.classes,
    summary.interfaces,
    summary.types,
    summary.enums,
    summary.variables,
    summary.reactComponents,
    summary.hooks,
    summary.routeHandlers,
  ];
  if (declarations.some((items) => items.length > 0)) return false;
  const spans = summary.declarationSpans ?? [];
  if (spans.some((span) => span.kind !== "export")) return false;
  if (file.inclusionMode !== "full") return false;
  if ((summary.importBindings?.length ?? 0) > 0 && (summary.reExportBindings?.length ?? 0) === 0) {
    return false;
  }
  return (summary.reExportBindings?.length ?? 0) > 0 || spans.length > 0;
}

interface EdgeMatch {
  fired: true;
  kind: ImpactLevel;
  next: Set<string>;
  matched: string[];
  typeOnly: boolean;
}

function matchingImportBindings(
  summary: SourceSummary,
  specifier: string
): ImportBinding[] {
  return (summary.importBindings ?? []).filter((binding) => binding.specifier === specifier);
}

function matchingReExports(
  summary: SourceSummary,
  specifier: string
): ReExportBinding[] {
  return (summary.reExportBindings ?? []).filter((binding) => binding.specifier === specifier);
}

function matchEdge(
  fromSummary: SourceSummary | null,
  fromFile: FileEntry,
  specifier: string,
  incoming: ReadonlySet<string>
): EdgeMatch | null {
  if (incoming.has("*")) {
    if (fromSummary !== null) {
      // `incoming` is `*` whenever the caller changed a whole file, a file was deleted, or the
      // edit fell outside a declaration span. That says nothing about *how* this file consumes
      // the edge: a file whose only import is `import type` is a type-level dependent, and
      // calling it a runtime `file-import` invented callers that cannot break at runtime.
      const imports = matchingImportBindings(fromSummary, specifier);
      const reExports = matchingReExports(fromSummary, specifier);
      if (imports.length > 0 && reExports.length === 0 && imports.every((binding) => binding.typeOnly)) {
        const names = new Set<string>();
        for (const binding of imports) for (const name of binding.importedNames) names.add(name);
        return {
          fired: true,
          kind: "type-only",
          next: names,
          matched: [...names].sort((left, right) => left.localeCompare(right)),
          typeOnly: true,
        };
      }
      const named = reExports.filter(
        (binding) => binding.kind !== "star" && binding.kind !== "namespace"
      );
      // Narrow a wildcard seed to named re-exports only when that is *all* the module does with
      // the edge. A file that also has `export * from "./a"` or a runtime `import { bar } from
      // "./a"` keeps using the module it re-exports from; narrowing to the named symbols dropped
      // those callers while still claiming complete coverage.
      const onlyNamedReExports = reExports.every((binding) => binding.kind === "named");
      if (named.length > 0 && imports.length === 0 && onlyNamedReExports) {
        const next = new Set<string>();
        for (const binding of named) {
          for (const entry of binding.entries ?? []) next.add(entry.exported);
        }
        if (next.size > 0) {
          const typeOnly = named.every((binding) => binding.typeOnly);
          return {
            fired: true,
            kind: typeOnly ? "type-only" : "reexport",
            next,
            matched: [...next].sort((left, right) => left.localeCompare(right)),
            typeOnly,
          };
        }
      }
    }
    return {
      fired: true,
      kind: "file-import",
      next: new Set(["*"]),
      matched: ["*"],
      typeOnly: false,
    };
  }
  if (fromSummary === null) {
    return {
      fired: true,
      kind: "file-import",
      next: new Set(["*"]),
      matched: ["*"],
      typeOnly: false,
    };
  }
  const imports = matchingImportBindings(fromSummary, specifier);
  const reExports = matchingReExports(fromSummary, specifier);
  if (imports.length === 0 && reExports.length === 0) {
    return {
      fired: true,
      kind: "file-import",
      next: new Set(["*"]),
      matched: ["*"],
      typeOnly: false,
    };
  }

  const matched = new Set<string>();
  let direct = false;
  let directTypeOnly = true;
  for (const binding of imports) {
    for (const name of binding.importedNames) {
      if (name === "*" || incoming.has(name)) {
        matched.add(name);
        direct = true;
        if (!binding.typeOnly) directTypeOnly = false;
      }
    }
  }

  const reexported = new Set<string>();
  let reexportedTypeOnly = true;
  let reexportedAny = false;
  for (const binding of reExports) {
    if (binding.kind === "star") {
      reexportedAny = true;
      for (const name of incoming) reexported.add(name);
      if (!binding.typeOnly) reexportedTypeOnly = false;
      continue;
    }
    if (binding.kind === "namespace") {
      reexportedAny = true;
      if (binding.alias !== undefined) reexported.add(binding.alias);
      if (!binding.typeOnly) reexportedTypeOnly = false;
      continue;
    }
    for (const entry of binding.entries ?? []) {
      if (!incoming.has(entry.imported)) continue;
      reexportedAny = true;
      reexported.add(entry.exported);
      matched.add(entry.exported);
      if (!(binding.typeOnly || entry.typeOnly === true)) reexportedTypeOnly = false;
    }
  }

  if (!direct && !reexportedAny) return null;
  const pure = isPureBarrel(fromSummary, fromFile);
  const next = new Set<string>();
  if (direct) {
    if (pure) for (const name of incoming) next.add(name);
    else next.add("*");
  }
  if (reexportedAny) for (const name of reexported) next.add(name);
  if (next.size === 0) for (const name of incoming) next.add(name);
  const kind: ImpactLevel = direct
    ? directTypeOnly
      ? "type-only"
      : "direct-symbol"
    : reexportedTypeOnly
      ? "type-only"
      : "reexport";
  return {
    fired: true,
    kind,
    next,
    matched: [...matched].sort((left, right) => left.localeCompare(right)),
    typeOnly: kind === "type-only",
  };
}

function seedSymbols(
  input: ImpactInput,
  entry: ImpactChangedFile,
  file: FileEntry | undefined,
  intervals: readonly [number, number][] | undefined
): Set<string> {
  const explicit = input.symbols?.filter((symbol) => symbol.length > 0) ?? [];
  if (explicit.length > 0) return new Set(explicit);
  if (entry.deleted) return new Set(["*"]);
  if (intervals === undefined || intervals.length === 0) return new Set(["*"]);
  const summary = summaryOf(file);
  if (summary === null) return new Set(["*"]);
  if (summary.declarationSpansOmitted === true) return new Set(["*"]);
  const spans = (summary.declarationSpans ?? []).filter((span) => span.exported);
  if (spans.length === 0) return new Set(["*"]);
  const symbols = new Set<string>();
  for (const [start, end] of intervals) {
    let any = false;
    for (const span of spans) {
      if (span.startLine <= end && span.endLine >= start) {
        symbols.add(span.name);
        any = true;
      }
    }
    if (!any) return new Set(["*"]);
  }
  return symbols.size === 0 ? new Set(["*"]) : symbols;
}

function routeList(manifest: Manifest, impacted: ReadonlySet<string>): ImpactRoute[] {
  return manifest.indexes.routes
    .filter((route) => impacted.has(route.path))
    .map((route) => ({ path: route.path, methods: [...route.methods].sort((a, b) => a.localeCompare(b)) }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

function outgoingImports(
  paths: readonly string[],
  byFileImports: ReadonlyMap<string, readonly string[]>,
  resolver: ImportResolver
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const relativePath of paths) {
    const targets = new Set<string>();
    for (const specifier of byFileImports.get(relativePath) ?? []) {
      const target = resolveSpecifier(relativePath, specifier, resolver);
      if (target !== null) targets.add(target);
    }
    result[relativePath] = [...targets].sort((left, right) => left.localeCompare(right));
  }
  return result;
}

function findCycles(
  paths: readonly string[],
  adjacency: ReadonlyMap<string, readonly string[]>
): string[][] {
  const allowed = new Set(paths);
  const visited = new Set<string>();
  const order: string[] = [];
  for (const start of [...paths].sort((a, b) => a.localeCompare(b))) {
    if (visited.has(start)) continue;
    visited.add(start);
    const stack: Array<{ node: string; index: number }> = [{ node: start, index: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const neighbours = (adjacency.get(frame.node) ?? []).filter((node) => allowed.has(node));
      if (frame.index < neighbours.length) {
        const next = neighbours[frame.index];
        frame.index += 1;
        if (!visited.has(next)) {
          visited.add(next);
          stack.push({ node: next, index: 0 });
        }
      } else {
        order.push(frame.node);
        stack.pop();
      }
    }
  }
  const reverse = new Map<string, string[]>();
  for (const node of paths) reverse.set(node, []);
  for (const [from, targets] of adjacency) {
    if (!allowed.has(from)) continue;
    for (const target of targets) {
      if (!allowed.has(target)) continue;
      const list = reverse.get(target);
      if (list !== undefined) list.push(from);
    }
  }
  const assigned = new Set<string>();
  const components: string[][] = [];
  for (const start of [...order].reverse()) {
    if (assigned.has(start)) continue;
    const component: string[] = [];
    const stack = [start];
    assigned.add(start);
    while (stack.length > 0) {
      const node = stack.pop() as string;
      component.push(node);
      for (const previous of reverse.get(node) ?? []) {
        if (assigned.has(previous)) continue;
        assigned.add(previous);
        stack.push(previous);
      }
    }
    if (component.length > 1) components.push(component.sort((a, b) => a.localeCompare(b)));
    else if ((adjacency.get(start) ?? []).includes(start)) components.push([start]);
  }
  components.sort((left, right) => left.join("\0").localeCompare(right.join("\0")));
  return components;
}

export function computeImpact(input: ImpactInput): ImpactReport {
  const depth = Math.max(1, Math.min(8, Math.floor(input.depth ?? 3)));
  const maxResults = Math.max(1, Math.min(1000, Math.floor(input.maxResults ?? 200)));
  const manifest = input.manifest;
  const filesByPath = new Map(manifest.files.map((file) => [file.relativePath, file]));
  const filesByFoldedPath = new Map(
    manifest.files.map((file) => [file.relativePath.toLowerCase(), file.relativePath])
  );
  const skippedByPath = new Map(manifest.skipped.map((skip) => [skip.path, skip]));

  const changed: ImpactChangedFile[] = input.changes.paths.map((changedPath) => {
    const deleted = !fs.existsSync(path.resolve(input.cwd, changedPath));
    const direct = filesByPath.get(changedPath);
    if (direct !== undefined) return { path: direct.relativePath, inSnapshot: true, deleted };
    const folded = filesByFoldedPath.get(changedPath.toLowerCase());
    if (folded !== undefined) return { path: folded, inSnapshot: true, deleted };
    const skipped = skippedByPath.get(changedPath) ?? skippedByPath.get(changedPath.toLowerCase());
    if (skipped !== undefined) {
      return {
        path: changedPath,
        inSnapshot: false,
        deleted,
        reason: "skipped: " + skipped.reason + (skipped.detail === undefined ? "" : " (" + skipped.detail + ")"),
      };
    }
    return {
      path: changedPath,
      inSnapshot: false,
      deleted,
      reason: deleted
        ? "not in the snapshot (deleted from the working tree)"
        : "not in the snapshot (excluded or outside the scan scope)",
    };
  });

  const changedPaths = changed.map((entry) => entry.path);
  const changedSet = new Set(changedPaths);
  const workspace = workspaceResolutionFor(input.cwd, manifest.files);
  const resolver = buildImportResolver(manifest.files, {
    tsconfig: tsconfigFromWorkspace(workspace),
    workspace,
    extraPaths: changed.filter((entry) => !entry.inSnapshot).map((entry) => entry.path),
  });

  const byFileImports = new Map<string, string[]>();
  const importers = new Map<string, Array<{ from: string; specifier: string; provenance: EdgeProvenance }>>();
  const unresolvedAll: ImpactUnresolvedImport[] = [];
  for (const entry of manifest.indexes.imports.byFile) {
    byFileImports.set(entry.path, entry.imports);
    for (const specifier of entry.imports) {
      const resolved = resolveSpecifierDetailed(entry.path, specifier, resolver);
      if (resolved === null) {
        if (internalSpecifier(specifier, resolver)) {
          unresolvedAll.push({ path: entry.path, specifier });
        }
        continue;
      }
      const list = importers.get(resolved.target) ?? [];
      list.push({ from: entry.path, specifier, provenance: resolved.provenance });
      importers.set(resolved.target, list);
    }
  }
  for (const list of importers.values()) {
    list.sort((left, right) =>
      left.from === right.from ? left.specifier.localeCompare(right.specifier) : left.from.localeCompare(right.from)
    );
  }

  const diffLines =
    input.changedLines ??
    (input.changes.base.kind === "diff"
      ? resolveDiffChangedLines(input.cwd, input.changes.base.value, changedPaths)
      : undefined);
  const seeds = changed.map((entry) => ({
    path: entry.path,
    symbols: seedSymbols(input, entry, filesByPath.get(entry.path), diffLines?.get(entry.path)),
    distance: 0,
  }));

  const visitedSymbols = new Map<string, Set<string>>();
  const queue: Array<{ path: string; symbols: Set<string>; distance: number }> = [];
  for (const seed of seeds) {
    const previous = visitedSymbols.get(seed.path);
    const merged = new Set([...(previous ?? []), ...seed.symbols]);
    visitedSymbols.set(seed.path, merged);
    queue.push({ ...seed, symbols: merged });
  }

  const affected = new Map<string, ImpactAffectedFile>();
  const testHits = new Map<string, { covers: Set<string>; reason: "imports-changed" | "imports-affected" }>();
  let prunedByBarrel = 0;
  let prunedBySymbol = 0;
  let truncated = false;
  let depthTruncated = false;

  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor];
    if (current.distance >= depth) {
      if ((importers.get(current.path)?.length ?? 0) > 0) depthTruncated = true;
      continue;
    }
    const currentFile = filesByPath.get(current.path);
    const currentSummary = summaryOf(currentFile);
    const currentIsBarrel =
      currentFile !== undefined &&
      currentSummary !== null &&
      (isPureBarrel(currentSummary, currentFile) || (currentSummary.reExportBindings?.length ?? 0) > 0);
    for (const edge of importers.get(current.path) ?? []) {
      const fromFile = filesByPath.get(edge.from);
      if (fromFile === undefined) continue;
      const fromSummary = summaryOf(fromFile);
      const match = matchEdge(fromSummary, fromFile, edge.specifier, current.symbols);
      if (match === null) {
        if (currentIsBarrel) prunedByBarrel += 1;
        else prunedBySymbol += 1;
        continue;
      }
      const previous = visitedSymbols.get(edge.from) ?? new Set<string>();
      const merged = new Set([...previous, ...match.next]);
      const widened = !(previous.has("*") && merged.size === previous.size) &&
        !(previous.size === merged.size && [...merged].every((name) => previous.has(name)));
      if (widened) {
        visitedSymbols.set(edge.from, merged);
        // A type-only edge stops here: the dependent's types may need attention, but nothing
        // downstream can break at runtime because this file imported no runtime value. The one
        // exception is a pure re-export barrel — it has no runtime body of its own, and stopping
        // there hid every consumer behind a standard `export type { Foo } from "./types"`.
        if (
          match.kind !== "type-only" ||
          (fromSummary !== null && isPureBarrel(fromSummary, fromFile))
        ) {
          queue.push({ path: edge.from, symbols: merged, distance: current.distance + 1 });
        }
      }
      if (isTestPath(edge.from)) {
        const existing = testHits.get(edge.from);
        if (existing === undefined) {
          testHits.set(edge.from, {
            covers: new Set([current.path]),
            reason: changedSet.has(current.path) ? "imports-changed" : "imports-affected",
          });
        } else {
          existing.covers.add(current.path);
          if (changedSet.has(current.path)) existing.reason = "imports-changed";
        }
        continue;
      }
      if (isTestSupportPath(edge.from) || changedSet.has(edge.from)) continue;
      const pureBarrel = fromSummary !== null && isPureBarrel(fromSummary, fromFile);
      if (pureBarrel) continue;
      const existing = affected.get(edge.from);
      const distance = current.distance + 1;
      if (existing === undefined && affected.size >= maxResults) {
        truncated = true;
      } else if (existing === undefined) {
        affected.set(edge.from, {
          path: edge.from,
          distance,
          via: current.path,
          specifier: edge.specifier,
          confidence: edge.provenance,
          impactKind: match.kind,
          matchedSymbols: match.matched,
        });
      } else {
        existing.matchedSymbols = [...new Set([...(existing.matchedSymbols ?? []), ...match.matched])].sort(
          (left, right) => left.localeCompare(right)
        );
        if (distance < existing.distance) {
          existing.distance = distance;
          existing.via = current.path;
          existing.specifier = edge.specifier;
          existing.confidence = edge.provenance;
          existing.impactKind = match.kind;
        }
      }
    }
  }

  const impacted = new Set<string>([...changedSet, ...affected.keys()]);
  for (const path of visitedSymbols.keys()) {
    if (!isTestPath(path) && !isTestSupportPath(path)) impacted.add(path);
  }
  const tests: ImpactTestFile[] = [...testHits.entries()]
    .map(([testPath, hit]) => ({
      path: testPath,
      covers: [...hit.covers].sort((left, right) => left.localeCompare(right)),
      reason: hit.reason,
    }))
    .sort((left, right) => left.path.localeCompare(right.path));

  const unresolved = unresolvedAll
    .filter((entry) => impacted.has(entry.path))
    .sort((left, right) =>
      left.path === right.path
        ? left.specifier.localeCompare(right.specifier)
        : left.path.localeCompare(right.path)
    );

  const warnings: string[] = [];
  if (changed.length === 0) warnings.push("The change set is empty; there is nothing to traverse.");
  const notInSnapshot = changed.filter((entry) => !entry.inSnapshot);
  if (notInSnapshot.length > 0) {
    warnings.push(
      notInSnapshot.length + " changed path(s) are not in the snapshot; edges through them may be missing."
    );
  }
  const deleted = changed.filter((entry) => entry.deleted);
  if (deleted.length > 0) {
    warnings.push(
      deleted.length + " changed path(s) are deleted from the working tree; the snapshot still records them."
    );
  }
  if (truncated) {
    warnings.push("The affected-file list hit maxResults; increase --max-results for a full answer.");
  }
  if (depthTruncated) {
    warnings.push("The traversal reached the depth limit with importers still queued; coverage is partial. Increase --depth for a wider answer.");
  }
  if (prunedByBarrel > 0) {
    warnings.push(
      prunedByBarrel + " barrel edge(s) were pruned because they did not consume the changed symbol(s)."
    );
  }
  if (prunedBySymbol > 0) {
    warnings.push(
      prunedBySymbol + " consumer edge(s) were pruned because they did not consume the changed symbol(s)."
    );
  }
  if (manifest.git.isDirty) {
    warnings.push("The snapshot was generated from a dirty working tree; its manifest may not match the change.");
  }

  const affectedList = [...affected.values()].sort((left, right) =>
    left.distance === right.distance ? left.path.localeCompare(right.path) : left.distance - right.distance
  );
  const routesAffected = routeList(manifest, impacted);
  const imports = input.includeImports === true ? outgoingImports(changedPaths, byFileImports, resolver) : undefined;
  const cycles =
    input.includeCycles === true
      ? findCycles(
          [...impacted].sort((a, b) => a.localeCompare(b)),
          new Map(
            [...impacted].map((relativePath) => [
              relativePath,
              (byFileImports.get(relativePath) ?? [])
                .map((specifier) => resolveSpecifier(relativePath, specifier, resolver))
                .filter((target): target is string => target !== null && impacted.has(target)),
            ])
          )
        )
      : undefined;
  // The impact walk has its own partiality signals. A live-index trust envelope describes the
  // index read, not this traversal, so it must not overwrite a depth/maxResults truncation with
  // "complete": the Change Guard skill treats coverage as a stop condition.
  const impactPartial = truncated || depthTruncated || notInSnapshot.length > 0;
  const coverage =
    input.trust?.coverage === "partial" || impactPartial ? "partial" : "complete";
  const trust: TrustEnvelope = {
    indexSource: input.trust?.indexSource ?? "snapshot",
    freshness: input.trust?.freshness ?? "unknown",
    coverage,
    ...(input.trust?.snapshotFingerprint === undefined && input.trust === undefined
      ? { snapshotFingerprint: manifest.fingerprint }
      : input.trust?.snapshotFingerprint === undefined
        ? {}
        : { snapshotFingerprint: input.trust.snapshotFingerprint }),
    ...(input.trust?.overlayStats === undefined ? {} : { overlayStats: input.trust.overlayStats }),
    sensitiveExcludedCount:
      input.trust?.sensitiveExcludedCount ??
      manifest.skipped.filter((skip) => skip.reason === "sensitive-file").length,
    redactedLines: input.trust?.redactedLines ?? manifest.totals.redactedLines,
    omittedCount:
      (input.trust?.omittedCount ?? 0) +
      notInSnapshot.length +
      (truncated || depthTruncated ? 1 : 0),
    unresolvedCount: unresolved.length,
    reasons: [...(input.trust?.reasons ?? []), ...warnings],
  };

  return {
    schemaVersion: 1,
    base: input.changes.base,
    snapshot: {
      manifest: manifestLabel(input.cwd, input.manifestPath),
      fingerprint: manifest.fingerprint,
      generatedAt: manifest.generatedAt,
      git: { commit: manifest.git.commit, isDirty: manifest.git.isDirty },
    },
    changed,
    affected: affectedList,
    tests,
    unresolved,
    ...(routesAffected.length === 0 ? {} : { routesAffected }),
    prunedByBarrel,
    ...(cycles === undefined ? {} : { cycles }),
    ...(imports === undefined ? {} : { imports }),
    trust,
    truncated,
    limits: { depth, maxResults, affected: affectedList.length },
    warnings,
  };
}

function safeDisplay(value: string): string {
  return escapeControls(findSecretInPath(value)?.masked ?? value);
}

export function renderImpactText(report: ImpactReport): string {
  const lines: string[] = [];
  lines.push("Impact report");
  lines.push("");
  lines.push(
    "Base:     " + (report.base.kind === "diff" ? "changed since " + safeDisplay(report.base.value) : "explicit paths")
  );
  lines.push(
    "Snapshot: " + safeDisplay(report.snapshot.manifest) + " (" + report.snapshot.fingerprint.slice(0, 12) + ")"
  );
  lines.push(
    "Generated: " + report.snapshot.generatedAt + " from commit " + report.snapshot.git.commit.slice(0, 12)
  );
  lines.push(
    "Trust:    source=" +
      report.trust.indexSource +
      " freshness=" +
      report.trust.freshness +
      " coverage=" +
      report.trust.coverage +
      " redacted=" +
      report.trust.redactedLines +
      " omitted=" +
      report.trust.omittedCount
  );
  lines.push(
    "Changed: " +
      report.changed.length +
      "   Affected: " +
      report.affected.length +
      "   Tests: " +
      report.tests.length +
      (report.prunedByBarrel === undefined ? "" : "   Pruned: " + report.prunedByBarrel)
  );
  lines.push("");

  lines.push("Changed");
  if (report.changed.length === 0) {
    lines.push("  (none)");
  } else {
    for (const entry of report.changed) {
      lines.push(
        "  - " +
          safeDisplay(entry.path) +
          (entry.deleted ? "  [deleted from working tree]" : "") +
          (entry.inSnapshot ? "" : "  [" + safeDisplay(entry.reason ?? "not in snapshot") + "]")
      );
    }
  }
  lines.push("");

  lines.push("Affected");
  if (report.affected.length === 0) {
    lines.push("  (none)");
  } else {
    let currentDistance = -1;
    for (const entry of report.affected) {
      if (entry.distance !== currentDistance) {
        currentDistance = entry.distance;
        lines.push("  " + entry.distance + " hop" + (entry.distance === 1 ? "" : "s") + ":");
      }
      lines.push(
        "    - " +
          safeDisplay(entry.path) +
          "  (via " +
          safeDisplay(entry.via) +
          ", \"" +
          safeDisplay(entry.specifier) +
          "\"" +
          (entry.impactKind === undefined ? "" : ", " + entry.impactKind) +
          ")"
      );
    }
  }
  lines.push("");

  if (report.routesAffected !== undefined && report.routesAffected.length > 0) {
    lines.push("Routes affected");
    for (const route of report.routesAffected) {
      lines.push("  - " + safeDisplay(route.path) + "  (" + route.methods.map(safeDisplay).join(", ") + ")");
    }
    lines.push("");
  }

  lines.push("Candidate tests");
  if (report.tests.length === 0) {
    lines.push("  (none)");
  } else {
    for (const test of report.tests) {
      lines.push("  - " + safeDisplay(test.path) + "  (covers " + test.covers.map(safeDisplay).join(", ") + ")");
    }
  }
  lines.push("");

  if (report.unresolved.length > 0) {
    lines.push("Unresolved imports");
    for (const entry of report.unresolved) {
      lines.push("  - " + safeDisplay(entry.path) + ": " + safeDisplay(entry.specifier));
    }
    lines.push("");
  }

  if (report.imports !== undefined) {
    const entries = Object.entries(report.imports).filter(([, targets]) => targets.length > 0);
    if (entries.length > 0) {
      lines.push("Outgoing imports");
      for (const [source, targets] of entries) {
        lines.push("  - " + safeDisplay(source) + " -> " + targets.map(safeDisplay).join(", "));
      }
      lines.push("");
    }
  }

  if (report.cycles !== undefined && report.cycles.length > 0) {
    lines.push("Import cycles");
    for (const cycle of report.cycles) lines.push("  - " + cycle.map(safeDisplay).join(" -> "));
    lines.push("");
  }

  if (report.precise !== undefined) {
    lines.push("Precise symbol references (" + report.precise.coverage + ")");
    if (report.precise.references.length === 0) {
      lines.push("  (none)");
    } else {
      for (const reference of report.precise.references.slice(0, 25)) {
        lines.push("  - " + safeDisplay(reference.path) + ":" + reference.line + " (" + safeDisplay(reference.name) + ")");
      }
      if (report.precise.references.length > 25) {
        lines.push("  ... (" + (report.precise.references.length - 25) + " more)");
      }
    }
    for (const reason of report.precise.reasons.slice(0, 3)) {
      lines.push("  Note: " + reason);
    }
    lines.push("");
  }

  lines.push(
    "Limits: depth " +
      report.limits.depth +
      ", max results " +
      report.limits.maxResults +
      (report.truncated ? ", truncated" : "")
  );
  for (const warning of report.warnings) lines.push("Warning: " + safeDisplay(warning));
  return lines.join("\n");
}
