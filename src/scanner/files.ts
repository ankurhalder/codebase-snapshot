import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { PRESETS } from "../presets/index.js";
import { DEFAULT_SECRET_PATTERNS } from "../security/patterns.js";
import { REDACTION_MARKER, advanceStringIndex } from "../security/redact.js";
import type { DiscoveryMode, SecretRule, SkipRecord } from "../types.js";
import { verifySnapshotSignature } from "../signing.js";
import { GENERATOR_NAME, SCHEMA_VERSION } from "../version.js";
import { stripTrailingSlashes } from "../slashes.js";

export interface GitInfo {
  branch: string;
  commit: string;
  isDirty: boolean;
  /**
   * Whether `branch` came from git. In a directory that is not a repository (or on a detached
   * HEAD) the configured fallback is recorded instead, and a reader who is not told that cannot
   * distinguish "on main" from "there is no main here".
   */
  branchFromGit: boolean;
}

/** How candidate files are discovered (the type itself lives in `types.ts`). */
export type { DiscoveryMode } from "../types.js";

export function isDiscoveryMode(value: unknown): value is DiscoveryMode {
  return value === "auto" || value === "git" || value === "walk";
}

export interface CollectOptions {
  /**
   * When non-empty, only files matching at least one pattern are candidates.
   * Applied before `excludePatterns`, which then narrows the result further.
   */
  includePatterns?: string[];
  excludePatterns?: string[];
  /**
   * Emit credential-bearing files (`.env`, `*.pem`, `.npmrc`, `id_rsa`, …).
   * Default `false`: they are skipped with `reason: "sensitive-file"`.
   */
  includeSensitiveFiles?: boolean;
  /**
   * Secret rules used to scan *paths* (defaults are always applied). Pass
   * `config.secretRules` so `customPatterns` also protect file names.
   */
  secretRules?: readonly SecretRule[];
  /**
   * Top-level directory names this run is about to write — `outDir` and `tmpDir`.
   *
   * They are excluded from the scan without a `skipped[]` record because that is this tool's own
   * bookkeeping and a first run cannot have written a marker into them yet. A directory with one
   * of these *names* that carries no marker is still excluded when it is one of these paths, but
   * is an ordinary directory when it is not: dropping it silently was the bug.
   */
  toolOwnedPaths?: readonly string[];
  /**
   * How candidates are discovered: `auto` (git when usable, refusal when the
   * directory claims to be a repository but git cannot list it), `git` (require
   * git), or `walk` (walk the tree, reading the root `.gitignore` directly).
   * Defaults to the configured mode, then `auto`.
   */
  discovery?: DiscoveryMode;
  /**
   * Paths to consider even when discovery does not list them.
   *
   * `--staged` selects index paths, and a path staged for addition can be absent from the
   * working tree (an unstaged delete), while a staged deletion has no working-tree file at all.
   * Both must still reach the same include/exclude/sensitive filters as every other candidate, so
   * they are appended here rather than merged into the result by hand.
   */
  extraPaths?: readonly string[];
}

export interface CollectResult {
  files: string[];
  skipped: SkipRecord[];
}

/**
 * Every ecosystem ignore any preset can contribute.
 *
 * Callers merge the preset's ignores into `excludePatterns`, which loses the
 * provenance: a Rust preset's `target` was reported as `reason: "excluded"`,
 * implying the developer had written it, while the docs say preset ignores are
 * `default-ignore` and `excluded` means a user-supplied glob. Matching against
 * the union restores the distinction without changing the call sites.
 */
const PRESET_IGNORES: ReadonlySet<string> = new Set(
  PRESETS.flatMap((preset) => preset.exclude ?? [])
);

/** The raw text of a link when the platform can report it, else its target. */
function readLinkTarget(linkPath: string, fallback: string): string {
  try {
    return fs.readlinkSync(linkPath);
  } catch {
    return fallback;
  }
}

/**
 * How a symlink whose target cannot be resolved is reported.
 *
 * "Broken" and "points outside the repository" are both true for a link to a path that does not
 * exist outside it, and the security-relevant one wins: a link aimed out of the tree is worth
 * naming even when there is nothing there yet.
 *
 * One function for both modes. The walker answered "broken symlink" here while
 * `dropLinkedDirectories` answered "outside-root" for the same entry, so one repository produced
 * two different `skipped[]` records depending on `--discovery` — the exact class of disagreement
 * that function exists to end.
 */
function brokenLinkRecord(
  linkPath: string,
  relativePath: string,
  rootReal: string
): SkipRecord {
  const rawTarget = readLinkTarget(linkPath, linkPath);
  const resolvedFallback = path.resolve(path.dirname(linkPath), rawTarget);
  return isInside(rootReal, resolvedFallback)
    ? { path: relativePath, reason: "read-error", detail: "broken symlink" }
    : {
        path: relativePath,
        reason: "outside-root",
        detail: `link target resolves outside the scanned root (target: ${rawTarget}); not followed`,
      };
}

/** Absolute path containment, used to refuse links that leave the root. */
function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

/**
 * Ceiling on any single git listing.
 *
 * Node's default is 1 MB, which is not a lot of paths — a monorepo with a few hundred thousand
 * tracked-and-ignored entries exceeds it. The limit exists so a runaway listing cannot exhaust
 * memory, not so a legitimate one can fail; these are the sizes the sibling helpers already use.
 */
const GIT_OUTPUT_LIMIT = 68_157_440;

