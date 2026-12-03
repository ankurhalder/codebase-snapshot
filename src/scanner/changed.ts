/**
 * The set of files a change touched.
 *
 * Reviewing a pull request with a model is the case this exists for: the diff is small, the
 * repository is not, and packing all of it costs a context window to answer a question about
 * four files. `--changed-since main` narrows the snapshot to what actually moved.
 *
 * The set is computed with git rather than by guessing, and every failure is an error rather
 * than an empty set: a typo in the ref would otherwise produce a snapshot of nothing, which
 * reads as "this PR changed no files" — the most expensive possible wrong answer.
 */
import { execFileSync } from "node:child_process";

export interface ChangedScopeRequest {
  /** A git ref to compare the working tree against (`main`, `HEAD~3`, a sha). */
  changedSince?: string;
  /** Only what is staged for the next commit. */
  staged?: boolean;
}

export interface ChangedScope {
  /** Repository-relative paths, POSIX separators. */
  paths: ReadonlySet<string>;
  /** The subset selected by `--staged`, whose bytes must come from the index. */
  stagedPaths: ReadonlySet<string>;
  /** Paths whose staged change is a deletion; they have no index blob to read. */
  deletedPaths: ReadonlySet<string>;
  /** How the set was produced, for the manifest and the summary line. */
  detail: string;
}

/**
 * Runs git and returns NUL-separated paths, or throws with a message worth reading.
 *
 * The output is used verbatim: git emits literal paths with `-z`, so neither `trim()` nor a
 * backslash rewrite is safe. A legal POSIX filename may begin or end with whitespace, and a
 * backslash is a legal character in a name on every platform. Both were rewritten, which made
 * the scope describe a path that does not exist — silently omitting the changed file, or worse,
 * matching a different file that did not change.
 */
function gitPaths(cwd: string, args: string[]): string[] {
  let output: string;
  try {
    output = execFileSync("git", args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? "";
    const reason = stderr.trim() || (err as Error).message;
    throw new Error(
      `Could not list changed files (git ${args.join(" ")}): ${reason}. ` +
        "A changed-files snapshot needs a git working tree and a ref that exists; " +
        "run `codebase-snapshot generate` without --changed-since to scan everything."
    );
  }
  return output.split("\0").filter((entry) => entry.length > 0);
}

/**
 * Reads one path's staged bytes from the index.
 *
 * `--staged` used to select index *paths* and then read working-tree *bytes*, so a file with
 * staged changes plus later unstaged edits was snapshotted at content that is not what the next
 * commit will contain. `git cat-file blob :<path>` returns exactly the staged object.
 *
 * Returns `null` when the path has no blob in the index (a staged deletion). The caller records
 * that as `deleted` rather than letting it disappear.
 */
export function readStagedBlob(cwd: string, relativePath: string): Buffer | null {
  try {
    return execFileSync("git", ["cat-file", "blob", `:${relativePath}`], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 512 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/**
 * Rejects a ref that git would read as an option.
 *
 * The ref is the one argument a caller can put into `git diff`'s command line, so a value
 * starting with `-` is a flag injection rather than a revision: `--changed-since=-o/etc/passwd`
 * reached git as `--output=…`, and a config file — which can be committed by a pull request and
 * is read by a CI job — is enough to supply one. A leading `-` is never a ref name (git refuses
 * to create one), so refusing it loses nothing.
 */
export function assertUsableRef(ref: string): void {
  if (ref.startsWith("-")) {
    throw new Error(
      `--changed-since must be a git ref, not an option (received ${JSON.stringify(ref)}). ` +
        "Name a branch, tag, or commit such as `main` or `HEAD~1`."
    );
  }
}

/**
 * Resolves the request into a path set.
 *
 * `--changed-since <ref>` is the working tree against that ref — committed, staged and
 * unstaged changes all count, because all three are what a reviewer is looking at — plus
 * untracked files, which `git diff` never lists and which are exactly what a new feature
 * starts with. `--staged` is the index against `HEAD`. Both together are a union.
 */

function hasHeadCommit(cwd: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd,
      stdio: ["ignore", "ignore", "ignore"],
      maxBuffer: 1024 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

export function resolveDiffBase(cwd: string, ref: string): string | null {
  assertUsableRef(ref);
  if (!hasHeadCommit(cwd)) {
    if (ref === "HEAD") return null;
    try {
      execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
        cwd,
        stdio: ["ignore", "ignore", "ignore"],
        maxBuffer: 1024 * 1024,
      });
      return ref;
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr ?? "";
      throw new Error(`Could not resolve git ref "${ref}": ${stderr.trim() || (err as Error).message}`);
    }
  }
  if (ref === "HEAD") return "HEAD";
  try {
    const base = execFileSync("git", ["merge-base", ref, "HEAD"], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
    }).trim();
    if (base.length > 0) return base;
  } catch {
    try {
      execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
        cwd,
        stdio: ["ignore", "ignore", "ignore"],
        maxBuffer: 1024 * 1024,
      });
      return ref;
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr ?? "";
      throw new Error(`Could not resolve git ref "${ref}": ${stderr.trim() || (err as Error).message}`);
    }
  }
  return ref;
}

