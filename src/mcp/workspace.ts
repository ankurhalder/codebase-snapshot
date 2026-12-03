/**
 * How a tool addresses a repository: which root it may touch, what configuration applies, and
 * what the last snapshot on disk says.
 *
 * Three rules from the CLI are enforced here rather than re-implemented per tool, because a
 * second copy of them is how the two surfaces drift apart:
 *
 *  - **A config that exists but cannot be read is fatal.** Falling back to defaults would produce
 *    a snapshot with none of the developer's settings and still report success — the same failure
 *    the CLI refuses.
 *  - **`root` is confined.** An MCP server is reachable from any prompt in the client, so a
 *    tool argument must not be able to widen what the process will read. Symlinks are resolved
 *    before the check, so a link inside the repository cannot point the server at `~`.
 *  - **The manifest cache is keyed on what makes a manifest different.** Path alone would serve a
 *    stale manifest after a regenerate; mtime and size are what actually change.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { assertServerSafeConfig, loadConfigFileDetailed, parseByteSize, resolveConfig } from "../config.js";
import { describeManifestShapeProblem } from "../validator/validate.js";
import { readConfinedText } from "../security/confine.js";
import { isSensitivePath } from "../scanner/files.js";
import { buildLiveIndex } from "../live-index.js";
import type { LiveIndexResult } from "../live-index.js";
import type { Manifest, ResolvedSnapshotConfig, SnapshotConfig } from "../types.js";
import type { ToolContext } from "./types.js";

export interface Workspace {
  /** Absolute, symlink-resolved repository root. */
  root: string;
  config: ResolvedSnapshotConfig;
  /**
   * The options `resolveConfig` was called with.
   *
   * Kept because a worker thread cannot receive a resolved config: layers[].match may be a
   * function and hooks.afterGenerate is one, so neither survives structured cloning. The
   * worker re-resolves from the config file *and these*, which is the same computation this
   * thread performed — passing the resolved values instead would mark them all as explicit
   * overrides and change how per-layer budgets resolve.
   */
  cliOptions: WorkspaceCliOptions;
  /** Absolute path of the config file that was loaded, when there was one. */
  configFile: string | null;
  /** The config file as loaded, before CLI overrides; used to tell drift from a run flag. */
  sourceConfig: SnapshotConfig | null;
}

export type RootOutcome = { ok: true; root: string } | { ok: false; message: string };

/** Case-folded comparison on the filesystems that are case-insensitive by default. */
function foldForComparison(value: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? value.toLowerCase() : value;
}