export function getGitInfo(cwd: string, fallbackBranch = "main"): GitInfo {
  try {
    // One subprocess, not three.
    //
    // This used to spawn `git rev-parse --abbrev-ref HEAD`, `git rev-parse HEAD` and
    // `git status --porcelain` in sequence. Process creation is the expensive part —
    // roughly 40-80 ms per spawn on Windows — and `status --porcelain=v2 --branch`
    // reports all three answers in its `# branch.*` headers.
    //
    // `--abbrev-ref HEAD` printed the literal string "HEAD" on a detached HEAD, which
    // is a normal CI state; recording it produced misleading metadata and a permanent
    // "generated on branch HEAD" warning from validate. A detached HEAD cannot name a
    // branch, so the fallback is used, and `(detached)` is how v2 spells it.
    //
    // `-z` disables C-quoting of paths, so a path containing a newline cannot be
    // mistaken for a header: parsing stops at the first record that is not a header,
    // and everything from there on is an entry, which is all `isDirty` needs.
    //
    // `execFileSync`, not `execSync`: the same call written as a command string goes through a
    // shell on this platform, so every path in the output is quoted for it and a repository
    // whose name contains shell metacharacters was misparsed. Nothing here is user input any
    // more either way, but `src/scanner/changed.ts` already runs git the direct way.
    //
    // `maxBuffer`, because the default is 1 MB and this output is *proportional to the number
    // of changed files*: on a repository with more than roughly ten thousand dirty entries
    // `git status` overflows, `execSync` throws ENOBUFS, and the catch below reported the
    // dirtiest possible tree as `isDirty: false`. Every sibling call in this file already
    // passes a limit — this one just kept Node's default.
    const output = childProcess.execFileSync(
      "git",
      ["-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch", "-z"],
      {
        cwd,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
        maxBuffer: GIT_OUTPUT_LIMIT,
      }
    );

    let branch = fallbackBranch;
    let commit = "unknown";
    let isDirty = false;
    let branchFromGit = false;

    const records = output.split("\0").flatMap((record) => record.split("\n"));
    for (const record of records) {
      if (record.length === 0) continue;
      if (!record.startsWith("# ")) {
        isDirty = true;
        break;
      }
      const oid = record.match(/^# branch\.oid (.+)$/);
      if (oid) {
        commit = oid[1] === "(initial)" ? "unknown" : oid[1];
        continue;
      }
      const head = record.match(/^# branch\.head (.+)$/);
      if (head) {
        branch = head[1] === "(detached)" ? fallbackBranch : head[1];
        branchFromGit = head[1] !== "(detached)";
      }
    }

    return { branch, commit, isDirty, branchFromGit };
  } catch (err) {
    // An overflowed buffer is *evidence*, not a failure to answer: `git status` only exceeds
    // the ceiling when it has an enormous number of entries, which is the definition of a dirty
    // tree. Reporting "clean" there was the worst possible answer, because the snapshot then
    // claims its own contents match the commit that is being described.
    const code = (err as { code?: unknown }).code;
    const isDirty = code === "ENOBUFS";
    return { branch: fallbackBranch, commit: "unknown", isDirty, branchFromGit: false };
  }
}

/**
 * Names ignored by convention, everywhere in the tree.
 *
 * `snapshot` and `snapshot.tmp` used to be here, which meant a directory a user happened to call
 * `snapshot` was ignored at any depth — cost free while it was also silently dropped, but wrong:
 * it is a normal directory unless it is this tool's output, and this tool's output is recognised
 * by its ownership marker and by the exact `outDir`/`tmpDir` a run is writing, not by its name.
 * Those names are handled by {@link makeToolOwnedDecider} now.
 */
const DEFAULT_IGNORED_DIRS = [
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "coverage",
  "out",
];

const DEFAULT_IGNORED_FILES = [
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "composer.lock",
];

/**
 * Credential-bearing files. They are skipped by default: no default secret
 * pattern can reliably mask a private key or a registry token, and these files
 * were previously emitted verbatim into `parts/*.md`.
 */
const SENSITIVE_BASENAME =
  /^(?:\.env(?:[._-][A-Za-z0-9_-]{0,64}){0,8}|\.env(?:backup|bak|old|orig|copy|save)|\.envrc|\.npmrc(?:\.[A-Za-z0-9_-]+)?|\.yarnrc(?:\.yml)?|\.netrc(?:\.[A-Za-z0-9_-]+)?|\.git-credentials|\.htpasswd|\.pgpass|\.pypirc|\.vault-token|vault[-_]agent[-_]token|\.composer-auth\.json|auth\.json|application_default_credentials\.json|id_[a-z0-9_]+(?:\.[A-Za-z0-9_-]+)?|credentials(?:\.(?:json|ya?ml|toml))?|service[-_]?account(?:\.[a-z0-9_-]+){0,8}\.json|secrets?\.(?:json|ya?ml|toml)|env|[A-Za-z0-9_-]{1,64}\.env)$/i;
const SENSITIVE_PATH =
  /(?:^|\/)\.(?:aws|ssh|gnupg)\/|(?:^|\/)\.docker\/config\.json$|(?:^|\/)\.kube\/config$|(?:^|\/)\.config\/gcloud\/|(?:^|\/)\.composer\/|(?:^|\/)\.terraform\/credentials\.tfrc\.json$/i;
const SENSITIVE_EXT = /\.(?:pem|key|p12|pfx|jks|keystore|ppk|asc|kdbx|tfstate|tfvars)$/i;
/**
 * Directories where a "template" suffix does not make a credential a template.
 *
 * `.ssh/id_rsa.example` may be a real key someone renamed, and the path-based rules only match
 * the unsuffixed name. A checked-in `.env.example` stays exempt; an example inside a credential
 * directory is still excluded.
 */
const CREDENTIAL_DIRECTORY =
  /(?:^|\/)\.(?:aws|ssh|gnupg|kube|docker|terraform)\/|(?:^|\/)\.config\/gcloud\//i;

/**
 * A template marker as the final or penultimate segment: `name.example`, `name.sample.json`.
 *
 * The previous spelling was unanchored, and `replace(..., "gi")` removed `.example` from the
 * *middle* of a name too: `id_rsa.example.pem` became `id_rsa.pem`, so the exemption below called
 * a real private key a template and emitted it.
 */
const TEMPLATE_SUFFIX =
  /^(.*)\.(?:example|sample|template|dist)(\.(?:json|ya?ml|toml|ini|txt|md|properties|conf|cfg))?$/i;

/**
 * Editor, backup and download leftovers that hide a sensitive name behind a
 * suffix: `.env~` (Emacs), `.env.swp` (vi), `.npmrc.bak`, `.credentials.old`.
 * The deny list is spelled with `$` anchors, so without this normalisation one
 * keystroke of renaming disabled it entirely.
 */
const BACKUP_SUFFIX = /(?:~|\.(?:bak|backup|old|orig|save|copy|swp|swo|tmp|part))$/i;

/**
 * Normalises a file name before deny-list matching.
 *
 * - Trailing spaces and dots are legal in the Windows namespace and are ignored
 *   by Win32 path resolution, so `.npmrc ` *is* `.npmrc`.
 * - Backup suffixes are stripped until stable: `.env.bak~` → `.env`.
 */
function normaliseName(name: string): string {
  let normalised = name.trim().replace(/[. ]+$/, "");
  let previous = "";
  while (previous !== normalised) {
    previous = normalised;
    normalised = normalised.replace(BACKUP_SUFFIX, "");
  }
  return normalised;
}

const matchesSensitiveList = (posixPath: string, base: string): boolean =>
  SENSITIVE_BASENAME.test(base) ||
  SENSITIVE_PATH.test(posixPath) ||
  SENSITIVE_EXT.test(base);

export function isSensitivePath(relativePath: string): boolean {
  const posixPath = relativePath.replace(/\\/g, "/");
  const raw = posixPath.split("/").pop() ?? posixPath;
  const base = normaliseName(raw);
  // The path rules are anchored to the unsuffixed name (`.kube/config$`). Matching the original
  // path let `.kube/config.bak` and `.docker/config.json~` through even though `normaliseName`
  // had already stripped the suffix for the basename rules.
  const normalisedPath = posixPath.includes("/")
    ? posixPath.slice(0, posixPath.lastIndexOf("/") + 1) + base
    : base;

  if (!CREDENTIAL_DIRECTORY.test(normalisedPath) && templateOfCredentialFile(normalisedPath, base)) {
    return false;
  }

  return matchesSensitiveList(normalisedPath, base);
}

/**
 * True when `base` is a *template of a credential file*, not a credential.
 *
 * The exemption exists for `credentials.example.json` and `.env.example`: a checked-in example is
 * meant to be read. It applies only when the marker is the final suffix, because a key can carry
 * a template word earlier in its name: `id_rsa.example.pem` and `certs/server.sample.key` stay
 * sensitive, while `id_rsa.template` and `.env.example` are templates.
 */
function templateOfCredentialFile(posixPath: string, base: string): string | null {
  // The marker must be the *last* suffix. `id_rsa.example.pem` is a private key whose stem
  // happens to contain a template word; `id_rsa.template` is a template of one.
  const match = TEMPLATE_SUFFIX.exec(base);
  if (match === null) return null;
  const stripped = `${match[1] ?? ""}${match[2] ?? ""}`;
  if (SENSITIVE_EXT.test(stripped)) return null;
  return matchesSensitiveList(posixPath, stripped) ? stripped : null;
}

/**
 * Rules used for path scanning when a caller does not pass `secretRules`.
 *
 * `resolveConfig` registers the resolved set (defaults + `customPatterns`), so
 * every `collectFiles` call in the same run sees custom rules without each call
 * site having to thread them; an explicit `options.secretRules` always wins.
 */


/**
 * Global copies of the rule patterns, compiled once per rule object.
 *
 * `findSecretInPath` runs on every candidate path, every skipped path, every layer and
 * kind name, and every string in every AST summary. It allocated 30+ new `RegExp`
 * objects on each call: on a 2,000-file repository with 20 identifiers per file that is
 * over a million compilations for a single run. A `RegExp` is immutable in everything
 * but `lastIndex`, so one global copy per rule is safe to share as long as the index is
 * reset before each scan — which the loop below does.
 */
const GLOBAL_PATTERNS = new WeakMap<RegExp, RegExp>();

/**
 * Compiled globs, keyed by the pattern they were built from.
 *
 * The key is the caller's string, not the translated source, so two spellings that normalise to
 * the same RegExp (`./src/**` and `src/**`) cost one entry each — which is what the caller wrote
 * and therefore what the error message has to name.
 */
const GLOB_REGEX_CACHE = new Map<string, RegExp>();
/** Compiled `.gitignore` patterns, keyed by the rule's pattern text. */
const GITIGNORE_REGEX_CACHE = new Map<string, RegExp>();

/**
 * Ceiling on either cache.
 *
 * Entries are pure functions of a short string, so the size is bounded by how many distinct
 * patterns a repository writes, not by how long the process runs. The cap exists so a process
 * that is fed generated patterns cannot grow without limit; clearing is always safe.
 */
const REGEX_CACHE_LIMIT = 4096;

function rememberCompiled(cache: Map<string, RegExp>, key: string, value: RegExp): void {
  if (cache.size >= REGEX_CACHE_LIMIT) cache.clear();
  cache.set(key, value);
}


function globalPattern(pattern: RegExp): RegExp {
  let compiled = GLOBAL_PATTERNS.get(pattern);
  if (compiled === undefined) {
    // A fresh global copy: the shared rule patterns are deliberately stateless
    // (no `g`), and `exec` on a non-global regex never advances `lastIndex` —
    // looping it directly returns the same match forever.
    compiled = new RegExp(pattern.source, `${pattern.flags.replace(/[gy]/g, "")}g`);
    GLOBAL_PATTERNS.set(pattern, compiled);
  }
  return compiled;
}

const DEFAULT_PATH_RULES: SecretRule[] = [...DEFAULT_SECRET_PATTERNS];

/**
 * The rules a *path* is scanned with.
 *
 * `config.secretRules` is already the complete list — the built-ins followed by the custom rules,
 * or only the custom rules when `secrets.disableDefaultPatterns` is set. Prepending the built-ins
 * here a second time allocated a fresh 60-element array and ran all 30 built-in patterns twice for
 * every file path, every skip record and every AST summary string, and it made
 * `disableDefaultPatterns` a no-op for paths while it worked for content — the same setting
 * behaving two ways depending on what it was scanning.
 *
 * An explicit empty list therefore means exactly that: nothing is masked. Only `undefined` — the
 * caller did not resolve a rule list at all — falls back to the built-ins.
 */
function pathScanRules(extraRules: readonly SecretRule[] | undefined): readonly SecretRule[] {
  if (extraRules === undefined) return DEFAULT_PATH_RULES;
  return extraRules;
}

/**
 * Reports a secret-shaped value in a *path*.
 *
 * File names are emitted verbatim into `project-tree.md`, `navigation.md`,
 * `manifest.files[].relativePath`, the `## Skipped` table of the audit and
 * `skipped[].path`, so a token in a name leaks exactly like a token in a body —
 * and content redaction never sees it.
 *
 * `extraRules` are the caller's custom patterns. A `valueGroup` rule is masked
 * whole here: a path has no `key: value` context to anchor on.
 */
export function findSecretInPath(
  relativePath: string,
  extraRules?: readonly SecretRule[]
): { rules: string[]; masked: string } | null {
  const posixPath = relativePath.replace(/\\/g, "/");
  const spans: Array<{ start: number; end: number }> = [];
  const rules: string[] = [];

  for (const { rule, pattern } of pathScanRules(extraRules)) {
    const scan = globalPattern(pattern);
    scan.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = scan.exec(posixPath)) !== null) {
      if (match[0].length === 0) {
        scan.lastIndex = advanceStringIndex(posixPath, match.index, scan.unicode);
        continue;
      }
      spans.push({ start: match.index, end: match.index + match[0].length });
      if (!rules.includes(rule)) rules.push(rule);
    }
  }
  if (spans.length === 0) return null;

  // Union merge: overlapping matches produce one marker, never a fragment.
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ start: span.start, end: span.end });
  }

  let out = "";
  let cursor = 0;
  for (const span of merged) {
    out += posixPath.slice(cursor, span.start);
    out += REDACTION_MARKER;
    cursor = span.end;
  }
  out += posixPath.slice(cursor);

  return { rules, masked: out };
}

