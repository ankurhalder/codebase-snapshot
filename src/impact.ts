import * as fs from "node:fs";
import * as path from "node:path";
import { resolveChangedScope } from "./scanner/changed.js";
import {
  buildImportResolver,
  resolveSpecifier,
  tsconfigPathsFor,
} from "./scanner/dependents.js";
import type { ImportResolver } from "./scanner/dependents.js";
import type { Manifest } from "./types.js";

/**
 * A verified change-impact report.
 *
 * This is deliberately built from the snapshot's manifest, not from a second scan or a new
 * graph database. The manifest already records every included file and every raw import
 * specifier; the import resolver already knows about tsconfig aliases and deleted tombstones.
 * Reusing those gives the report the same inclusion policy, redaction boundary and deterministic
 * path identity as the snapshot it describes.
 */

export type ImpactBaseKind = "diff" | "paths";

export interface ImpactBase {
  kind: ImpactBaseKind;
  /** A git ref for `diff`, or `explicit` for a caller-supplied path list. */
  value: string;
}

export interface ImpactChangeRequest {
  /** A git ref to compare the working tree against. */
  diff?: string;
  /** Explicit repository-relative paths to treat as the change. */
  paths?: readonly string[];
}

export interface ImpactChanges {
  base: ImpactBase;
  /** Sorted repository-relative POSIX paths. */
  paths: string[];
  /** Human-readable provenance for the report. */
  detail: string;
}

export interface ImpactChangedFile {
  path: string;
  inSnapshot: boolean;
  /** True when the path is absent from the working tree (a deletion, not merely an omission). */
  deleted: boolean;
  /** Present when the path is absent from the snapshot: the skip reason, or why it is unknown. */
  reason?: string;
}

export interface ImpactAffectedFile {
  path: string;
  /** One for a direct importer, two for its importer, and so on. */
  distance: number;
  /** The file whose import led to this one. */
  via: string;
  /** The raw specifier that produced the edge, so a reviewer can check it. */
  specifier: string;
}

export interface ImpactTestFile {
  path: string;
  /** Changed or affected files this test imports directly. */
  covers: string[];
  reason: "imports-changed" | "imports-affected";
}

export interface ImpactUnresolvedImport {
  path: string;
  specifier: string;
}

export interface ImpactReport {
  schemaVersion: 1;
  base: ImpactBase;
  snapshot: {
    /** Repository-relative label for the manifest, or its basename when it is outside the repo. */
    manifest: string;
    fingerprint: string;
    generatedAt: string;
    git: { commit: string; isDirty: boolean };
  };
  changed: ImpactChangedFile[];
  affected: ImpactAffectedFile[];
  tests: ImpactTestFile[];
  unresolved: ImpactUnresolvedImport[];
  /** True when the traversal or an output list hit its configured ceiling. */
  truncated: boolean;
  limits: { depth: number; maxResults: number; affected: number };
  warnings: string[];
}

export interface ImpactInput {
  manifest: Manifest;
  /** Repository root; used only to resolve tsconfig aliases and normalize the manifest label. */
  cwd: string;
  changes: ImpactChanges;
  /** Repository-relative manifest path for display; absolute paths are never emitted. */
  manifestPath?: string;
  /** Traversal ceiling. Defaults to 3; values outside 1-8 are clamped. */
  depth?: number;
  /** Ceiling on affected files. Defaults to 200; values outside 1-1000 are clamped. */
  maxResults?: number;
}

/** Normalizes a caller-supplied path and rejects paths that can escape the repository. */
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
      `--paths accepts repository-relative paths only; "${trimmed}" is absolute or escapes the repository.`
    );
  }
  return normalized;
}

/**
 * Turns `--diff` or `--paths` into the change set the report describes.
 *
 * Both forms are explicit on purpose. A default of "everything uncommitted" would make an
 * accidental `impact` with no arguments look like a successful report about a change nobody
 * named, which is the wrong answer with a zero exit code.
 */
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
    return {
      base: { kind: "paths", value: "explicit" },
      paths,
      detail: "explicit paths",
    };
  }
  throw new Error("impact needs --diff <ref> or --paths <path,...>.");
}

