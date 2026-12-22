import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { findSecretInPath, isSensitivePath } from "../scanner/files.js";
import { truncateToBytes } from "../partitioner/preview.js";
import { fenceForText } from "../partitioner/chunker.js";
import { scanAndRedactSecrets } from "../security/redact.js";
import type { SecretRule } from "../types.js";

// The uncommitted diff, as an artifact.
//
// A snapshot describes the tree on disk; a reviewer also needs to know what changed since the last
// commit. This is the one artifact not derived from the files the snapshot carries, so it names the
// git command that produced it, and it is bounded: a larger diff is truncated with a note.

export interface DiffReport {
  text: string;
  bytes: number;
  truncated: boolean;
  paths: string[];
}

function runGit(cwd: string, args: string[]): { ok: boolean; out: string } {
  // `diff.noprefix=true` changes every header to `diff --git foo bar`; `core.quotepath` defaults
  // to true and C-quotes a non-ASCII path as `"a/caf\303\251/.env"`. The old parser understood
  // neither, returned no paths, and therefore emitted the .env body as "not sensitive".
  const result = spawnSync(
    "git",
    [
      "-c",
      "core.quotepath=false",
      "-c",
      "diff.noprefix=false",
      "-c",
      "diff.mnemonicPrefix=false",
      // A hostile or merely customized git config can turn a diff into an external program. The
      // report is generated from a repository the caller may not trust.
      "-c",
      "core.fsmonitor=false",
      ...args,
    ],
    { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 }
  );
  if (result.status !== 0) return { ok: false, out: (result.stderr ?? "").trim() };
  return { ok: true, out: result.stdout ?? "" };
}

export function isGitRepository(cwd: string): boolean {
  return runGit(cwd, ["rev-parse", "--is-inside-work-tree"]).out.trim() === "true";
}

/** Decodes git's C-style quoted path, including octal UTF-8 bytes. */
function unquoteGitPath(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  const body = value.slice(1, -1);
  let out = "";
  let bytes: number[] = [];
  const flushBytes = (): void => {
    if (bytes.length === 0) return;
    out += Buffer.from(bytes).toString("utf8");
    bytes = [];
  };
  const escapes: Record<string, string> = {
    a: "\x07",
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
    "\\": "\\",
    '"': '"',
  };
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] as string;
    if (char !== "\\") {
      flushBytes();
      out += char;
      continue;
    }
    const next = body[index + 1];
    if (next === undefined) {
      flushBytes();
      out += "\\";
      break;
    }
    index += 1;
    if (/[0-7]/.test(next)) {
      let octal = next;
      while (octal.length < 3 && /[0-7]/.test(body[index + 1] ?? "")) {
        index += 1;
        octal += body[index];
      }
      bytes.push(Number.parseInt(octal, 8) & 0xff);
      continue;
    }
    flushBytes();
    out += escapes[next] ?? next;
  }
  flushBytes();
  return out;
}

/**
 * Reads a whole `---` or `+++` path.
 *
 * Git does not quote an ASCII space. The previous token splitter read `my dir/.env` as `my` and
 * `dir/.env`, so the sensitive-path filter saw a harmless prefix while the diff body carried the
 * .env. The whole line after the marker is the path; git only appends a tab when a timestamp is
 * present, which `git diff` does not emit.
 */
function wholeLinePath(value: string, prefix: "a/" | "b/"): string | null {
  const withoutTimestamp = value.endsWith("\t") ? value.slice(0, -1) : value;
  const unquoted = unquoteGitPath(withoutTimestamp);
  if (unquoted === "/dev/null") return null;
  if (!unquoted.startsWith(prefix)) return null;
  return unquoted.slice(prefix.length);
}

/** `diff --git` fallback for a mode-only or binary section with no ---/+++ lines. */
function headerPaths(value: string): string[] {
  const separator = value.lastIndexOf(" b/");
  if (separator <= 0) return [];
  const left = unquoteGitPath(value.slice(0, separator));
  const right = unquoteGitPath(value.slice(separator + 1));
  const paths: string[] = [];
  if (left.startsWith("a/")) paths.push(left.slice(2));
  if (right.startsWith("b/")) paths.push(right.slice(2));
  return paths;
}