/**
 * Masks the path of every skip record, whatever its reason.
 *
 * `findSecretInPath` was only consulted on the `sensitive-path` route, so a
 * credential-bearing *name* was masked when the reason was `sensitive-path` and
 * emitted raw when the reason was anything else — `certs/AKIA….key` reached
 * `manifest.skipped[].path` and the audit table as a `sensitive-file` skip.
 * Masking in one pass here keeps every future reason covered too; `reason` and
 * `detail` are preserved untouched.
 */
export function maskSkipPaths(
  records: readonly SkipRecord[],
  extraRules?: readonly SecretRule[]
): SkipRecord[] {
  return records.map((record) => {
    const hit = findSecretInPath(record.path, extraRules);
    // `detail` names the link target or the exclude pattern, so it can carry the
    // same token the path did — it is emitted into the manifest, the audit table
    // and `explain`, so it is masked with the same rules.
    const detail = record.detail ? findSecretInPath(record.detail, extraRules) : null;
    return {
      ...record,
      path: hit ? hit.masked : record.path,
      ...(detail ? { detail: detail.masked } : {}),
    };
  });
}

/**
 * Ceilings on a glob's branching, before it is translated into a backtracking RegExp.
 *
 * The glob language has no timeout. `{?,?,?}` repeated twenty-five times compiled to twenty-five
 * nested alternatives and froze the MCP main thread on any path without the final `!`; a chain of
 * `*a` does the same with stars. These are the same conservative bounds `unsafeRegExpReason`
 * applies to caller-supplied regexes, expressed in the glob language.
 */
const MAX_GLOB_LENGTH = 512;
const MAX_GLOB_WILDCARDS = 4;
const MAX_GLOB_BRACE_GROUPS = 8;
const MAX_GLOB_ALTERNATIVES = 32;

export function globComplexityReason(glob: string): string | null {
  if (glob.length > MAX_GLOB_LENGTH) {
    return `it is longer than ${MAX_GLOB_LENGTH} characters`;
  }
  let wildcards = 0;
  let braceGroups = 0;
  let braceDepth = 0;
  let groupAlternatives = 1;
  let alternativesProduct = 1;
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === "*" || char === "?") {
      // A run of stars is one wildcard expression. Counting every character in "**" as a
      // separate wildcard rejected ordinary cross-directory patterns such as
      // **/a/**/b/* while adding no safety: the run compiles to one [^/]* or .* term.
      if (char === "*") {
        while (index + 1 < glob.length && glob[index + 1] === "*") index += 1;
      }
      wildcards += 1;
      if (wildcards > MAX_GLOB_WILDCARDS) {
        return `it chains more than ${MAX_GLOB_WILDCARDS} wildcard expressions`;
      }
      continue;
    }
    if (char === "{") {
      braceGroups += 1;
      braceDepth += 1;
      if (braceGroups > MAX_GLOB_BRACE_GROUPS) {
        return `it chains more than ${MAX_GLOB_BRACE_GROUPS} brace groups`;
      }
      if (braceDepth === 1) groupAlternatives = 1;
      continue;
    }
    if (char === "}" && braceDepth > 0) {
      braceDepth -= 1;
      if (braceDepth === 0) {
        // Alternatives multiply across groups; summing them let eight groups of five pass
        // this guard and compile to 312,500 regex paths.
        alternativesProduct *= groupAlternatives;
        if (alternativesProduct > MAX_GLOB_ALTERNATIVES) {
          return `it expands to more than ${MAX_GLOB_ALTERNATIVES} brace alternatives`;
        }
        groupAlternatives = 1;
      }
      continue;
    }
    if (char === "," && braceDepth === 1) groupAlternatives += 1;
  }
  return null;
}

/**
 * Translates a glob (`**`, `*`, `?`, `{a,b}`, `[abc]`) into a RegExp. A pattern
 * without a leading `/` matches at any depth, mirroring `.gitignore` semantics.
 *
 * Brace groups and character classes are supported because they are what people
 * actually write: `*.{ts,tsx}` previously matched nothing at all, since `{` and
 * `}` were escaped as literals.
 *
 * Compiled once per distinct pattern. `matchesExclude` calls this for every
 * (file, include), (file, exclude), (file, layer rule) and (file, kind rule)
 * pair, so a 20 000-file repository with 55 patterns compiled over a million
 * identical RegExp objects per run. The result is a pure function of the string,
 * so the cache cannot change an answer.
 */
export function globToRegExp(glob: string): RegExp {
  const cached = GLOB_REGEX_CACHE.get(glob);
  if (cached !== undefined) return cached;
  const complexity = globComplexityReason(glob);
  if (complexity !== null) {
    throw new Error(
      `"${glob}" is too complex to match safely: ${complexity}. Narrow the glob, or use a literal path.`
    );
  }

  const normalized = stripTrailingSlashes(glob.replace(/\\/g, "/").replace(/^\.\//, ""));
  const anchored = normalized.startsWith("/");
  const body = anchored ? normalized.slice(1) : normalized;

  const prefix = anchored || body.includes("/") ? "^" : "(?:^|.*/)";
  let compiled: RegExp;
  try {
    compiled = new RegExp(`${prefix}${globBodyToRegExp(body, true)}(?:/.*)?$`);
  } catch (error) {
    // A glob this tool cannot compile is a configuration mistake — an out-of-order range such as
    // `[z-a]` — and silently matching nothing would quietly exclude no files while the developer
    // believes they excluded some. Rule 1: say so.
    throw new Error(
      `"${glob}" is not a valid glob: ${(error as Error).message}. ` +
        'A character class must be ascending, as in "[a-z]".'
    );
  }
  rememberCompiled(GLOB_REGEX_CACHE, glob, compiled);
  return compiled;
}

/** One level of brace nesting, which covers `*.{ts,tsx}` and `src/{app,lib}/**`. */
function globBodyToRegExp(body: string, allowBraces: boolean): string {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const char = body[i];

    if (char === "*") {
      if (body[i + 1] === "*") {
        i += 1;
        // `**` has a cross-directory meaning only as a whole path segment. Everywhere else it is
        // two stars in one name, which is `[^/]*` — translating it to `.*` made `src/a**b.ts`
        // match `src/a/x/b.ts` and quietly included files the pattern never named.
        // `i` now points at the second `*`, so the character before the pair is `i - 2`.
        const startsSegment = i - 2 < 0 || body[i - 2] === "/";
        if (startsSegment && body[i + 1] === "/") {
          i += 1;
          // Zero or more *complete* segments; `.*` also matched an empty one (`a//b`).
          out += "(?:[^/]+/)*";
        } else if (startsSegment && i + 1 === body.length) {
          out += ".*";
        } else {
          out += "[^/]*";
        }
      } else {
        out += "[^/]*";
      }
      continue;
    }

    if (char === "?") {
      out += "[^/]";
      continue;
    }

    if (char === "{" && allowBraces) {
      const close = findClosing(body, i, "{", "}");
      if (close !== -1) {
        const alternatives = body
          .slice(i + 1, close)
          .split(",")
          .map((part) => globBodyToRegExp(part.trim(), false));
        if (alternatives.length > 1) {
          out += `(?:${alternatives.join("|")})`;
          i = close;
          continue;
        }
      }
    }

    if (char === "[") {
      const close = body.indexOf("]", i + 1);
      if (close !== -1 && close > i + 1) {
        const inner = body.slice(i + 1, close);
        const negated = inner.startsWith("!") || inner.startsWith("^");
        const chars = negated ? inner.slice(1) : inner;
        // `-` keeps range semantics; everything else that is special is escaped.
        const safe = chars.replace(/[\\^\]]/g, (value) => `\\${value}`);
        out += negated ? `[^/${safe}]` : `[${safe}]`;
        i = close;
        continue;
      }
    }

    out += "\\^$.|+()[]{}".includes(char) ? `\\${char}` : char;
  }
  return out;
}

