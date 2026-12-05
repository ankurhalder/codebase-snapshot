import * as fs from "node:fs";
import * as path from "node:path";
import { importsOfFile, importsOfText } from "./ast/imports.js";
import { classifyKind, classifyLayer, matchRule } from "./config.js";
import { isSkeletonizable, skeletonizeTypeScript } from "./ast/skeleton.js";
import { isCommentStrippable, stripComments } from "./generator/comments.js";
import { countLines, truncatePreview } from "./partitioner/preview.js";
import { collectFiles, findSecretInPath } from "./scanner/files.js";
import { readStagedBlob, resolveChangedScope } from "./scanner/changed.js";
import {
  buildImportResolver,
  importsChangedFile,
  tsconfigFromWorkspace,
  workspaceResolutionFor,
} from "./scanner/dependents.js";
import {
  BINARY_SCAN_BYTES,
  decodeText,
  isBinaryExtension,
  isBinaryFile,
} from "./scanner/binary.js";
import { detectLanguage } from "./scanner/language.js";
import { readConfinedText } from "./security/confine.js";
import { scanAndRedactSecrets } from "./security/redact.js";
import { SUMMARY_MAX_SOURCE_BYTES } from "./ast/imports.js";
import { escapeControls } from "./terminal.js";
import type {
  Manifest,
  ResolvedSnapshotConfig,
  SkipRecord,
  TextEncoding,
} from "./types.js";