/** The paths a single git diff section names, with git's a/ and b/ prefixes removed. */
function diffSectionPaths(body: string): string[] {
  const paths = new Set<string>();
  let header: string | null = null;
  for (const line of body.split("\n")) {
    if (line.startsWith("diff --git ")) {
      header = line.slice("diff --git ".length);
      continue;
    }
    if (line.startsWith("+++ ")) {
      const path = wholeLinePath(line.slice(4), "b/");
      if (path !== null) paths.add(path);
      continue;
    }
    if (line.startsWith("--- ")) {
      const path = wholeLinePath(line.slice(4), "a/");
      if (path !== null) paths.add(path);
    }
  }
  // `---`/`+++` are authoritative. The diff --git header cannot be split unambiguously when both
  // names contain spaces, so it is only a fallback for sections that have no per-file lines.
  if (paths.size === 0 && header !== null) {
    for (const path of headerPaths(header)) paths.add(path);
  }
  return [...paths];
}

interface FileRedactions {
  byNewLine: Map<number, string>;
  byOldLine: Map<number, string>;
}

/** Line-indexed redactions for one text, or null when nothing changes. */
function lineRedactions(
  text: string | null,
  rules: readonly SecretRule[],
  relativePath: string
): Map<number, string> | null {
  if (text === null) return null;
  const redacted = scanAndRedactSecrets(text, rules, relativePath).redacted;
  if (redacted === text) return null;
  const before = text.split("\n");
  const after = redacted.split("\n");
  if (before.length !== after.length) return null;
  const changed = new Map<number, string>();
  for (let index = 0; index < before.length; index += 1) {
    if (before[index] !== after[index]) changed.set(index + 1, after[index] as string);
  }
  return changed.size === 0 ? null : changed;
}

/**
 * The redactions for both sides of a hunk.
 *
 * A -U3 hunk does not carry the `db_password: |` key or the PEM `BEGIN` header, so scanning the
 * hunk alone cannot see that its middle lines belong to a secret block. Redacting the whole file
 * on each side and replacing the matching hunk lines closes that gap for added, removed and
 * context lines alike.
 */
function fullFileRedactions(
  cwd: string,
  newPath: string,
  oldPath: string,
  rules: readonly SecretRule[],
  readOld?: (relativePath: string) => string | null,
  readNew?: (relativePath: string) => string | null
): FileRedactions | null {
  const inside = (relativePath: string): string | null => {
    const absolute = path.resolve(cwd, relativePath);
    const relative = path.relative(path.resolve(cwd), absolute);
    if (relative === "" || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
      return null;
    }
    return absolute;
  };
  let newText: string | null = null;
  if (readNew !== undefined) {
    try {
      newText = readNew(newPath);
    } catch {
      newText = null;
    }
  } else {
    const absolute = inside(newPath);
    if (absolute !== null) {
      try {
        if (fs.lstatSync(absolute).isFile()) newText = fs.readFileSync(absolute, "utf8");
      } catch {
        newText = null;
      }
    }
  }
  let oldText: string | null = null;
  if (readOld !== undefined) {
    try {
      oldText = readOld(oldPath);
    } catch {
      oldText = null;
    }
  }
  const byNewLine = lineRedactions(newText, rules, newPath);
  const byOldLine = lineRedactions(oldText, rules, oldPath);
  if (byNewLine === null && byOldLine === null) return null;
  return { byNewLine: byNewLine ?? new Map(), byOldLine: byOldLine ?? new Map() };
}

/** Replaces hunk lines with the full-file redaction at the matching side's line number. */
function maskHunkAgainstFullFile(
  section: string,
  sourcePath: string,
  oldPath: string,
  cwd: string,
  rules: readonly SecretRule[],
  readOld?: (relativePath: string) => string | null,
  readNew?: (relativePath: string) => string | null
): string {
  const redactions = fullFileRedactions(cwd, sourcePath, oldPath, rules, readOld, readNew);
  if (redactions === null) return section;
  const lines = section.split("\n");
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (line.startsWith("@@ ")) {
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
      if (header !== null) {
        oldLine = Number(header[1]);
        newLine = Number(header[2]);
        inHunk = true;
      }
      continue;
    }
    if (!inHunk) continue;
    const prefix = line[0];
    if (prefix === "+") {
      const replacement = redactions.byNewLine.get(newLine);
      if (replacement !== undefined) lines[index] = prefix + replacement;
      newLine += 1;
    } else if (prefix === "-") {
      const replacement = redactions.byOldLine.get(oldLine);
      if (replacement !== undefined) lines[index] = prefix + replacement;
      oldLine += 1;
    } else if (prefix === " ") {
      const added = redactions.byNewLine.get(newLine);
      const removed = redactions.byOldLine.get(oldLine);
      const replacement = added ?? removed;
      if (replacement !== undefined) lines[index] = prefix + replacement;
      oldLine += 1;
      newLine += 1;
    }
  }
  return lines.join("\n");
}