function findClosing(body: string, start: number, open: string, close: string): number {
  let depth = 0;
  for (let i = start; i < body.length; i++) {
    if (body[i] === open) depth += 1;
    else if (body[i] === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Path exclusion with proper segment semantics.
 *
 * A plain (non-glob) pattern matches a whole path segment sequence, so
 * `"test"` matches `test/a.ts` and `src/test/b.ts` but **not** `contest/entry.ts`
 * (the previous implementation was a raw `String.includes`).
 */
export function matchesExclude(relativePath: string, pattern: string): boolean {
  const posixPath = relativePath.replace(/\\/g, "/");
  const cleaned = stripTrailingSlashes(pattern.replace(/\\/g, "/").replace(/^\.\//, "")).trim();
  if (!cleaned) return false;

  if (/[*?{[]/.test(cleaned)) {
    return globToRegExp(cleaned).test(posixPath);
  }

  return (
    posixPath === cleaned ||
    posixPath.startsWith(`${cleaned}/`) ||
    posixPath.includes(`/${cleaned}/`) ||
    posixPath.endsWith(`/${cleaned}`)
  );
}

interface GitignoreRule {
  pattern: string;
  negated: boolean;
  dirOnly: boolean;
}

/**
 * Removes the trailing spaces gitignore(5) says are insignificant.
 *
 * A trailing space is only significant when it is escaped, so `name\ ` keeps its
 * space and `name ` does not. Walking back from the end and counting the
 * preceding backslashes is what distinguishes the two: an odd count means the
 * space itself is escaped.
 */
function trimUnescapedTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) {
    let backslashes = 0;
    for (let i = end - 2; i >= 0 && line[i] === "\\"; i--) backslashes += 1;
    if (backslashes % 2 === 1) break;
    end -= 1;
  }
  return line.slice(0, end);
}

/**
 * Parses `<dir>/.gitignore` into ordered rules. A missing or unreadable file has none.
 *
 * Only the rules are returned, not a matcher, because a matcher needs the directory it was read
 * for: nested `.gitignore` files were ignored entirely, so a `dist/` rule inside `packages/foo`
 * had no effect in a non-git checkout while git honoured it — the same repository produced two
 * different snapshots depending on whether `.git` was readable.
 *
 * The line grammar follows gitignore(5) rather than "trim and look at the first character":
 * `\#` and `\!` are literal leading characters, not a comment and not a negation, and a trailing
 * space only counts when it is backslash-escaped. Treating them as ordinary characters made a
 * `walk` scan include files that git ignores.
 */
function readGitignoreRules(dir: string): GitignoreRule[] {
  const gitignorePath = path.join(dir, ".gitignore");
  let raw: string;
  try {
    raw = fs.readFileSync(gitignorePath, "utf8");
  } catch {
    return [];
  }

  const rules: GitignoreRule[] = [];
  for (const rawLine of raw.split("\n")) {
    const line = trimUnescapedTrailingSpaces(rawLine.replace(/\r$/, ""));
    if (!line) continue;
    // An unescaped `#` opens a comment; `\#` is the literal character.
    if (line.startsWith("#")) continue;

    let negated = false;
    let pattern = line;
    if (pattern.startsWith("!")) {
      negated = true;
      pattern = pattern.slice(1);
    } else if (pattern.startsWith("\\#") || pattern.startsWith("\\!")) {
      // Escape consumed: the remaining pattern is a literal `#` or `!`.
      pattern = pattern.slice(1);
    }

    const dirOnly = pattern.endsWith("/");
    if (dirOnly) pattern = pattern.slice(0, -1);
    if (pattern) rules.push({ pattern, negated, dirOnly });
  }
  return rules;
}

/** Escapes one literal character for use inside a RegExp body. */
function escapeRegExpChar(character: string): string {
  return /[\\^$.*+?()[\]{}|/]/.test(character) ? `\\${character}` : character;
}

/**
 * Matches `target` against one gitignore pattern, with gitignore's own semantics.
 *
 * This used to be reached only when the pattern contained a backslash; every other pattern was
 * handed to `matchesExclude`, which is a *different* language. Two whole classes of rule were
 * therefore wrong in `walk` mode, and both are fixed by using this matcher unconditionally:
 *
 * - **Root-anchored rules never matched.** `readGitignoreRules` keeps the leading `/`, and
 *   `matchesExclude` compares it against a path that has no leading slash, so `/build`
 *   could not equal `build`, could not prefix `build/x`, and could not appear between two
 *   slashes. A `/secret-notes.txt` rule silently kept its file in the snapshot.
 * - **Unanchored rules with an inner slash matched too deep.** gitignore(5) anchors a pattern
 *   that contains a non-trailing `/` to the directory holding the `.gitignore`, so `doc/frotz`
 *   ignores the top-level `doc/frotz` only. `matchesExclude` matched `a/doc/frotz` as well.
 *
 * `anchored || body.includes("/")` below is exactly that rule, so this function is the whole
 * of gitignore matching and `matchesExclude` is left to configuration excludes, where "match
 * at any depth" is the documented behaviour.
 */
function matchGitignorePattern(target: string, pattern: string): boolean {
  let compiled = GITIGNORE_REGEX_CACHE.get(pattern);
  if (compiled === undefined) {
    compiled = compileGitignorePattern(pattern);
    rememberCompiled(GITIGNORE_REGEX_CACHE, pattern, compiled);
  }
  return compiled.test(target);
}

/**
 * Compiles one `.gitignore` pattern, once.
 *
 * A pattern whose character class is out of order (`[z-a]`) used to throw a raw `SyntaxError` out
 * of `new RegExp` and kill the whole scan — one stray line in a `.gitignore` and no command that
 * touches the tree would run. git itself answers "no match" for an invalid bracket expression
 * (that is what POSIX `fnmatch` does), so a pattern that cannot compile becomes `/ $^ /` — a
 * RegExp that matches nothing — rather than an error. This is fidelity to the file format, not a
 * silent fallback: the pattern is a *user's* file this tool reads, and its own tool ignores that
 * line too.
 */
function compileGitignorePattern(pattern: string): RegExp {
  // A .gitignore is repository input too, and this compiler has the same backtracking shape as
  // globToRegExp. A pattern beyond the branch budget matches nothing rather than freezing the scan;
  // git itself answers "no match" for a pattern it cannot use.
  if (globComplexityReason(pattern) !== null) return /$^/;
  const anchored = pattern.startsWith("/");
  const body = anchored ? pattern.slice(1) : pattern;
  let source = "";
  for (let i = 0; i < body.length; i++) {
    const character = body[i];
    if (character === "\\") {
      const next = body[i + 1];
      if (next !== undefined) {
        source += escapeRegExpChar(next);
        i += 1;
      } else {
        source += "\\\\";
      }
      continue;
    }
    if (character === "*") {
      if (body[i + 1] === "*") {
        i += 1;
        if (body[i + 1] === "/") {
          i += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
      continue;
    }
    if (character === "?") {
      source += "[^/]";
      continue;
    }
    // `[abc]`, `[!abc]`, `[0-9]`: a character class is part of gitignore's pattern language,
    // and escaping the brackets made every rule that used one match nothing at all —
    // `*.[oa]`, `[Tt]humbs.db` and `log[0-9].txt` were ignored in `walk` mode while the same
    // rules worked in `git` mode. Parsed exactly like `globBodyToRegExp` does, so the two
    // matchers cannot disagree about what a class means.
    if (character === "[") {
      const close = body.indexOf("]", i + 1);
      if (close !== -1 && close > i + 1) {
        const inner = body.slice(i + 1, close);
        const negated = inner.startsWith("!") || inner.startsWith("^");
        const chars = negated ? inner.slice(1) : inner;
        // `-` keeps range semantics; everything else that is special is escaped.
        const safe = chars.replace(/[\\^\]]/g, (value) => `\\${value}`);
        source += negated ? `[^/${safe}]` : `[${safe}]`;
        i = close;
        continue;
      }
    }
    source += escapeRegExpChar(character);
  }
  const prefix = anchored || body.includes("/") ? "^" : "(?:^|.*/)";
  try {
    return new RegExp(`${prefix}${source}(?:/.*)?$`);
  } catch {
    return /$^/;
  }
}

/** One `.gitignore` file together with the directory it governs, relative to the scan root. */
interface GitignoreLayer {
  prefix: string;
  rules: readonly GitignoreRule[];
}

/**
 * Whether one rule ignores `scoped`.
 *
 * A pattern ending in `/` matches a **directory** and everything below it. The old
 * code reduced the candidate to its first path segment (`scoped.replace(/\/.*$/, "")`),
 * so `public/build/app.js` became `public` — a string that can never equal the rule's
 * `public/build`, which meant a multi-segment directory rule never matched in `walk`
 * mode and the directory it ignored was scanned back into the snapshot. A directory
 * rule is now tried against every directory prefix of the candidate, and against the
 * candidate itself only when the candidate *is* a directory — so `build/` no longer
 * drops a regular file named `build`.
 */
function matchesGitignoreRule(
  rule: GitignoreRule,
  scoped: string,
  isDirectory: boolean
): boolean {
  if (!rule.dirOnly) return matchGitignorePattern(scoped, rule.pattern);
  // A directory rule governs the directory itself, never a file below it. Git ignores a
  // directory's contents by refusing to descend; `walkDirectory` prunes the same way, so
  // testing ancestor prefixes for a *file* only created a second, wrong path to the same
  // verdict: `!src/` un-ignored every `*.secret` inside `src/`, which git keeps ignored.
  // The match above the `isDirectory` check also keeps a regular file named `build` from
  // matching `build/`.
  return isDirectory && matchGitignorePattern(scoped, rule.pattern);
}

/**
 * Whether the accumulated `.gitignore` layers ignore `relativePath`, or `null` for no opinion.
 *
 * The deepest layer with an opinion wins, which is git's precedence rule: a pattern in a nested
 * `.gitignore` overrides the same path in an ancestor's, in both directions.
 */
function gitignoreVerdict(
  layers: readonly GitignoreLayer[],
  relativePath: string,
  isDirectory: boolean
): boolean | null {
  let verdict: boolean | null = null;

  for (const layer of layers) {
    let scoped: string;
    if (layer.prefix === "") {
      scoped = relativePath;
    } else if (relativePath.startsWith(`${layer.prefix}/`)) {
      scoped = relativePath.slice(layer.prefix.length + 1);
    } else {
      // A nested rule never governs paths outside its own directory.
      continue;
    }

    let layerVerdict: boolean | null = null;
    for (const rule of layer.rules) {
      if (matchesGitignoreRule(rule, scoped, isDirectory)) layerVerdict = !rule.negated;
    }
    if (layerVerdict !== null) verdict = layerVerdict;
  }

  return verdict;
}

/** The output-directory name this tool has always used, for callers that name no other. */
const DEFAULT_TOOL_DIR_NAMES: readonly string[] = ["snapshot"];

/**
 * The directory names whose crash leftovers belong to this tool.
 *
 * The atomic swap leaves `${outDir}.backup-<pid>-<ts>` and, across a device boundary, an
 * `${outDir}.partial-<pid>-<ts>` copy. Both are previously generated content or a half-finished
 * copy of it — never the developer's source — and both used to be recognised by the hardcoded
 * prefix `snapshot.backup-` alone. With `outDir: ".context"` that check never fired, so an
 * interrupted run left a directory of snapshot parts that the *next* run scanned back in as user
 * source code. The names come from the resolved configuration now, so they follow the setting.
 */
function toolDirNamesFor(toolOwnedPaths: Iterable<string>): string[] {
  const names = new Set(DEFAULT_TOOL_DIR_NAMES);
  for (const entry of toolOwnedPaths) {
    const base = stripTrailingSlashes(entry.replace(/\\/g, "/")).split("/").pop();
    if (base !== undefined && base.length > 0) names.add(base);
  }
  return [...names];
}

/** True when one path segment names a backup or partial-swap directory of this tool. */
function isToolLeftoverName(name: string, dirNames: readonly string[]): boolean {
  for (const dirName of dirNames) {
    if (name.startsWith(`${dirName}.backup-`) || name.startsWith(`${dirName}.partial-`)) {
      return true;
    }
  }
  return false;
}

/**
 * Explains *why* a path is in the built-in ignore list, or `null` when it is not.
 *
 * Returning the reason instead of a bare boolean is what lets the manifest say
 * "this file exists but was skipped, and here is the rule" — a directory named
 * `out` or `build` used to drop real source silently and inexplicably. Exported
 * so `explain` can report the real reason instead of `not-discovered`.
 *
 * `toolDirNames` is the output/staging directory names the caller resolved, so the
 * leftover rule follows a custom `outDir` instead of the literal `snapshot`.
 */
export function defaultIgnoreReason(
  relativePath: string,
  toolDirNames: readonly string[] = DEFAULT_TOOL_DIR_NAMES
): string | null {
  const posixPath = relativePath.replace(/\\/g, "/");
  const parts = posixPath.split("/");
  for (let i = 0; i < parts.length - 1; i++) {
    if (DEFAULT_IGNORED_DIRS.includes(parts[i])) {
      return `built-in ignore: directory "${parts[i]}"`;
    }
    // A crashed atomic swap can leave `<outDir>.backup-<pid>-<ts>` behind; scanning our own
    // leftovers back into the next snapshot is never intended.
    if (isToolLeftoverName(parts[i], toolDirNames)) {
      return `built-in ignore: leftover snapshot backup "${parts[i]}"`;
    }
  }
  const base = parts[parts.length - 1];
  if (DEFAULT_IGNORED_FILES.includes(base)) {
    return `built-in ignore: filename "${base}"`;
  }
  // A leftover can also be the *last* segment, because a directory that held nothing but its
  // marker is still an entry of its own.
  if (isToolLeftoverName(base, toolDirNames)) {
    return `built-in ignore: leftover snapshot backup "${base}"`;
  }
  return null;
}

/** One commit, as the brief shows it: the subject and the why in the body. */
export interface CommitRecord {
  subject: string;
  /** The body, whitespace collapsed and capped; empty when the commit had none. */
  body: string;
}

const COMMIT_BODY_LIMIT = 400;

/**
 * Cuts prose at a sentence boundary, never mid-word.
 *
 * The first cut used `slice` and produced bodies ending in "…and the bui…", which reads as a
 * truncated file rather than an edited quotation. Falls back to the last space, and only then
 * to a hard cut, so a single long token cannot defeat it.
 */
function truncateAtSentence(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const window = text.slice(0, limit);
  const sentence = Math.max(window.lastIndexOf(". "), window.lastIndexOf("; "));
  if (sentence > limit / 3) return window.slice(0, sentence + 1).trim();
  const space = window.lastIndexOf(" ");
  if (space > limit / 3) return window.slice(0, space).trim() + "…";
  return window.trim() + "…";
}

/**
 * The last `limit` commits, newest first; empty when git cannot answer.
 *
 * Feeds the "what came before" section of `PROMPT.md`. The subject alone says what changed; the
 * body usually says why, which is the part a reader can verify. A repository with no readable
 * history gets no history section rather than an invented one, so the caller is told whether the
 * list is empty and the brief says so in words.
 */
export function recentCommits(cwd: string, limit = 10): CommitRecord[] {
  try {
    const stdout = childProcess.execFileSync(
      "git",
      // \x1f between fields and \x1e between records: neither can appear in a commit message, so
      // the parse cannot be confused by a message that contains a newline or a dash.
      ["-c", "core.fsmonitor=false", "log", "-n", String(limit), "--pretty=format:%s%x1f%b%x1e", "--no-color"],
      {
        cwd,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
        maxBuffer: GIT_OUTPUT_LIMIT,
      }
    );
    return stdout
      .split("\x1e")
      .map((record) => record.replace(/^\n+/, ""))
      .filter((record) => record.length > 0)
      .map((record) => {
        const separator = record.indexOf("\x1f");
        const subject = separator === -1 ? record : record.slice(0, separator);
        const rawBody = separator === -1 ? "" : record.slice(separator + 1);
        const body = rawBody
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .join(" ")
          // A commit body can quote a markdown table; its pipes are noise in prose and read as
          // syntax the brief does not otherwise use.
          .replace(/\s*\|\s*/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        return {
          subject: subject.trim(),
          body: truncateAtSentence(body, COMMIT_BODY_LIMIT),
        };
      })
      .filter((commit) => commit.subject.length > 0);
  } catch {
    return [];
  }
}

/**
 * Lists paths git ignores, one entry per ignored directory (`--directory`
 * collapses them so `node_modules/` is a single line).
 *
 * They are needed because `--exclude-standard` hides them from the candidate
 * listing, which left a gitignored `.env` with no `skipped[]` record at all —
 * the manifest claimed nothing had been dropped.
 */
function listIgnoredPaths(cwd: string): string[] {
  try {
    const stdout = childProcess.execFileSync(
      "git",
      ["-c", "core.fsmonitor=false", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
      {
        cwd,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
        maxBuffer: GIT_OUTPUT_LIMIT,
      }
    );
    return stdout
      .split("\0")
      .filter((entry) => entry.length > 0)
      .map((entry) => entry.replace(/\\/g, "/"));
  } catch {
    return [];
  }
}

/**
 * True when a path belongs to this tool's own output rather than to the user.
 *
 * A run used to record its own output directory in `skipped[]` — run 1 skipped
 * nothing, run 2 skipped `snapshot` — so two identical runs produced different
 * manifests, and the monolith (which embeds the manifest) changed size with
 * them. A `--max-monolith-bytes` picked from run 1 could then flip a file off on
 * run 2. Output and crash leftovers are therefore excluded without a `skipped[]`
 * record, *provided the directory actually carries this tool's marker*, so two
 * identical runs stay identical.
 *
 * The name alone is not enough, and used to be treated as though it were. Every
 * directory called `snapshot`, `snapshot.tmp` or `snapshot.backup-*` was dropped
 * at any depth, so a directory the user committed under that name vanished from
 * the snapshot with nothing recorded anywhere — the opposite lie to the one the
 * `skipped[]` record exists to prevent. A directory with no marker is now an
 * ordinary directory: its contents are scanned like any others, unless it is the
 * configured output directory or the top-level `outDir`/`tmpDir` this run is
 * about to write (`toolOwnedPaths`), which cannot carry a marker on a first run.
 */
type ToolOwnership = "reserved" | "marker" | null;

/**
 * True when `target` is a directory carrying this tool's ownership marker.
 */
function hasSnapshotMarker(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory() && isToolOwnedDirectory(target);
  } catch {
    return false;
  }
}

/** Entries an operating system leaves behind; the marker does not record them either. */
const IGNORABLE_DIRECTORY_ENTRIES = new Set([".DS_Store"]);

/**
 * True when `dir` carries a complete marker that accounts for everything in it.
 *
 * `existsSync` used to be the whole test, so a repository that shipped an empty
 * `.codebase-snapshot` file (or a marker naming another generator) made the tool delete the
 * directory as its own output. The marker is evidence only when it parses, names this generator,
 * records a finished run, and its inventory covers every entry currently present: a directory
 * holding anything the marker does not account for is someone else's, and is scanned instead.
 */
function isToolOwnedDirectory(dir: string): boolean {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dir, ".codebase-snapshot"), "utf8");
  } catch {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const marker = parsed as Record<string, unknown>;
  if (
    marker.generator !== GENERATOR_NAME ||
    marker.state !== "complete" ||
    marker.schemaVersion !== SCHEMA_VERSION ||
    typeof marker.id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(marker.id) ||
    typeof marker.manifestSha256 !== "string" ||
    !Array.isArray(marker.files)
  ) {
    return false;
  }
  let manifestBytes: Buffer;
  try {
    manifestBytes = fs.readFileSync(path.join(dir, "manifest.json"));
  } catch {
    return false;
  }
  if (createHash("sha256").update(manifestBytes).digest("hex") !== marker.manifestSha256) {
    return false;
  }

  // A minimal marker used to hide an entire subtree: the scanner checked that a directory
  // carried a marker, not that the marker's inventory described the bytes on disk. Verify every
  // recorded digest before treating the directory as this tool's output.
  const recordedFiles = new Set<string>();
  for (const item of marker.files) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const record = item as Record<string, unknown>;
    const entry = record.path;
    if (
      typeof entry !== "string" ||
      entry.length === 0 ||
      entry.includes(String.fromCharCode(92)) ||
      entry.includes("\u0000") ||
      path.isAbsolute(entry) ||
      entry.split("/").includes("..") ||
      typeof record.bytes !== "number" ||
      !Number.isSafeInteger(record.bytes) ||
      record.bytes < 0 ||
      typeof record.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(record.sha256)
    ) {
      return false;
    }
    const full = path.join(dir, ...entry.split("/"));
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(full);
    } catch {
      return false;
    }
    if (!stats.isFile() || stats.size !== record.bytes) return false;
    let digest: string;
    try {
      digest = createHash("sha256").update(fs.readFileSync(full)).digest("hex");
    } catch {
      return false;
    }
    if (digest !== record.sha256) return false;
    recordedFiles.add(entry);
  }

  // Every file at every depth must be in the inventory. A top-level check accepted a marker
  // that named `parts` and then let an unrecorded file inside `parts/` ride along, which is
  // exactly the subtree-hiding primitive the marker is supposed to prevent.
  const stack: string[] = [""];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(dir, current), { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      const relative = current === "" ? entry.name : current + "/" + entry.name;
      if (relative === ".codebase-snapshot" || IGNORABLE_DIRECTORY_ENTRIES.has(entry.name)) continue;
      if (entry.isDirectory()) {
        stack.push(relative);
        continue;
      }
      if (!entry.isFile()) return false;
      if (relative === "signature.json" && !recordedFiles.has(relative) && verifySnapshotSignature(dir).ok) {
        continue;
      }
      if (!recordedFiles.has(relative)) return false;
    }
  }
  return true;
}

function hasToolMarker(dir: string): boolean {
  return hasSnapshotMarker(dir);
}

function makeToolOwnedDecider(
  cwd: string,
  toolOwnedPaths: readonly string[]
): (relativePath: string) => ToolOwnership {
  const reservedPaths = new Set(toolOwnedPaths.filter((entry) => entry.length > 0));
  const markers = new Map<string, boolean>();
  return (relativePath: string): ToolOwnership => {
    const parts = relativePath.replace(/\\/g, "/").split("/");
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const prefix = parts.slice(0, depth).join("/");
      // The configured output/staging directories are silent bookkeeping. A marker elsewhere is
      // repository-controlled: it must not disappear from skipped[] too. Record it as a tool
      // output record so a prior snapshot does not look like source and a forged one is visible.
      if (reservedPaths.has(prefix)) return "reserved";
      let marker = markers.get(prefix);
      if (marker === undefined) {
        marker = hasToolMarker(path.join(cwd, prefix));
        markers.set(prefix, marker);
      }
      if (marker) return "marker";
    }
    return null;
  };
}

/** lstat-cached "is this path a link?" probe, used on the git discovery path. */
function makeLinkProbe(): (absolutePath: string) => boolean {
  const cache = new Map<string, boolean>();
  return (absolutePath: string): boolean => {
    let known = cache.get(absolutePath);
    if (known === undefined) {
      try {
        known = fs.lstatSync(absolutePath).isSymbolicLink();
      } catch {
        known = false;
      }
      cache.set(absolutePath, known);
    }
    return known;
  };
}

/**
 * Applies the "directory links are never followed" rule to paths that came from
 * git.
 *
 * `git ls-files` lists the tracked files *under* a junction, so the walker's
 * link policy never ran on the git path: the same content was emitted twice
 * (`aaa-link/UNIQUE.ts` and `zzz-target/UNIQUE.ts`) with an empty `skipped[]`.
 * Any candidate below a linked directory is dropped and the link is reported
 * once; a link that leads outside the root is reported as `outside-root`.
 *
 * The reason for each link now follows `walkDirectory` exactly, because the two
 * enumerations have to be interchangeable — the same repository produced two
 * different snapshots depending on `--discovery`:
 *
 * - a link **to a file** that stays inside the root is a file, so it is kept.
 *   The old loop tested `depth <= parts.length`, which included the candidate
 *   itself, so every tracked file symlink was dropped as `symlink` here and
 *   emitted by the walk.
 * - a **broken** link is `read-error`, not `symlink`, unless its own target
 *   resolves outside the root — in which case it is `outside-root`, which is
 *   the accurate and security-relevant reason. `targetReal` used to start at the
 *   link's own path, so a broken link always compared as "inside".
 * - a link to a **directory** (or to anything that is neither a file nor a
 *   directory) is `symlink` and is not followed.
 */
function dropLinkedDirectories(
  cwd: string,
  candidates: string[],
  skipped: SkipRecord[]
): string[] {
  const isLink = makeLinkProbe();
  let rootReal = cwd;
  try {
    rootReal = fs.realpathSync(cwd);
  } catch {
    /* keep cwd */
  }

  const reported = new Set<string>();
  const kept: string[] = [];

  const report = (linkedPath: string, record: SkipRecord): void => {
    if (reported.has(linkedPath)) return;
    reported.add(linkedPath);
    skipped.push(record);
  };

  for (const candidate of candidates) {
    const parts = candidate.split("/");
    let linkedPath: string | null = null;
    // `depth <= parts.length` also tests the candidate itself: on a POSIX
    // checkout git records a symbolic link as an entry in its own right, so a
    // link to a directory arrived as a file called `aaa-link` and was emitted.
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const prefix = parts.slice(0, depth).join("/");
      if (isLink(path.join(cwd, prefix))) {
        linkedPath = prefix;
        break;
      }
    }
    if (linkedPath === null) {
      kept.push(candidate);
      continue;
    }

    const absolute = path.join(cwd, linkedPath);
    const rawTarget = readLinkTarget(absolute, absolute);

    let targetReal: string | null = null;
    try {
      targetReal = fs.realpathSync(absolute);
    } catch {
      targetReal = null;
    }

    if (targetReal === null) {
      // The same record `walkDirectory` writes for the same entry — see `brokenLinkRecord`.
      report(linkedPath, brokenLinkRecord(absolute, linkedPath, rootReal));
      continue;
    }

    if (!isInside(rootReal, targetReal)) {
      report(linkedPath, {
        path: linkedPath,
        reason: "outside-root",
        detail: `link target resolves outside the scanned root (target: ${rawTarget}); not followed`,
      });
      continue;
    }

    let stats: fs.Stats | null = null;
    try {
      stats = fs.statSync(absolute);
    } catch {
      stats = null;
    }
    if (stats === null) {
      report(linkedPath, { path: linkedPath, reason: "read-error", detail: "unreadable symlink" });
      continue;
    }

    if (linkedPath !== candidate || stats.isDirectory()) {
      report(linkedPath, {
        path: linkedPath,
        reason: "symlink",
        detail: `directory link not followed (target: ${rawTarget})`,
      });
      continue;
    }

    if (!stats.isFile()) {
      report(linkedPath, {
        path: linkedPath,
        reason: "symlink",
        detail: `link to neither a file nor a directory (target: ${rawTarget})`,
      });
      continue;
    }

    // An in-root link to a regular file is a file, exactly as the walker decides — but
    // sensitivity belongs to the target, not the alias. The walker already applied this rule;
    // the git path only checked containment, so `public-context.txt -> .env` was admitted with
    // the .env contents on the default discovery path.
    const targetRelative = path.relative(rootReal, targetReal).split(path.sep).join("/");
    if (isSensitivePath(targetRelative)) {
      report(linkedPath, {
        path: linkedPath,
        reason: "sensitive-file",
        detail: "link target is a credential-bearing file; not followed",
      });
      continue;
    }
    kept.push(candidate);
  }

  return kept;
}