export function resolveDiffChangedLines(
  cwd: string,
  ref: string,
  files?: readonly string[]
): Map<string, Array<[number, number]>> {
  const base = resolveDiffBase(cwd, ref);
  if (base === null) return new Map();
  const args = [
    "-c", "core.quotepath=false",
    "-c", "diff.noprefix=false",
    "-c", "diff.mnemonicPrefix=false",
    "-c", "core.fsmonitor=false",
    "diff",
    "-U0",
    "--no-color",
    "--no-ext-diff",
    "--no-renames",
    "--relative",
    base,
    ...(files === undefined || files.length === 0 ? [] : ["--", ...files]),
  ];
  let output: string;
  try {
    output = execFileSync("git", args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? "";
    throw new Error(
      "Could not read changed line ranges (git " +
        args.join(" ") +
        "): " +
        (stderr.trim() || (err as Error).message)
    );
  }
  const ranges = new Map<string, Array<[number, number]>>();
  let current: string | null = null;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      const raw = line.slice(4);
      if (raw === "/dev/null") {
        current = null;
        continue;
      }
      const withoutPrefix = raw.startsWith("b/") ? raw.slice(2) : raw;
      const path = withoutPrefix.split("\t")[0];
      current = path.length > 0 ? path : null;
      if (current !== null && !ranges.has(current)) ranges.set(current, []);
      continue;
    }
    if (current === null || !line.startsWith("@@ ")) continue;
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (match === null) continue;
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    const list = ranges.get(current) ?? [];
    if (count === 0) list.push([Math.max(1, start), Math.max(1, start)]);
    else list.push([start, start + count - 1]);
    ranges.set(current, list);
  }
  for (const list of ranges.values()) {
    list.sort((left, right) =>
      left[0] === right[0] ? left[1] - right[1] : left[0] - right[0]
    );
  }
  return ranges;
}

export function resolveChangedScope(cwd: string, request: ChangedScopeRequest): ChangedScope {
  const paths = new Set<string>();
  const stagedPaths = new Set<string>();
  const deletedPaths = new Set<string>();
  const descriptions: string[] = [];

  if (request.changedSince !== undefined) {
    assertUsableRef(request.changedSince);
    if (request.changedSince === "HEAD" && !hasHeadCommit(cwd)) {
      for (const path of gitPaths(cwd, ["ls-files", "--cached", "-z", "--"])) {
        paths.add(path);
      }
      for (const path of gitPaths(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--"])) {
        paths.add(path);
      }
      descriptions.push("changed since HEAD (unborn)");
    } else {
      let base: string | null;
      try {
        base = resolveDiffBase(cwd, request.changedSince);
      } catch (error) {
        throw new Error(
          (error as Error).message +
            " Run codebase-snapshot generate without --changed-since to scan everything."
        );
      }
      if (base !== null) {
        for (const path of gitPaths(cwd, [
          "-c", "core.quotepath=false",
          "-c", "diff.noprefix=false",
          "-c", "diff.mnemonicPrefix=false",
          "-c", "core.fsmonitor=false",
          "diff",
          "--name-only",
          "-z",
          "--relative",
          "--no-renames",
          base,
          "--",
        ])) {
          paths.add(path);
        }
      }
      for (const path of gitPaths(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--"])) {
        paths.add(path);
      }
      descriptions.push(`changed since ${request.changedSince}`);
    }
  }

  if (request.staged === true) {
    for (const path of gitPaths(cwd, [
      "-c", "core.quotepath=false",
      "diff",
      "--cached",
      "--name-only",
      "-z",
      "--relative",
      "--no-renames",
      "--",
    ])) {
      paths.add(path);
      stagedPaths.add(path);
    }
    for (const path of gitPaths(cwd, [
      "-c", "core.quotepath=false",
      "diff",
      "--cached",
      "--name-only",
      "-z",
      "--relative",
      "--no-renames",
      "--diff-filter=D",
      "--",
    ])) {
      deletedPaths.add(path);
    }
    descriptions.push("staged");
  }

  return { paths, stagedPaths, deletedPaths, detail: descriptions.join(" and ") };
}