export interface FilteredDiff {
  text: string;
  omittedSensitive: number;
  omittedUnparseable: number;
}

export function filterAndRedactDiff(
  raw: string,
  secretRules: readonly SecretRule[],
  options: {
    excluded?: (relativePath: string) => boolean;
    cwd?: string;
    readOld?: (relativePath: string) => string | null;
    readNew?: (relativePath: string) => string | null;
  } = {}
): FilteredDiff {
  const sections: string[] = [];
  let omittedSensitive = 0;
  let omittedUnparseable = 0;
  const rawSections = raw.split(/(?=^diff --git )/m).filter((section) => section.length > 0);
  for (const rawSection of rawSections) {
    const paths = diffSectionPaths(rawSection);
    if (paths.length === 0) {
      omittedUnparseable += 1;
      continue;
    }
    if (
      paths.some(
        (path) =>
          isSensitivePath(path) ||
          findSecretInPath(path, secretRules) !== null ||
          options.excluded?.(path) === true
      )
    ) {
      omittedSensitive += 1;
      continue;
    }
    // Prefer the new name: a rename from .ts to .yaml must be scanned as YAML, not as the
    // source-code file the old header names.
    const sourcePath = paths[paths.length - 1] ?? "reports/diff.md";
    const diffLines = rawSection.split("\n");
    const diffPrefixes = diffLines.map((line) => (/^[+\- ]/.test(line) ? line[0] : ""));
    const logicalLines = diffLines.map((line, index) =>
      diffPrefixes[index] === "" ? line : line.slice(1)
    );
    const logicalRedacted = scanAndRedactSecrets(
      logicalLines.join("\n"),
      secretRules,
      sourcePath
    ).redacted;
    const logicalRedactedLines = logicalRedacted.split("\n");
    const rebuilt =
      logicalRedactedLines.length === diffLines.length
        ? logicalRedactedLines.map((line, index) => diffPrefixes[index] + line).join("\n")
        : scanAndRedactSecrets(rawSection, secretRules, sourcePath).redacted;
    const oldPath = paths.length > 1 ? (paths[0] as string) : sourcePath;
    sections.push(
      options.cwd === undefined
        ? rebuilt
        : maskHunkAgainstFullFile(
            rebuilt,
            sourcePath,
            oldPath,
            options.cwd,
            secretRules,
            options.readOld,
            options.readNew
          )
    );
  }
  return { text: sections.join("\n"), omittedSensitive, omittedUnparseable };
}