/**
 * Lists candidates through `git ls-files`, recording ignored paths as skips.
 *
 * Extracted so `collectFiles` can choose between git and the walk without
 * duplicating the listing logic; a throw from here means git is unusable.
 */
function listGitCandidates(
  cwd: string,
  skipped: SkipRecord[],
  isToolOwned: (relativePath: string) => ToolOwnership
): string[] {
  const stdout = childProcess.execFileSync(
    "git",
    ["-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      maxBuffer: GIT_OUTPUT_LIMIT,
    }
  );
  let candidates = stdout
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => entry.replace(/\\/g, "/"));

  // `git ls-files` reports the files *below* a directory link, so the link
  // policy the walker applies has to be re-applied to git's answer.
  candidates = dropLinkedDirectories(cwd, candidates, skipped);

  // Ignored paths are invisible to `--exclude-standard`. Record them so the
  // manifest can account for every file that exists but was not emitted.
  const known = new Set(candidates);
  for (const ignoredPath of listIgnoredPaths(cwd)) {
    const trimmed = stripTrailingSlashes(ignoredPath);
    if (known.has(trimmed) || known.has(ignoredPath)) continue;
    const ownership = isToolOwned(trimmed);
    if (ownership === "reserved") continue;
    if (ownership === "marker") {
      skipped.push({
        path: trimmed,
        reason: "tool-output",
        detail: "directory carries a .codebase-snapshot marker; treated as a prior tool output",
      });
      continue;
    }
    if (isSensitivePath(trimmed)) {
      skipped.push({
        path: trimmed,
        reason: "sensitive-file",
        detail:
          "credential-bearing file, ignored by .gitignore; enable includeSensitiveFiles to emit it",
      });
    } else {
      // Recorded whether it is a file or a directory: the same `.gitignore`d
      // path outside a git repository produced a `gitignore` record, and the
      // manifest must not depend on which discovery path ran.
      skipped.push({
        path: trimmed,
        reason: "gitignore",
        detail: ignoredPath.endsWith("/")
          ? "ignored by .gitignore (directory, not descended)"
          : "ignored by .gitignore",
      });
    }
  }

  return candidates;
}