/** Resolves symlinks when possible and falls back to the absolute path when the target is new. */
function canonicalPath(value: string): string {
  const absolute = path.resolve(value);
  try {
    return fs.realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function isInside(parent: string, child: string): boolean {
  const foldedParent = foldForComparison(parent);
  const foldedChild = foldForComparison(child);
  return foldedChild === foldedParent || foldedChild.startsWith(`${foldedParent}${path.sep}`);
}

/**
 * Resolves a path through the deepest ancestor that exists.
 *
 * `realpath` cannot answer "where would this directory land" before it is created, and a lexical
 * `path.resolve` alone would call `linked/snapshots` inside the root even when `linked` is a
 * junction pointing out of it. Resolving the existing ancestor and appending the names still to be
 * created is the same rule `skill --install` uses for its targets, and the only one that answers
 * the question the caller is actually asking.
 */
function resolveThroughExistingAncestor(target: string): string {
  let existing = target;
  const missing: string[] = [];
  while (!fs.existsSync(existing)) {
    missing.unshift(path.basename(existing));
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const resolved = canonicalPath(existing);
  return missing.length === 0 ? resolved : path.join(resolved, ...missing);
}

/**
 * Refuses an output directory that a config file placed outside the served roots.
 *
 * The same rule the `outDir` tool argument already follows applies to the value the repository's
 * own `snapshot.config.json` supplies. A config is repository input too: in the MCP and serve
 * transports the repository may be untrusted, so it may not redirect reads to a sibling checkout
 * or writes to an arbitrary writable path. The CLI does not call this function and keeps its
 * documented freedom to write outside the checkout.
 */
function configuredOutputProblem(
  root: string,
  requested: string,
  permitted: readonly string[],
  label: "outDir" | "tmpDir"
): string | null {
  const resolved = resolveThroughExistingAncestor(path.resolve(root, requested));
  if (permitted.some((allowed) => isInside(canonicalPath(allowed), resolved))) return null;
  const shown = permitted.map((allowed) => canonicalPath(allowed)).join(", ");
  return (
    `"${label}" must resolve inside the repository this server serves (${shown}). ` +
    "A configuration file in the repository may not place snapshot output or staging outside " +
    "the served root; move the directory inside the repository, or run the CLI directly."
  );
}

/**
 * Resolves the `root` argument against the directories this server may read.
 *
 * The default is the directory the server was started for, so a client that passes nothing gets
 * the project it launched from. An explicit root is accepted only when it resolves inside the
 * configured roots; an absolute path elsewhere is refused with the same message a relative one
 * would get, because the answer is about where the process may read, not how it was written.
 */
export function resolveRoot(requested: unknown, context: ToolContext): RootOutcome {
  if (requested !== undefined && (typeof requested !== "string" || requested.trim().length === 0)) {
    return { ok: false, message: '"root" must be a non-empty string when provided.' };
  }
  const wanted = typeof requested === "string" ? requested.trim() : context.cwd;
  const absolute = path.resolve(context.cwd, wanted);
  const outside = (): RootOutcome => ({
    ok: false,
    message:
      `"${wanted}" resolves outside the directories this server may read (${context.roots.join(", ")}). ` +
      "The server reads the directory it was started for; restart it with --cwd <directory> to " +
      "serve a different repository.",
  });

  // Refuse lexically outside paths before touching the filesystem. The old order called
  // fs.statSync first, so any read-only tool answered "does not exist", "is not a directory" or
  // "resolves outside" for an arbitrary host path — a three-way existence and type oracle.
  const lexicalRoots = context.roots.map((allowed) => path.resolve(allowed));
  if (!lexicalRoots.some((allowed) => isInside(allowed, absolute))) return outside();

  let linkStats: fs.Stats;
  try {
    linkStats = fs.lstatSync(absolute);
  } catch {
    return { ok: false, message: `"${wanted}" does not exist, so it cannot be a repository root.` };
  }
  if (linkStats.isSymbolicLink()) {
    // The link itself is inside the served root; its target is not necessarily. Resolve before
    // deciding, and do not stat the target until it is known to be inside.
    const resolved = canonicalPath(absolute);
    if (!context.roots.some((allowed) => isInside(canonicalPath(allowed), resolved))) {
      return outside();
    }
  }

  let stats: fs.Stats;
  try {
    stats = fs.statSync(absolute);
  } catch {
    return { ok: false, message: `"${wanted}" does not exist, so it cannot be a repository root.` };
  }
  if (!stats.isDirectory()) {
    return { ok: false, message: `"${wanted}" is not a directory.` };
  }

  const resolved = canonicalPath(absolute);
  for (const allowed of context.roots) {
    if (isInside(canonicalPath(allowed), resolved)) return { ok: true, root: resolved };
  }
  return outside();
}

export type WorkspaceOutcome = { ok: true; workspace: Workspace } | { ok: false; message: string };

/**
 * Overrides a caller may apply. Deliberately narrow: these are exactly the knobs `generate`
 * accepts, and no more.
 *
 * The scope and compression flags are here because a snapshot is not describable without them.
 * `generate --skeleton --changed-since main` writes a snapshot whose manifest records those
 * settings, and `validate` re-derives the effective configuration and compares digests — so a
 * server that could not pass them reported false configuration drift for every snapshot that used
 * one, and could not build or preview a scoped or compressed snapshot at all.
 *
 * `includeSensitiveFiles` is *not* here and must not become one: a prompt can ask for anything, and
 * a tool that emits `.env` on request is a secret-exfiltration primitive with a friendly name.
 */
export interface WorkspaceOverrides {
  maxPartBytes?: unknown;
  maxPartTokens?: unknown;
  outDir?: unknown;
  skeleton?: unknown;
  sarif?: unknown;
  changedSince?: unknown;
  staged?: unknown;
  withDependents?: unknown;
  only?: unknown;
  ignore?: unknown;
  /** Digest-affecting generation options, accepted by `snapshot_validate` for parity. */
  includeDiffs?: unknown;
  includeLogs?: unknown;
  tokenTree?: unknown;
  stripComments?: unknown;
  removeEmptyLines?: unknown;
  pack?: unknown;
}

/** The options `resolveConfig` was called with, as the CLI would have passed them. */
export interface WorkspaceCliOptions {
  cwd: string;
  maxPartBytes?: number;
  maxPartTokens?: number;
  outDir?: string;
  /**
   * `true` or absent, never `false`.
   *
   * `resolveConfig` reads these as `cliOptions.x ?? config.x`, so a `false` here is an *explicit
   * override* that beats `skeleton: true` in the project's configuration — the same trap the CLI
   * documents. Absent means "whatever the configuration says".
   */
  skeleton?: boolean;
  sarif?: boolean;
  staged?: boolean;
  withDependents?: boolean;
  changedSince?: string;
  /** Opt-in reports a client can ask for by name; absent means "whatever the configuration says". */
  includeDiffs?: boolean;
  includeLogs?: number;
  tokenTree?: boolean;
  stripComments?: boolean;
  removeEmptyLines?: boolean;
  pack?: "single" | "xml" | "json";
  /** Per-run narrowing, as the CLI's `--only` and `--ignore`; the config's lists are the default. */
  only?: string[];
  ignore?: string[];
  /** True when `mcp --no-config` asked to ignore every config file. */
  noConfig?: true;
}

/**
 * Loads the configuration for a root and resolves it exactly as the CLI does.
 *
 * `includeSensitiveFiles` is not in {@link WorkspaceOverrides} and must not become one: a prompt
 * can ask for anything, and a tool that emits `.env` on request is a secret-exfiltration primitive
 * with a friendly name.
 */
export async function openWorkspace(
  root: string,
  overrides: WorkspaceOverrides = {},
  allowedRoots?: readonly string[],
  options: { allowExecutableConfig?: boolean; noConfig?: boolean } = {}
): Promise<WorkspaceOutcome> {
  const loaded =
    options.noConfig === true
      ? { config: null, file: null, warnings: [], errors: [] }
      : await loadConfigFileDetailed(root, options);
  if (loaded.errors.length > 0) {
    return {
      ok: false,
      message:
        `The config file could not be read: ${loaded.errors.join("; ")} ` +
        "Fix it, or delete it to use the defaults — this server will not silently ignore it.",
    };
  }
  try {
    assertServerSafeConfig(loaded.config, loaded.file ?? root);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }

  const cliOptions: WorkspaceCliOptions = {
    cwd: root,
    ...(options.noConfig === true ? { noConfig: true as const } : {}),
  };

  if (overrides.maxPartBytes !== undefined) {
    const parsed = parseByteSize(overrides.maxPartBytes as number | string);
    if (parsed === undefined) {
      return {
        ok: false,
        message: '"maxPartBytes" must be a byte count, for example 307200 or "300k".',
      };
    }
    cliOptions.maxPartBytes = parsed;
  }
  if (overrides.maxPartTokens !== undefined) {
    const parsed = parseByteSize(overrides.maxPartTokens as number | string);
    if (parsed === undefined) {
      return {
        ok: false,
        message: '"maxPartTokens" must be a token count, for example 32000 or "32k".',
      };
    }
    cliOptions.maxPartTokens = parsed;
  }
  if (overrides.outDir !== undefined) {
    if (typeof overrides.outDir !== "string" || overrides.outDir.trim().length === 0) {
      return { ok: false, message: '"outDir" must be a non-empty string.' };
    }
    const requested = overrides.outDir.trim();
    // Confine configured roots too: a config is repository input, not a capability. The server
    // may serve a repository whose config points outside the root it was started for, so the
    // same rule applies to an outDir argument and to the project's own outDir/tmpDir.
    const permitted = allowedRoots !== undefined && allowedRoots.length > 0 ? allowedRoots : [root];
    const resolved = resolveThroughExistingAncestor(path.resolve(root, requested));
    if (!permitted.some((allowed) => isInside(canonicalPath(allowed), resolved))) {
      const shown = permitted.map((allowed) => canonicalPath(allowed)).join(", ");
      return {
        ok: false,
        message:
          `"outDir" must resolve inside the repository this server serves (${shown}). ` +
          "A tool argument may not place the snapshot outside it; pass a directory inside the " +
          "root, or restart the server with --cwd pointing at the repository you want to write.",
      };
    }
    cliOptions.outDir = requested;
  }
  if (overrides.changedSince !== undefined) {
    if (typeof overrides.changedSince !== "string" || overrides.changedSince.trim().length === 0) {
      return {
        ok: false,
        message: '"changedSince" must be a git ref such as "main" or "HEAD~3".',
      };
    }
    cliOptions.changedSince = overrides.changedSince.trim();
  }
  // An explicit `false` is an override too. Dropping it let a config set `skeleton: true` while
  // a client asking for `skeleton: false` silently received a skeleton.
  if (typeof overrides.skeleton === "boolean") cliOptions.skeleton = overrides.skeleton;
  if (typeof overrides.sarif === "boolean") cliOptions.sarif = overrides.sarif;
  if (typeof overrides.staged === "boolean") cliOptions.staged = overrides.staged;
  if (typeof overrides.withDependents === "boolean") cliOptions.withDependents = overrides.withDependents;
  // `snapshot_generate` accepts these, and every one enters `configDigest`. Omitting them
  // from `snapshot_validate` made a snapshot generated with its own tool's options permanently
  // unvalidatable: the manifest was compared against defaults the client could not correct.
  for (const key of ["includeDiffs", "tokenTree", "stripComments", "removeEmptyLines"] as const) {
    if (typeof overrides[key] === "boolean") cliOptions[key] = overrides[key];
  }
  if (overrides.includeLogs !== undefined) {
    if (
      typeof overrides.includeLogs !== "number" ||
      !Number.isSafeInteger(overrides.includeLogs) ||
      overrides.includeLogs < 1 ||
      overrides.includeLogs > 500
    ) {
      return { ok: false, message: '"includeLogs" must be an integer from 1 to 500.' };
    }
    cliOptions.includeLogs = overrides.includeLogs;
  }
  if (overrides.pack !== undefined) {
    if (overrides.pack !== "single" && overrides.pack !== "xml" && overrides.pack !== "json") {
      return { ok: false, message: '"pack" must be "single", "xml" or "json".' };
    }
    cliOptions.pack = overrides.pack;
  }
  for (const key of ["only", "ignore"] as const) {
    const value = overrides[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
      return { ok: false, message: `"${key}" must be an array of glob strings.` };
    }
    if (key === "only" && (loaded.config?.include?.length ?? 0) > 0) {
      return {
        ok: false,
        message:
          '"only" cannot replace an include allow-list declared in snapshot.config.json. ' +
          "Narrow the request inside that allow-list, or edit the configuration and restart.",
      };
    }
    cliOptions[key] = value;
  }

  try {
    const config = resolveConfig(loaded.config, cliOptions, root);
    const permitted = allowedRoots !== undefined && allowedRoots.length > 0 ? allowedRoots : [root];
    for (const [label, value] of [
      ["outDir", config.outDir],
      ["tmpDir", config.tmpDir],
    ] as const) {
      const problem = configuredOutputProblem(root, value, permitted, label);
      if (problem !== null) return { ok: false, message: problem };
    }
    return {
      ok: true,
      workspace: {
        root,
        config,
        configFile: loaded.file,
        sourceConfig: loaded.config ?? null,
        cliOptions,
      },
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

interface CacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  manifest: Manifest;
}

/**
 * One manifest per file, bounded.
 *
 * The cache used to grow for the life of the process, and `resolveRoot` lets a session read
 * several roots, so a long-lived server leaked one parsed manifest per repository it touched. It
 * is small by design: the entry exists to keep repeated tool calls from re-reading the same file
 * between two writes, not to be a store.
 */
const MANIFEST_CACHE_LIMIT = 8;
const manifestCache = new Map<string, CacheEntry>();
/** A manifest larger than this is not a snapshot manifest; refuse before allocating it. */
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

export type ManifestOutcome =
  | { ok: true; manifest: Manifest; file: string }
  | { ok: false; message: string; missing: boolean };

export async function readLiveManifest(
  workspace: Workspace,
  options: { useDiskCache?: boolean } = {}
): Promise<LiveIndexResult> {
  return buildLiveIndex(workspace.config, {
    serverSafe: true,
    ...(options.useDiskCache === undefined ? {} : { useDiskCache: options.useDiskCache }),
  });
}

/** Absolute path of the manifest a workspace would have. */
export function manifestPathFor(workspace: Workspace): string {
  return path.resolve(workspace.root, workspace.config.outDir, "manifest.json");
}

/**
 * Absolute path of one part, or `null` when the recorded name would leave `parts/`.
 *
 * `readManifest` already refuses a manifest whose part names are not bare filenames, so this
 * cannot fire for a manifest that was shape-checked a moment ago. It is here anyway: the two
 * callers — `snapshot_read` and the `snapshot://parts/{n}` resource — resolve a name that comes
 * out of a file on disk, and the second question costs one string comparison. A resource read is
 * auto-approved by MCP clients because it is read-only, which is exactly the path where being
 * wrong means handing a prompt-injected request the contents of `~/.ssh/id_rsa`.
 */
export function partPathFor(workspace: Workspace, filename: string): string | null {
  if (filename.length === 0 || filename.includes("\0")) return null;
  const partsDir = path.resolve(workspace.root, workspace.config.outDir, "parts");
  const resolved = path.resolve(partsDir, filename);
  const relative = path.relative(partsDir, resolved);
  if (
    relative.length === 0 ||
    relative.includes(path.sep) ||
    relative.includes("/") ||
    relative.includes("\\") ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  // Lexical containment is not enough: a symlink named like a part passes every string check
  // and reads whatever it points at. `snapshot://parts/{n}` is auto-approved by MCP clients
  // because it is read-only, so that was a prompt-injected read of any file the server can open.
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(resolved);
  } catch {
    return null;
  }
  if (!stats.isFile()) return null;
  try {
    // The final component is not a link (checked above), but an intermediate component can be:
    // a committed `snapshot/parts -> /home/victim/.ssh` is copied by git clone, lstat sees a
    // regular file through it, and comparing the two realpaths agrees because both point at
    // the same outside directory. Confine the directory itself first, so the part reader is
    // equivalent to readConfinedText rather than merely similar to it.
    const snapshotReal = fs.realpathSync(path.resolve(workspace.root, workspace.config.outDir));
    const partsReal = fs.realpathSync(partsDir);
    const resolvedReal = fs.realpathSync(resolved);
    if (!isInside(snapshotReal, partsReal)) return null;
    if (!isInside(partsReal, resolvedReal)) return null;
    if (path.dirname(resolvedReal) !== partsReal) return null;
  } catch {
    return null;
  }
  return resolved;
}

export function sensitiveSnapshotProblem(manifest: Manifest): string | null {
  if (manifest.config?.includeSensitiveFiles === true) {
    return (
      "This snapshot was generated with --include-sensitive-files, so this server will not serve it. " +
      "Regenerate without that flag before serving it to a prompt."
    );
  }
  const sensitive = manifest.files.find((file) => isSensitivePath(file.relativePath));
  if (sensitive !== undefined) {
    return (
      "This snapshot contains a sensitive path (" + sensitive.relativePath + "), so this server will not serve it. " +
      "Regenerate without that file before serving it to a prompt."
    );
  }
  return null;
}

/** Reads and shape-checks the manifest, reusing the cache when mtime and size are unchanged. */
export function readManifest(workspace: Workspace): ManifestOutcome {
  const file = manifestPathFor(workspace);
  const shown = path.relative(workspace.root, file).split(path.sep).join("/") || file;

  // The manifest is a file in a snapshot this process may not have written. A symlink named
  // `manifest.json` pointing at a host file would be parsed and, through `snapshot://manifest`,
  // returned as text; every other snapshot read goes through the same confinement.
  const confined = readConfinedText(path.dirname(file), path.basename(file), MAX_MANIFEST_BYTES);
  if (!confined.ok) {
    if (confined.reason === "missing") {
      return {
        ok: false,
        missing: true,
        message:
          `There is no snapshot manifest at ${shown}. ` +
          "Call snapshot_generate with dryRun true to preview what would be included, or without it to write the snapshot.",
      };
    }
    return {
      ok: false,
      missing: false,
      message: `${shown} could not be read as a snapshot manifest: ${confined.message}.`,
    };
  }
  const stats = confined.stats;
  const raw = confined.text;

  const cached = manifestCache.get(file);
  // `ctimeMs` catches a same-size replacement (a copy over the old file) that `mtimeMs` can miss
  // on a coarse filesystem clock.
  if (
    cached &&
    cached.mtimeMs === stats.mtimeMs &&
    cached.ctimeMs === stats.ctimeMs &&
    cached.size === stats.size
  ) {
    const problem = sensitiveSnapshotProblem(cached.manifest);
    if (problem !== null) return { ok: false, missing: false, message: problem };
    return { ok: true, manifest: cached.manifest, file };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, missing: false, message: `${shown} is not valid JSON.` };
  }

  const problem = describeManifestShapeProblem(parsed);
  if (problem) {
    return { ok: false, missing: false, message: `${shown} is not a snapshot manifest: ${problem}` };
  }

  const manifest = parsed as Manifest;
  const sensitiveProblem = sensitiveSnapshotProblem(manifest);
  if (sensitiveProblem !== null) {
    return { ok: false, missing: false, message: sensitiveProblem };
  }
  manifestCache.delete(file);
  manifestCache.set(file, {
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
    size: stats.size,
    manifest,
  });
  while (manifestCache.size > MANIFEST_CACHE_LIMIT) {
    const oldest = manifestCache.keys().next().value;
    if (oldest === undefined) break;
    manifestCache.delete(oldest);
  }
  return { ok: true, manifest, file };
}

/** Drops a cache entry, used after a tool has just written a new manifest. */
export function forgetManifest(file: string): void {
  manifestCache.delete(file);
}