/** The test-file rule used by `snapshot_tests`; kept in one place so the report cannot drift. */
function isTestPath(filePath: string): boolean {
  return (
    /(^|\/)(tests?|__tests__|spec)\//.test(filePath) || /\.(test|spec)\.[a-z0-9]+$/i.test(filePath)
  );
}

/** Whether a specifier names the repository rather than an installed package. */
function isInternalSpecifier(specifier: string, resolver: ImportResolver): boolean {
  if (specifier.startsWith(".") || specifier.startsWith("/")) return true;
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
  if (config.baseUrl !== null) {
    return specifier === config.baseUrl || specifier.startsWith(config.baseUrl + "/");
  }
  return false;
}

function manifestLabel(cwd: string, manifestPath: string | undefined): string {
  if (manifestPath === undefined) return "manifest.json";
  const relative = path.relative(cwd, manifestPath).replace(/\\/g, "/");
  if (relative.length === 0) return "manifest.json";
  if (relative.startsWith("../") || path.isAbsolute(relative)) return path.basename(manifestPath);
  return relative;
}

/**
 * Computes the report from a manifest that is already in memory.
 *
 * The traversal is reverse-only: a changed file's importers, then their importers. That is the
 * question a reviewer asks ("what could this break?"), and it keeps the report independent of
 * every unrelated import that happens to point away from the change.
 */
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

  // Every changed path seeds the traversal, including a deleted file: a tombstone in the
  // resolver lets its former importers resolve, which is the one edge a deletion most needs.
  const changedPaths = changed.map((entry) => entry.path);
  const changedSet = new Set(changedPaths);
  const resolver = buildImportResolver(manifest.files, {
    tsconfig: tsconfigPathsFor(input.cwd),
    extraPaths: changed.filter((entry) => !entry.inSnapshot).map((entry) => entry.path),
  });

  const importsByPath = new Map(
    manifest.indexes.imports.byFile.map((entry) => [entry.path, entry.imports])
  );
  const importers = new Map<
    string,
    Array<{ from: string; specifier: string }>
  >();
  const unresolvedAll: ImpactUnresolvedImport[] = [];

  for (const entry of manifest.indexes.imports.byFile) {
    for (const specifier of entry.imports) {
      const target = resolveSpecifier(entry.path, specifier, resolver);
      if (target === null) {
        // A bare package (`react`, `node:fs`) is outside the repository, not a broken internal
        // edge. Only a relative or configured alias specifier that failed is actionable here.
        if (isInternalSpecifier(specifier, resolver)) {
          unresolvedAll.push({ path: entry.path, specifier });
        }
        continue;
      }
      const list = importers.get(target) ?? [];
      list.push({ from: entry.path, specifier });
      importers.set(target, list);
    }
  }
  for (const list of importers.values()) {
    list.sort((left, right) =>
      left.from === right.from
        ? left.specifier.localeCompare(right.specifier)
        : left.from.localeCompare(right.from)
    );
  }

  const affected = new Map<string, ImpactAffectedFile>();
  const visited = new Set(changedPaths);
  const queue: Array<{ path: string; distance: number }> = changedPaths.map((changedPath) => ({
    path: changedPath,
    distance: 0,
  }));
  let truncated = false;
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor];
    if (current.distance >= depth) continue;
    for (const edge of importers.get(current.path) ?? []) {
      if (visited.has(edge.from)) continue;
      visited.add(edge.from);
      // Tests are reported in their own list. Keeping them out of `affected[]` makes the
      // production blast radius readable instead of counting every test that imports a barrel.
      if (isTestPath(edge.from)) continue;
      if (affected.size >= maxResults) {
        truncated = true;
        continue;
      }
      affected.set(edge.from, {
        path: edge.from,
        distance: current.distance + 1,
        via: current.path,
        specifier: edge.specifier,
      });
      queue.push({ path: edge.from, distance: current.distance + 1 });
    }
  }

  const impacted = new Set<string>([...changedSet, ...affected.keys()]);
  const tests: ImpactTestFile[] = [];
  for (const file of manifest.files) {
    if (!isTestPath(file.relativePath) || changedSet.has(file.relativePath)) continue;
    const targets = (importsByPath.get(file.relativePath) ?? [])
      .map((specifier) => resolveSpecifier(file.relativePath, specifier, resolver))
      .filter((target): target is string => target !== null && impacted.has(target));
    if (targets.length === 0) continue;
    tests.push({
      path: file.relativePath,
      covers: [...new Set(targets)].sort((left, right) => left.localeCompare(right)),
      reason: targets.some((target) => changedSet.has(target)) ? "imports-changed" : "imports-affected",
    });
  }
  tests.sort((left, right) => left.path.localeCompare(right.path));

  const unresolved = unresolvedAll
    .filter((entry) => impacted.has(entry.path))
    .sort((left, right) =>
      left.path === right.path
        ? left.specifier.localeCompare(right.specifier)
        : left.path.localeCompare(right.path)
    );

  const warnings: string[] = [];
  if (changed.length === 0) {
    warnings.push("The change set is empty; there is nothing to traverse.");
  }
  const notInSnapshot = changed.filter((entry) => !entry.inSnapshot);
  if (notInSnapshot.length > 0) {
    warnings.push(
      notInSnapshot.length +
        " changed path(s) are not in the snapshot; edges through them may be missing."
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
  if (manifest.git.isDirty) {
    warnings.push("The snapshot was generated from a dirty working tree; its manifest may not match the change.");
  }

  const affectedList = [...affected.values()].sort((left, right) =>
    left.distance === right.distance
      ? left.path.localeCompare(right.path)
      : left.distance - right.distance
  );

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
    truncated,
    limits: { depth, maxResults, affected: affectedList.length },
    warnings,
  };
}