/**
 * Collects candidate file paths.
 *
 * Uses `git ls-files -z` when git is available: `-z` is required because the
 * default output C-quotes paths containing non-ASCII characters, which silently
 * mangled `src/café.ts` into a path that never existed and dropped the file.
 */
export function collectFiles(cwd: string, options: CollectOptions = {}): CollectResult {
  const includePatterns = options.includePatterns ?? [];
  const excludePatterns = options.excludePatterns ?? [];
  const includeSensitiveFiles = options.includeSensitiveFiles ?? false;
  const pathRules = options.secretRules;
  const toolOwnedPaths = new Set(
    (options.toolOwnedPaths ?? []).map((entry) => entry.replace(/\\/g, "/"))
  );
  const isToolOwned = makeToolOwnedDecider(cwd, [...toolOwnedPaths]);
  // The names whose `.backup-`/`.partial-` leftovers are this tool's own, derived from the
  // directories this run resolved rather than from a hardcoded `snapshot`.
  const toolDirNames = toolDirNamesFor(toolOwnedPaths);

  let candidates: string[];
  const skipped: SkipRecord[] = [];
  // Explicit, never a process-wide default: a module-level "current discovery mode"
  // meant the mode depended on the last `resolveConfig` that ran in the process, so one
  // caller could enumerate files differently from another — and a test that scanned two
  // projects in sequence got the first project's mode in the second.
  const discovery = options.discovery ?? "auto";

  if (discovery === "walk") {
    // The documented escape hatch. The walker reads every `.gitignore` it meets —
    // nested ones included — and still applies the secret deny list. What it cannot
    // reproduce is git's own ignore sources (`.git/info/exclude`, the global
    // `core.excludesFile`), git's inclusion of files that are tracked although a
    // `.gitignore` now matches them, and its treatment of a submodule as a single
    // entry instead of a tree to descend into.
    const walked = walkDirectory(cwd, cwd, rootRealFor(cwd), new Set<string>(), toolOwnedPaths);
    candidates = walked.files;
    for (const record of walked.skipped) skipped.push(record);
  } else {
    try {
      candidates = listGitCandidates(cwd, skipped, isToolOwned);
    } catch {
      // `git` mode promises git, so a directory without a usable repository is a
      // refusal rather than a quiet fallback to the walk.
      if (discovery === "git") {
        throw new Error(
          "Discovery mode is `git`, but git could not list this directory's files. " +
            "Run inside a working repository, or pass --discovery walk (or auto) to scan the tree " +
            "directly."
        );
      }
      // A walk changes what is scanned, and this directory claims to be a
      // repository: refuse rather than silently ship a different snapshot. The
      // reason names only what a walk genuinely cannot reproduce — nested
      // `.gitignore` files *are* honoured by it.
      if (fs.existsSync(path.join(cwd, ".git"))) {
        throw new Error(
          "This directory is a git repository, but git could not list its files. " +
            "A plain walk honours .gitignore files, but git also applies .git/info/exclude and " +
            "your global excludes file, includes files that are tracked although a .gitignore now " +
            "matches them, and treats a submodule as a single entry. " +
            "Fix the repository (git status should work), run outside git, or pass " +
            "--discovery walk to accept those differences."
        );
      }
      const walked = walkDirectory(cwd, cwd, rootRealFor(cwd), new Set<string>(), toolOwnedPaths);
      candidates = walked.files;
      // `push(...array)` would pass one argument per element; see the note in `walkDirectory`.
      for (const record of walked.skipped) skipped.push(record);
    }
  }

  // Staged paths are added before filtering, so they pass the identical include, exclude,
  // secret-path and sensitive-file rules. Appending them to the *result* would have made a staged
  // `.env` visible without `includeSensitiveFiles`.
  const extraPaths = (options.extraPaths ?? []).map((entry) => entry.replace(/\\/g, "/"));
  if (extraPaths.length > 0) {
    const known = new Set(candidates);
    for (const extra of extraPaths) {
      if (extra.length === 0 || known.has(extra)) continue;
      known.add(extra);
      candidates.push(extra);
    }
  }

  let files = candidates
    .filter((file) => {
      // The configured output is silent bookkeeping (C25). A marker anywhere else is recorded:
      // silently dropping it hid repository content from both files[] and skipped[].
      const ownership = isToolOwned(file);
      if (ownership === "reserved") return false;
      if (ownership === "marker") {
        skipped.push({
          path: file,
          reason: "tool-output",
          detail: "directory carries a .codebase-snapshot marker; treated as a prior tool output",
        });
        return false;
      }
      const ignored = defaultIgnoreReason(file, toolDirNames);
      if (ignored) {
        skipped.push({ path: file, reason: "default-ignore", detail: ignored });
        return false;
      }
      // `include` is an allow-list: when it is non-empty, anything it does not
      // match is out, and the reason is recorded so the omission is auditable
      // rather than a file that simply never appears.
      if (includePatterns.length > 0 && !includePatterns.some((pattern) => matchesExclude(file, pattern))) {
        skipped.push({
          path: file,
          reason: "excluded",
          detail: `does not match any include pattern (${includePatterns.join(", ")})`,
        });
        return false;
      }

      for (const pattern of excludePatterns) {
        if (matchesExclude(file, pattern)) {
          // The reason follows the rule's source: a preset's ecosystem ignore is
          // built-in (`default-ignore`), the developer's own glob is `excluded`.
          const fromPreset = PRESET_IGNORES.has(pattern);
          skipped.push({
            path: file,
            reason: fromPreset ? "default-ignore" : "excluded",
            detail: fromPreset
              ? `preset ignore: "${pattern}"`
              : `matches exclude pattern "${pattern}"`,
          });
          return false;
        }
      }

      if (!includeSensitiveFiles && isSensitivePath(file)) {
        skipped.push({
          path: file,
          reason: "sensitive-file",
          detail: "credential-bearing file; enable includeSensitiveFiles to emit it",
        });
        return false;
      }

      const secret = findSecretInPath(file, pathRules);
      if (secret) {
        skipped.push({
          path: secret.masked,
          reason: "sensitive-path",
          detail:
            `path matches secret rule "${secret.rules.join('", "')}"; the file was skipped and ` +
            "its path is masked here because paths are emitted into every artifact",
        });
        return false;
      }
      return true;
    })
    .sort();

  // A symlink is only a second name for content the snapshot already contains. The scanner
  // checks containment and the target's sensitivity, but not *every* later filter: a link to a
  // path that was excluded, gitignored, or dropped by the built-in deny-list could still be
  // emitted under its harmless alias and carry the skipped file's bytes. That was the
  // `notes.txt -> .git/config` leak. Resolve each link against the final included set: if the
  // target is not in the snapshot under some name, the alias is not either.
  files = dropSymlinksToUnincludedTargets(cwd, files, skipped);

  // Every recorded path is masked, whatever the reason: `sensitive-path` used to
  // be the only route that consulted the rules, so `certs/AKIA….key` reached
  // `manifest.skipped[].path` and the audit table raw as a `sensitive-file` skip.
  // Records are masked here as well as at the artifact sinks: this is the value every
  // consumer sees, and a path that leaks a token is worse than a skipped file.
  return { files, skipped: maskSkipPaths(skipped, pathRules) };
}