export function generateDiffReport(
  cwd: string,
  options: {
    maxBytes?: number;
    secretRules?: readonly SecretRule[];
    /** Paths the snapshot would not carry, so a report cannot reproduce them either. */
    excluded?: (relativePath: string) => boolean;
  } = {}
): DiffReport | null {
  if (!isGitRepository(cwd)) return null;
  const maxBytes = options.maxBytes ?? 200 * 1024;
  const sections: string[] = [];
  let truncated = false;
  let omittedSensitive = 0;
  let omittedUnparseable = 0;

  const commands: Array<[string, string[], string]> = [
    ["Unstaged", ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--relative"], ":"],
    [
      "Staged",
      ["diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv", "--relative"],
      "HEAD:",
    ],
  ];
  for (const [title, args, oldRef] of commands) {
    const result = runGit(cwd, args);
    if (!result.ok || result.out.trim() === "") continue;
    const readOld = (relativePath: string): string | null => {
      const shown = runGit(cwd, ["show", oldRef + "./" + relativePath.replace(/\\/g, "/")]);
      return shown.ok ? shown.out : null;
    };
    // The named ref gives the old side: the index for an unstaged diff, HEAD
    // for a staged one. The new side of a staged diff is the index blob, not
    // the worktree, which may have moved on since staging.
    const readNew =
      title === "Staged"
        ? (relativePath: string): string | null => {
            const shown = runGit(cwd, ["show", ":./" + relativePath.replace(/\\/g, "/")]);
            return shown.ok ? shown.out : null;
          }
        : undefined;
    // One section per file. Filtering whole sections (rather than redacting a path) is the only
    // way a tracked .env can be kept out of the report: the diff body is the secret.
    const rawSections = result.out.split(/(?=^diff --git )/m).filter((section) => section.length > 0);
    for (const rawSection of rawSections) {
      const paths = diffSectionPaths(rawSection);
      // Fail closed. A section whose header this parser cannot attribute to a path is not
      // evidence that the path was safe; it is evidence that the filter did not run.
      if (paths.length === 0) {
        omittedUnparseable += 1;
        continue;
      }
      const blocked = paths.some(
        (path) =>
          isSensitivePath(path) ||
          findSecretInPath(path, options.secretRules) !== null ||
          options.excluded?.(path) === true
      );
      if (blocked) {
        omittedSensitive += 1;
        continue;
      }
      const used = Buffer.byteLength(sections.join(""), "utf8");
      const remaining = Math.max(0, maxBytes - used);
      if (remaining === 0) {
        truncated = true;
        break;
      }
      // Redact before truncating, using the diffed file's own extension: YAML, INI, shell and
      // Dockerfile rules are selected by file type. Truncating first split a credential at the
      // boundary and left its prefix unredacted.
      //
      // Unified-diff body lines begin with "+", "-" or " ". The format-aware rules are anchored
      // to the start of a line, so `+api_secret: |` and `+ENV API_KEY …` never matched and the
      // secret was written to reports/diff.md while the same bytes in parts/*.md were redacted.
      // Remove exactly one diff prefix, scan the logical file, then restore the same prefix.
      // Prefer the new name: a rename from .ts to .yaml must be scanned as YAML, not as the
    // source-code file the old header names.
    const sourcePath = paths[paths.length - 1] ?? "reports/diff.md";
      const diffLines = rawSection.split("\n");
      const diffPrefixes = diffLines.map((line) => (/^[+\- ]/.test(line) ? line[0] : ""));
      const logicalLines = diffLines.map((line, index) =>
        diffPrefixes[index] === "" ? line : line.slice(1)
      );
      const logicalRedacted = scanAndRedactSecrets(
        logicalLines.join("\n"),
        options.secretRules ?? [],
        sourcePath
      ).redacted;
      const logicalRedactedLines = logicalRedacted.split("\n");
      // Redaction preserves physical line count (it only replaces spans), but if a future rule
      // ever changes it, fall back to scanning the raw section rather than misaligning prefixes.
      const oldPath = paths.length > 1 ? (paths[0] as string) : sourcePath;
      const redactedSection = maskHunkAgainstFullFile(
        logicalRedactedLines.length === diffLines.length
          ? logicalRedactedLines
              .map((line, index) => diffPrefixes[index] + line)
              .join("\n")
          : scanAndRedactSecrets(rawSection, options.secretRules ?? [], sourcePath).redacted,
        sourcePath,
        oldPath,
        cwd,
        options.secretRules ?? [],
        readOld,
        readNew
      );
      const chunk = truncateToBytes(redactedSection, remaining);
      if (chunk.isTruncated) truncated = true;
      const fence = fenceForText(chunk.content, 3);
      sections.push(
        "## " + title + " changes\n\nRun: git " + args.join(" ") + "\n\n" +
          fence + "diff\n" + chunk.content + "\n" + fence
      );
      if (chunk.isTruncated) break;
    }
  }

  if (sections.length === 0) return null;
  const paths = new Set<string>();
  for (const section of sections) for (const path of diffSectionPaths(section)) paths.add(path);
  const header = [
    "# Uncommitted changes",
    "",
    "Generated from the repository at the moment the snapshot was written. Untracked files are not",
    "in a diff until they are added; this artifact says what git reports, not what git ignores.",
    "",
    ...(omittedSensitive > 0
      ? [
          "> " + omittedSensitive + " file section(s) omitted: their path is credential-bearing or excluded from the snapshot.",
          "",
        ]
      : []),
    ...(omittedUnparseable > 0
      ? [
          "> " + omittedUnparseable + " file section(s) omitted: their diff header could not be attributed to a path, so the sensitive-path filter could not run.",
          "",
        ]
      : []),
  ].join("\n");
  // Each section was already redacted with the diffed file's own type. Scanning the assembled
  // report again as a data file turned source expressions such as token: someVar into secrets;
  // the prose header is the only part that still needs a pass.
  const safeHeader = scanAndRedactSecrets(header, options.secretRules ?? [], "reports/diff.md").redacted;
  const footer = truncated ? ["", "> Truncated at " + maxBytes + " bytes. Run git diff for the rest."] : [];
  const text = [safeHeader, ...sections, ...footer, ""].join("\n");
  return { text, bytes: Buffer.byteLength(text, "utf8"), truncated, paths: [...paths].sort() };
}