/** Renders a report for a terminal. The JSON form is the stable contract. */
export function renderImpactText(report: ImpactReport): string {
  const lines: string[] = [];
  lines.push("Impact report");
  lines.push("");
  lines.push(
    "Base:     " + (report.base.kind === "diff" ? "changed since " + report.base.value : "explicit paths")
  );
  lines.push(
    "Snapshot: " + report.snapshot.manifest + " (" + report.snapshot.fingerprint.slice(0, 12) + ")"
  );
  lines.push(
    "Generated: " + report.snapshot.generatedAt + " from commit " + report.snapshot.git.commit.slice(0, 12)
  );
  lines.push(
    "Changed: " + report.changed.length + "   Affected: " + report.affected.length + "   Tests: " + report.tests.length
  );
  lines.push("");

  lines.push("Changed");
  if (report.changed.length === 0) {
    lines.push("  (none)");
  } else {
    for (const entry of report.changed) {
      lines.push(
        "  - " +
          entry.path +
          (entry.deleted ? "  [deleted from working tree]" : "") +
          (entry.inSnapshot ? "" : "  [" + (entry.reason ?? "not in snapshot") + "]")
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
        "    - " + entry.path + "  (via " + entry.via + ", \"" + entry.specifier + "\")"
      );
    }
  }
  lines.push("");

  lines.push("Candidate tests");
  if (report.tests.length === 0) {
    lines.push("  (none)");
  } else {
    for (const test of report.tests) {
      lines.push("  - " + test.path + "  (covers " + test.covers.join(", ") + ")");
    }
  }
  lines.push("");

  if (report.unresolved.length > 0) {
    lines.push("Unresolved imports");
    for (const entry of report.unresolved) {
      lines.push("  - " + entry.path + ": " + entry.specifier);
    }
    lines.push("");
  }

  lines.push(
    "Limits: depth " + report.limits.depth + ", max results " + report.limits.maxResults + (report.truncated ? ", truncated" : "")
  );
  for (const warning of report.warnings) lines.push("Warning: " + warning);
  return lines.join("\n");
}