/**
 * Drops a symlink whose target did not survive the snapshot's own filters.
 *
 * Containment and sensitivity are checked where a link is met; both answers are about the target
 * in isolation. A target can also be excluded by `--only`, a deny glob, the built-in ignore list
 * or an ignored directory, and none of those rules ran against the target's path. The alias then
 * carried bytes that would never have been included under the target's own name — on a tracked
 * symlink to `.git/config` that is the CI token in the repository config.
 *
 * This runs after all filtering, so "is the target included?" is asked of the final file set, not
 * a prediction. Canonical paths are compared so `.env` and `notes.txt -> .env` agree when
 * `includeSensitiveFiles` deliberately included the target.
 */
function dropSymlinksToUnincludedTargets(
  cwd: string,
  files: readonly string[],
  skipped: SkipRecord[]
): string[] {
  const aliases = new Set<string>();
  for (const file of files) {
    try {
      if (fs.lstatSync(path.join(cwd, file)).isSymbolicLink()) aliases.add(file);
    } catch {
      // The listing already has the file; a stat race is reported by the read path, not here.
    }
  }
  if (aliases.size === 0) return [...files];

  const includedTargets = new Set<string>();
  for (const file of files) {
    // The aliases themselves are in `files`, and resolving them here would insert their targets
    // unconditionally — the tautology that made this whole filter dead code. Only a path that is
    // not a link can vouch for the target being included under its own name.
    if (aliases.has(file)) continue;
    try {
      includedTargets.add(fs.realpathSync(path.join(cwd, file)));
    } catch {
      // A path that cannot be resolved cannot be a target another link may borrow.
    }
  }

  const kept: string[] = [];
  for (const file of files) {
    if (!aliases.has(file)) {
      kept.push(file);
      continue;
    }
    let target: string;
    try {
      target = fs.realpathSync(path.join(cwd, file));
    } catch {
      skipped.push({ path: file, reason: "read-error", detail: "symlink target could not be resolved" });
      continue;
    }
    if (includedTargets.has(target)) {
      kept.push(file);
      continue;
    }
    skipped.push({
      path: file,
      reason: "symlink",
      detail: "link target was excluded from the snapshot; not followed",
    });
  }
  return kept;
}