/** True for a directory whose canonical path stays inside the repository. */
function safeDirectory(cwd: string, absolute: string): boolean {
  try {
    if (!fs.statSync(absolute).isDirectory()) return false;
    const root = fs.realpathSync(cwd);
    const real = fs.realpathSync(absolute);
    const relative = path.relative(root, real);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

/** True for a regular file whose canonical path stays inside the repository. */
function safeRegularFile(cwd: string, absolute: string): boolean {
  try {
    if (!fs.lstatSync(absolute).isFile()) return false;
    const root = fs.realpathSync(cwd);
    const real = fs.realpathSync(absolute);
    const relative = path.relative(root, real);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

export interface ExplainResult {
  /** Path relative to the configured cwd, POSIX separators. */
  path: string;
  /** Whether the path exists on disk. */
  exists: boolean;
  /** Whether the scanner would include it in the next snapshot. */
  included: boolean;
  /** Why it is excluded, when it is. Mirrors `SkipRecord.reason`. */
  reason?: string;
  detail?: string;
  layer?: string;
  layerMatch?: string;
  kind?: string;
  kindMatch?: string;
  language?: string;
  /** Part filename from the last written manifest, when one is available. */
  part?: string | null;
  inclusionMode?: string;
  lines?: number;
  bytes?: number;
  /** Present when the file is not plain UTF-8, so an explanation cannot quietly lie about it. */
  encoding?: TextEncoding;
  secretCount?: number;
  secrets?: Array<{ rules: string[]; line: number }>;
}

function describeMatcher(matcher: unknown): string {
  if (typeof matcher === "string") return matcher;
  if (matcher instanceof RegExp) return String(matcher);
  if (typeof matcher === "function") {
    // Presets use predicate functions. Printing the function source leaked
    // implementation detail into a machine-readable payload and was unreadable;
    // say that a custom predicate decided it, which is all the caller can act on.
    return "function (custom predicate)";
  }
  return String(matcher);
}

/**
 * Normalises a caller-supplied path against the repository root.
 *
 * `explain` is reachable from an MCP tool that a prompt can call, so the target is not a trusted
 * argument. This used to answer "target unchanged" for anything whose relative form began with
 * `..`, and `explainPath` then joined it to `cwd` and called `fs.existsSync` — which made a
 * read-only tool an existence oracle for every path on the machine (`../../../etc/shadow`,
 * `../other-repo/.env`). Resolving first and refusing outside the root is the whole fix; the
 * caller gets `outside-root` and nothing is stat-ed.
 *
 * `relative.startsWith("..")` alone was also wrong in the other direction: a file legitimately
 * named `..foo.ts` is inside the root and was classified as a traversal.
 */
function normalizeTarget(
  cwd: string,
  target: string
): { relative: string; outsideRoot: boolean } {
  const resolvedCwd = path.resolve(cwd);
  const absolute = path.resolve(resolvedCwd, target);
  const relative = path.relative(resolvedCwd, absolute);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return { relative: target.replace(/\\/g, "/"), outsideRoot: true };
  }
  return { relative: relative.split(path.sep).join("/"), outsideRoot: false };
}

function findRuleMatch<T extends { match: unknown }>(
  rules: T[],
  relativePath: string
): T | undefined {
  return rules.find((rule) =>
    matchRule(relativePath, rule.match as string | RegExp | ((value: string) => boolean))
  );
}

/**
 * The nearest recorded skip whose path is a proper directory ancestor of `target`.
 *
 * `collectFiles` records a skipped directory but never its contents, so the only
 * evidence for a file inside a skipped tree is the ancestor's record. This
 * applies to every reason, built-in ignores included: the walker records
 * `node_modules` as `default-ignore`, so a file inside it names that directory
 * instead of falling back to `not-discovered`. The longest matching prefix wins,
 * which is the closest explanation to the file.
 */
function findRecordedAncestor(
  skipped: readonly SkipRecord[],
  relative: string,
  maskedPath: string
): SkipRecord | undefined {
  let nearest: SkipRecord | undefined;
  for (const record of skipped) {
    const ancestorPath = record.path;
    if (ancestorPath.length === 0) continue;
    const isAncestor =
      relative.startsWith(`${ancestorPath}/`) || maskedPath.startsWith(`${ancestorPath}/`);
    if (!isAncestor) continue;
    if (!nearest || ancestorPath.length > nearest.path.length) nearest = record;
  }
  return nearest;
}

/** Reads the last written manifest, tolerating its absence. */
function readManifest(config: ResolvedSnapshotConfig): Manifest | null {
  // `path.resolve` so an absolute outDir is not appended to cwd. The manifest is a snapshot
  // artifact like any other: read it through the confinement helper, so a symlink in the
  // repository cannot turn the auto-approved snapshot_explain tool into an unbounded read.
  const snapshotDir = path.resolve(config.cwd, config.outDir);
  const read = readConfinedText(snapshotDir, "manifest.json", 64 * 1024 * 1024);
  if (!read.ok) return null;
  try {
    return JSON.parse(read.text) as Manifest;
  } catch {
    return null;
  }
}

/**
 * Explains what the scanner would do with one path.
 *
 * The whole point is that every decision is visible: which layer and kind rule
 * matched, why a file was skipped, which part it landed in, and whether any
 * secret rule fires. Re-running the real scanner is what keeps it honest.
 */
export function explainPath(config: ResolvedSnapshotConfig, target: string): ExplainResult {
  const normalized = normalizeTarget(config.cwd, target);
  const relative = normalized.relative;

  // The echoed path is an artifact too: a token in a filename must not come back
  // out of explain.
  const maskedPath = findSecretInPath(relative, config.secretRules)?.masked ?? relative;

  if (normalized.outsideRoot) {
    // Answered without touching the filesystem: `exists` is not "false because it is missing", it
    // is "not asked", and saying so is the only honest option. The path is still masked, because
    // the traversal itself can carry a credential-shaped segment.
    return {
      path: maskedPath,
      exists: false,
      included: false,
      reason: "outside-root",
      detail:
        "path resolves outside the configured repository root and was not inspected",
    };
  }

  const absolute = path.join(config.cwd, relative);
  const stagedBlob = config.staged === true ? readStagedBlob(config.cwd, relative) : null;
  const directoryExists = safeDirectory(config.cwd, absolute);
  const result: ExplainResult = {
    path: maskedPath,
    // `existsSync` follows a symlink, so an in-repo link to /etc/passwd answered "exists" for a
    // file the scanner refuses. `lstat` plus a canonical containment check keeps the answer about
    // a regular file the repository actually contains; a staged blob is the index's answer.
    // A directory is a real path too: calling `src` missing because it is not a regular file
    // was flatly false and contradicted the MCP schema's "directories are explained as a whole".
    exists: stagedBlob !== null || safeRegularFile(config.cwd, absolute) || directoryExists,
    included: false,
  };

  const collection = collectFiles(config.cwd, {
    includePatterns: config.include,
    excludePatterns: [...config.excludePatterns, ...config.presetExclude],
    includeSensitiveFiles: config.includeSensitiveFiles,
    secretRules: config.secretRules,
    // `explain` must enumerate files exactly as `generate` would, or it explains a
    // decision the generator never made.
    discovery: config.discovery,
    // A staged file that is absent from the working tree is still a candidate: `generate --staged`
    // reads its index blob, and `explain --staged` has to explain that same selection.
    ...(stagedBlob === null ? {} : { extraPaths: [relative] }),
    // Same exclusion `generate` applies, so `explain` never says "not-discovered" about a file
    // that is only missing because the walker dropped the tool's own output directory.
    toolOwnedPaths: [config.outDir, config.tmpDir]
      .map((directory) =>
        path.relative(config.cwd, path.resolve(config.cwd, directory)).replace(/\\/g, "/")
      )
      .filter(
        (relative) =>
          relative.length > 0 &&
          relative !== ".." &&
          !relative.startsWith(`..${path.sep}`) &&
          !relative.startsWith("../") &&
          !path.isAbsolute(relative)
      ),
  });

  if (!collection.files.includes(relative)) {
    // `collectFiles` masks secret spans in the paths it records, so match either form.
    const record = collection.skipped.find(
      (entry) => entry.path === relative || entry.path === maskedPath
    );
    if (record) {
      result.reason = record.reason;
      result.detail = record.detail;
    } else if (directoryExists) {
      // A directory is not a `files[]` entry, so it is absent from both lists by construction.
      // Report the directory as a whole, naming how many included files live below it.
      // Strip trailing slashes without a plus/dollar regular expression: CodeQL treats that
      // pair on an attacker-controlled path as a polynomial-backtracking risk. A bounded scan is
      // linear and has no engine state to blow up.
      let prefixEnd = relative.length;
      while (prefixEnd > 0 && relative.charCodeAt(prefixEnd - 1) === 47) prefixEnd -= 1;
      const prefixPath = relative.slice(0, prefixEnd);
      const prefix = prefixPath === "" ? "" : prefixPath + "/";
      const descendants = collection.files.filter((path) => path.startsWith(prefix));
      if (descendants.length > 0) {
        result.included = true;
        result.detail = `directory containing ${descendants.length} included file(s)`;
      } else {
        result.reason = "not-discovered";
        result.detail = "directory contains no file the next snapshot would include";
      }
    } else if (!result.exists) {
      result.reason = "missing";
      result.detail = "no such file or directory, relative to the configured cwd";
    } else {
      // A file inside an ignored directory has no record of its own -- the walk
      // never descended -- so answer with the nearest ancestor's record instead
      // of the vague `not-discovered`. The ancestor is named so the answer stays
      // traceable to the rule that actually removed it.
      const ancestor = findRecordedAncestor(collection.skipped, relative, maskedPath);
      if (ancestor) {
        result.reason = ancestor.reason;
        result.detail = ancestor.detail
          ? `${ancestor.detail} — inherited from the skipped directory \`${ancestor.path}\``
          : `inside the skipped directory \`${ancestor.path}\``;
      } else {
        result.reason = "not-discovered";
        result.detail = "exists but is not tracked or is otherwise not a candidate";
      }
    }
    return result;
  }

  result.included = true;
  // A changed-files scope narrows what `generate` emits: a file outside it stays out of the
  // snapshot however includable it is. `explain` ignored the scope entirely and answered
  // `included: true` for exactly the files the generator would have recorded as `unchanged` —
  // the one thing an explanation must not do.
  if (config.changedSince !== undefined || config.staged === true) {
    let inScope: boolean;
    let scopeDetail = "";
    try {
      const scope = resolveChangedScope(config.cwd, {
        ...(config.changedSince === undefined ? {} : { changedSince: config.changedSince }),
        ...(config.staged === true ? { staged: true } : {}),
      });
      inScope = scope.paths.has(relative);
      if (!inScope && config.withDependents === true) {
        // `--with-dependents` widens the scope by one hop of importers, and `generate` applies
        // that hop. Explaining only the path set answered `included: false, reason: "unchanged"`
        // for exactly the files the snapshot contains, so the two accounts of one run disagreed.
        // The hop is answered from this file alone: the question is whether *it* imports
        // something that changed, which needs its own imports and nothing else's.
        const workspace = workspaceResolutionFor(config.cwd, collection.files);
        const imports =
          stagedBlob !== null
            ? importsOfText(relative, decodeText(stagedBlob).text)
            : importsOfFile(relative, absolute);
        inScope = importsChangedFile(
          relative,
          imports,
          scope.paths,
          buildImportResolver(collection.files.map((file) => ({ relativePath: file })), {
            tsconfig: tsconfigFromWorkspace(workspace),
            workspace,
            extraPaths: [...scope.paths],
          })
        );
      }
      scopeDetail = scope.detail;
    } catch (err) {
      // The scope is a fact about the repository this tool cannot reconstruct without git. Saying
      // "included" here would be a guess presented as an answer.
      result.included = false;
      result.reason = "unknown";
      result.detail = `the changed-files scope could not be resolved: ${(err as Error).message}`;
      return result;
    }
    if (!inScope) {
      result.included = false;
      result.reason = "unchanged";
      result.detail =
        `not ${scopeDetail}; the snapshot was generated with a changed-files scope, ` +
        "which keeps only the files that moved (plus dependents, with --with-dependents)";
      return result;
    }
  }
  // The inclusion decision comes first, and it has to be `generate`'s decision in
  // `generate`'s order (`src/index.ts`): a binary extension is skipped without reading, a file
  // past the read cap is sniffed before it is read, and below the cap the decode is the complete
  // check. The explanation used to ask only "is the content text?", so it answered
  // "included: true" for a file the very next run would drop — an `assets/logo.png` holding a
  // Git-LFS pointer is text, but generate skips it by extension and records `binary`.
  if (isBinaryExtension(absolute)) {
    result.included = false;
    result.reason = "binary";
    result.detail =
      "binary extension; generate skips it without reading and records `binary` in manifest.skipped[]";
    return result;
  }

  let sizeOnDisk: number | null = stagedBlob?.length ?? null;
  if (sizeOnDisk === null) {
    try {
      sizeOnDisk = fs.statSync(absolute).size;
    } catch {
      sizeOnDisk = null;
    }
  }
  // Only a file too large to load is sniffed *before* it is read. Below the cap the decode
  // below is the complete check — it looks at every byte, not a head — and it reports why the
  // file is binary instead of a bare size. Sniffing first also opened the file, read it in
  // chunks and then read it again in full.
  if (sizeOnDisk !== null && sizeOnDisk > BINARY_SCAN_BYTES && isBinaryFile(absolute)) {
    result.included = false;
    result.reason = "binary";
    result.detail = "binary content; generate skips it and records `binary` in manifest.skipped[]";
    return result;
  }

  if (stagedBlob !== null || safeRegularFile(config.cwd, absolute)) {
    let buffer: Buffer;
    try {
      buffer = stagedBlob ?? fs.readFileSync(absolute);
    } catch (err) {
      // `explain` exists to say why a file is not in the snapshot; one unreadable file must
      // produce that answer, not a stack trace that aborts a batch.
      result.included = false;
      result.reason = "read-error";
      result.detail = `${(err as Error).message} (explain could not read the file; generate records this as a skipped entry)`;
      return result;
    }
    // Decode the way `generate` decodes: a UTF-16 file is transcoded rather than reported as a
    // pile of NULs, and a lossy decode is stated instead of being passed off as clean text.
    const decoded = decodeText(buffer);
    if (decoded.binary) {
      result.included = false;
      result.reason = "binary";
      result.detail = `binary content (${decoded.binaryReason ?? "not text"}); generate skips it and records \`binary\` in manifest.skipped[]`;
      return result;
    }
    const text = decoded.text;
    result.bytes = buffer.length;
    result.lines = countLines(text);
    if (decoded.encoding !== "utf-8") result.encoding = decoded.encoding;

    const { findings } = scanAndRedactSecrets(text, config.secretRules, relative);
    result.secretCount = findings.length;
    result.secrets = findings
      .slice(0, 20)
      .map((finding) => ({ rules: finding.rules, line: finding.line }));

    // The inclusion mode is what `generate` would choose at *these* settings, not what the last
    // run happened to record. Reading it from the manifest made `--large-file-bytes` a no-op and
    // reported a stale answer after the threshold changed.
    let inclusionMode: ExplainResult["inclusionMode"] = "full";
    // The generator refuses to parse a body over this ceiling: the AST costs several times the
    // file's own memory, and the file is emitted as a preview anyway. Explain must make the same
    // decision or it reports `signatures` for a file the snapshot carries as `preview`.
    const oversizeForSummary = Buffer.byteLength(text, "utf8") > SUMMARY_MAX_SOURCE_BYTES;
    if (config.skeleton === true && isSkeletonizable(relative) && !oversizeForSummary) {
      const skeleton = skeletonizeTypeScript(text, relative);
      if (skeleton.collapsed > 0) inclusionMode = "signatures";
    }
    if (
      inclusionMode === "full" &&
      config.stripComments === true &&
      isCommentStrippable(relative) &&
      !oversizeForSummary &&
      stripComments(text, relative).removed > 0
    ) {
      inclusionMode = "comments-stripped";
    }
    if (inclusionMode !== "signatures" && buffer.length > config.largeFileBytes) {
      const preview = truncatePreview(text, config.previewHeadLines, config.previewTailLines);
      inclusionMode = preview.isTruncated
        ? "preview"
        : inclusionMode === "comments-stripped"
          ? "comments-stripped"
          : "full";
    }
    result.inclusionMode = inclusionMode;
  }

  // Classification is for a file the snapshot would actually contain. Assigning it before the
  // skip decisions made `included: false` answers carry layer/kind/language, which the
  // documented JSON contract says a skipped path does not have.
  result.layer = classifyLayer(relative, config.layers);
  result.kind = classifyKind(relative, config.kinds);
  result.language = detectLanguage(relative);

  const layerRule = findRuleMatch(config.layers, relative);
  if (layerRule) result.layerMatch = describeMatcher(layerRule.match);
  const kindRule = findRuleMatch(config.kinds, relative);
  if (kindRule) result.kindMatch = describeMatcher(kindRule.match);

  const manifest = readManifest(config);
  const entry = Array.isArray(manifest?.files)
    ? manifest.files.find((file) => file.relativePath === relative)
    : undefined;
  result.part = entry?.part ?? null;

  // A selection (`--slice`, `--budget-tokens`) drops files that pass every per-file rule, so the
  // rules above cannot see it. The manifest is the record of that decision and is the only honest
  // source: without it the answer was "not in the last snapshot", which is true and useless.
  if (entry === undefined) {
    const record = manifest?.skipped?.find((skip) => skip.path === relative);
    if (record !== undefined && (record.reason === "not-selected" || record.reason === "unchanged")) {
      result.included = false;
      // The documented JSON contract says a skipped path has no included-only fields. They were
      // filled above before the manifest explained why the path was absent, so remove them now.
      for (const key of [
        "layer",
        "layerMatch",
        "kind",
        "kindMatch",
        "language",
        "inclusionMode",
        "lines",
        "bytes",
        "encoding",
        "secretCount",
        "secrets",
      ] as const) {
        delete result[key];
      }
      result.part = null;
      result.reason = record.reason;
      result.detail =
        record.detail ??
        (record.reason === "not-selected"
          ? "the snapshot was generated for a selection (--slice or --budget-tokens) that did not include this path"
          : "the snapshot was generated with a changed-files scope that did not include this path");
    }
  }

  return result;
}

/** Renders an explanation for a terminal. */
export function renderExplainText(result: ExplainResult): string {
  // Every value here can be repository-derived: the path, the layer and kind names (which a
  // committed `snapshot.config.*` may set), a manifest part name, a matched rule. A raw bidi
  // override or C1 control in one of them reorders the line or drives the terminal, so each value
  // is re-spelled as `\uXXXX` before it is padded and printed — the labels are fixed text.
  const lines: string[] = [escapeControls(result.path), ""];
  const row = (label: string, value: string): string =>
    `  ${label.padEnd(11)}${escapeControls(value)}`;

  if (!result.included) {
    lines.push(row("included", "no"));
    lines.push(row("reason", result.reason ?? "unknown"));
    if (result.detail) lines.push(row("detail", result.detail));
    return lines.join("\n");
  }

  lines.push(row("included", "yes"));
  lines.push(row("layer", `${result.layer}${result.layerMatch ? `   (rule ${result.layerMatch})` : ""}`));
  lines.push(row("kind", `${result.kind}${result.kindMatch ? `   (rule ${result.kindMatch})` : ""}`));
  lines.push(row("language", result.language ?? "text"));
  if (typeof result.lines === "number") {
    lines.push(row("size", `${result.bytes} B, ${result.lines} line(s)`));
  }
  lines.push(
    row(
      "part",
      result.part ?? "(not in the last snapshot; run generate)"
    )
  );
  if (result.inclusionMode) lines.push(row("inclusion", result.inclusionMode));
  if (result.encoding) lines.push(row("encoding", result.encoding));
  lines.push(
    row(
      "secrets",
      result.secretCount
        ? `${result.secretCount} finding(s): ${Array.from(
            new Set((result.secrets ?? []).flatMap((secret) => secret.rules))
          ).join(", ")}`
        : "none"
    )
  );

  return lines.join("\n");
}