/**
 * Real path of the scanned root, resolved once per `collectFiles` call.
 *
 * `walkDirectory` used to call `fs.realpathSync` for every directory it entered
 * — once for the directory and once for the root — which is O(depth) per call on
 * Windows and therefore O(depth²) for a deep tree (79 s at 1,000 levels). The
 * walk never follows a directory link, so no per-directory realpath is needed;
 * only link *targets* are resolved, when one is encountered.
 */
function rootRealFor(root: string): string {
  try {
    return fs.realpathSync(root);
  } catch {
    return root;
  }
}

/** One directory being walked, with the position reached inside it. */
interface WalkFrame {
  dir: string;
  entries: fs.Dirent[];
  index: number;
  gitignoreLayers: readonly GitignoreLayer[];
}

/**
 * Walks `dir` depth-first without recursing.
 *
 * A recursive walker is one directory per stack frame, so a path 2 400 levels deep overflowed the
 * JavaScript stack and killed every command — `generate`, `validate`, `report`, `explain` — on a
 * tree that is otherwise perfectly readable. An explicit frame stack makes the depth a memory
 * question rather than a crash, and it visits entries in exactly the order the recursion did, so
 * manifests stay byte-identical.
 */
function walkDirectory(
  dir: string,
  baseDir: string,
  rootReal: string,
  visited: Set<string>,
  reservedPaths: ReadonlySet<string> = new Set<string>(),
  parentGitignoreLayers: readonly GitignoreLayer[] = []
): CollectResult {
  const results: CollectResult = { files: [], skipped: [] };
  const stack: WalkFrame[] = [];
  // The walk is the only place an omission can be noticed before the candidate list exists, so a
  // leftover directory is dropped here with one record instead of being descended into and then
  // filtered file by file.
  const toolDirNames = toolDirNamesFor(reservedPaths);

  const relativeToBase = (target: string): string =>
    path.relative(baseDir, target).replace(/\\/g, "/") || ".";

  /** Reads one directory and pushes its frame; false when it cannot be walked. */
  const enter = (current: string, layers: readonly GitignoreLayer[]): boolean => {
    // Directory links are never descended (see the symlink branch below), so the tree really is a
    // tree; the visited guard is cheap insurance against a filesystem that reports a reparse point
    // as a plain directory.
    if (visited.has(current)) return false;
    visited.add(current);

    const localRules = readGitignoreRules(current);
    const gitignoreLayers: readonly GitignoreLayer[] =
      localRules.length === 0
        ? layers
        : [
            ...layers,
            { prefix: path.relative(baseDir, current).replace(/\\/g, "/"), rules: localRules },
          ];

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      results.skipped.push({
        path: relativeToBase(current),
        reason: "read-error",
        detail: "directory unreadable",
      });
      return false;
    }

    stack.push({ dir: current, entries, index: 0, gitignoreLayers });
    return true;
  };

  const rootFrame = enter(dir, parentGitignoreLayers);
  if (!rootFrame) return results;

  while (stack.length > 0) {
    const frame = stack[stack.length - 1] as WalkFrame;
    if (frame.index >= frame.entries.length) {
      stack.pop();
      continue;
    }
    const entry = frame.entries[frame.index] as fs.Dirent;
    frame.index += 1;

    const fullPath = path.join(frame.dir, entry.name);
    const relPath = path.relative(baseDir, fullPath).replace(/\\/g, "/");

    // Without git there is no candidate listing to filter later, so this is the only place an
    // omission can be reported. The exception is the tool's own output directory for this run,
    // which cannot carry a marker before its first run.
    //
    // `reservedPaths` already holds exactly the directories this run writes, so the name
    // check that used to sit beside it only had the effect of *not* skipping a custom
    // outDir: with `outDir: ".context"`, `isToolOwnedDirName(".context")` is false, the
    // walker descended into it, and an empty or gitignored `.context` was recorded in
    // `skipped[]` on the first run and omitted on later ones once it carried a marker —
    // so two identical runs produced different manifests.
    if (reservedPaths.has(relPath)) continue;
    if (entry.isDirectory() && hasToolMarker(fullPath)) {
      results.skipped.push({
        path: relPath,
        reason: "tool-output",
        detail: "directory carries a .codebase-snapshot marker; treated as a prior tool output",
      });
      continue;
    }
    if (entry.isDirectory() && DEFAULT_IGNORED_DIRS.includes(entry.name)) {
      results.skipped.push({
        path: relPath,
        reason: "default-ignore",
        detail: `built-in ignore: directory "${entry.name}" (not descended)`,
      });
      continue;
    }
    if (DEFAULT_IGNORED_FILES.includes(entry.name) || isToolLeftoverName(entry.name, toolDirNames)) {
      results.skipped.push({
        path: relPath,
        reason: "default-ignore",
        detail: isToolLeftoverName(entry.name, toolDirNames)
          ? `built-in ignore: leftover snapshot backup "${entry.name}" (not descended)`
          : "built-in ignore: filename",
      });
      continue;
    }

    if (gitignoreVerdict(frame.gitignoreLayers, relPath, entry.isDirectory()) === true) {
      // Only the output directory this run resolved is silent bookkeeping. A marker in any
      // other gitignored directory is repository-controlled: treating it as ownership let a
      // self-consistent marker hide the directory from skipped[] as well as files[].
      if (!reservedPaths.has(relPath)) {
        results.skipped.push({
          path: relPath,
          reason: isSensitivePath(relPath) ? "sensitive-file" : "gitignore",
          detail: "ignored by .gitignore",
        });
      }
      continue;
    }

    let isDirectory = entry.isDirectory();
    let isFile = entry.isFile();

    if (entry.isSymbolicLink()) {
      // A directory link is NEVER followed.
      //
      // Following one duplicated content: with `zzz-target/UNIQUE.ts` and a
      // junction `aaa-link -> zzz-target`, the walker emitted `aaa-link/UNIQUE.ts`
      // and the real path, so which name was recorded depended on directory order
      // and the manifest was not stable across filesystems. Following a junction
      // could also pull files in from outside the repository. A file link still
      // follows, but only while its target stays inside the root.
      let targetReal: string;
      try {
        targetReal = fs.realpathSync(fullPath);
      } catch {
        results.skipped.push(brokenLinkRecord(fullPath, relPath, rootReal));
        continue;
      }

      let stats: fs.Stats;
      try {
        stats = fs.statSync(fullPath);
      } catch {
        results.skipped.push({ path: relPath, reason: "read-error", detail: "unreadable symlink" });
        continue;
      }

      const linkTarget = readLinkTarget(fullPath, targetReal);

      // Containment is decided first: "this link points outside the repository"
      // is the accurate reason for a junction onto an external directory, and it
      // is the security-relevant one.
      if (!isInside(rootReal, targetReal)) {
        results.skipped.push({
          path: relPath,
          reason: "outside-root",
          detail: `link target resolves outside the scanned root (target: ${linkTarget}); not followed`,
        });
        continue;
      }
      if (stats.isDirectory()) {
        results.skipped.push({
          path: relPath,
          reason: "symlink",
          detail: `directory link not followed (target: ${linkTarget})`,
        });
        continue;
      }
      if (!stats.isFile()) {
        results.skipped.push({
          path: relPath,
          reason: "symlink",
          detail: `link to neither a file nor a directory (target: ${linkTarget})`,
        });
        continue;
      }
      // Sensitivity is decided on the *target*, not only on the alias. The name check ran
      // before this branch, so `public-context.txt -> .env` was inside the root, a regular
      // file, and admitted with the `.env` contents intact. The detail never repeats the
      // target's name: the skipped record itself lands in a report.
      const targetRelative = path.relative(rootReal, targetReal).split(path.sep).join("/");
      if (isSensitivePath(targetRelative)) {
        results.skipped.push({
          path: relPath,
          reason: "sensitive-file",
          detail: "link target is a credential-bearing file; not followed",
        });
        continue;
      }
      isDirectory = false;
      isFile = true;
    }

    if (isDirectory) {
      // Descending here, before the rest of this frame, is what keeps the visit order identical to
      // the recursive version this replaced.
      enter(fullPath, frame.gitignoreLayers);
    } else if (isFile) {
      results.files.push(relPath);
    }
  }

  return results;
}
