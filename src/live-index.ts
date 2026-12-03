import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { configDigest } from "./config.js";
import { generateSnapshot } from "./index.js";
import { isSensitivePath } from "./scanner/files.js";
import { decodeText } from "./scanner/binary.js";
import { readConfinedBytes, readConfinedText } from "./security/confine.js";
import { scanAndRedactSecrets } from "./security/redact.js";
import { cacheDirectory } from "./update-check.js";
import { describeManifestShapeProblem } from "./validator/validate.js";
import { GENERATOR_VERSION } from "./version.js";
import type { Manifest, ResolvedSnapshotConfig, TrustEnvelope } from "./types.js";

const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_READ_BYTES = 16 * 1024 * 1024;

export interface LiveIndexOptions {
  outDir?: string;
  useDiskCache?: boolean;
  requireExistingManifest?: boolean;
  serverSafe?: boolean;
}

export interface LiveReadResult {
  text: string;
  redactedLines: number;
  omittedRanges?: Array<[number, number]>;
}

export interface LiveIndexResult {
  manifest: Manifest;
  trust: TrustEnvelope;
  readRedactedFile(relativePath: string): LiveReadResult | null;
  dispose(): void;
}

interface Baseline {
  manifest: Manifest;
  file: string;
}

interface StatStamp {
  path: string;
  exists: boolean;
  mtimeMs: number;
  size: number;
}

interface GitWorkingState {
  head: string;
  statusDigest: string;
  dirtyPaths: string[];
}

interface CacheEnvelope {
  schemaVersion: 2;
  generatorVersion: string;
  configDigest: string;
  root: string;
  baselineFingerprint: string | null;
  indexSource: TrustEnvelope["indexSource"];
  freshness: TrustEnvelope["freshness"];
  overlayStats: NonNullable<TrustEnvelope["overlayStats"]>;
  gitHead: string | null;
  gitStatusDigest: string | null;
  watchStamps: StatStamp[];
  manifest: Manifest;
}

function sha256Hex(input: string | Buffer): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function manifestPathFor(config: ResolvedSnapshotConfig): string {
  return path.resolve(config.cwd, config.outDir, "manifest.json");
}

function readBaseline(config: ResolvedSnapshotConfig): Baseline | null {
  const file = manifestPathFor(config);
  const read = readConfinedText(path.dirname(file), path.basename(file), MAX_MANIFEST_BYTES);
  if (!read.ok) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    return null;
  }
  if (describeManifestShapeProblem(parsed) !== null) return null;
  return { manifest: parsed as Manifest, file };
}

function baselineUsable(manifest: Manifest, config: ResolvedSnapshotConfig): boolean {
  if (manifest.generator.version !== GENERATOR_VERSION) return false;
  if (manifest.config.digest === undefined || manifest.config.digest !== configDigest(config)) return false;
  if (manifest.slice !== undefined || manifest.budget !== undefined || manifest.delta !== undefined) return false;
  // A manifest written with parts disabled is a metadata baseline, not a readable body store.
  // Reusing it as "snapshot" made snapshot_read try to open part files that were never written;
  // the overlay path reads the redacted file from the working tree instead.
  if (manifest.config.artifacts.parts === false) return false;
  return true;
}

function gitWorkingState(cwd: string): GitWorkingState | null {
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
    }).trim();
    const rawStatus = execFileSync("git", ["status", "--porcelain=v1", "-z", "-uall"], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    const dirtySet = new Set<string>();
    const entries = rawStatus.split("\0");
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const p1 = entry.slice(3).replace(/\\/g, "/");
      if (p1.length > 0) dirtySet.add(p1);
      if ((xy.includes("R") || xy.includes("C")) && index + 1 < entries.length) {
        index += 1;
        const p2 = entries[index].replace(/\\/g, "/");
        if (p2.length > 0) dirtySet.add(p2);
      }
    }
    return {
      head,
      statusDigest: sha256Hex(head + "\0" + rawStatus),
      dirtyPaths: [...dirtySet].sort((left, right) => left.localeCompare(right)),
    };
  } catch {
    return null;
  }
}

function collectStatStamps(
  config: ResolvedSnapshotConfig,
  manifest: Manifest,
  gitState: GitWorkingState | null
): StatStamp[] {
  const candidates = new Set<string>([
    "",
    ".gitignore",
    "package.json",
    "tsconfig.json",
    "jsconfig.json",
    "pnpm-workspace.yaml",
    "snapshot.config.json",
    "snapshot.config.ts",
    "snapshot.config.js",
    "snapshot.config.mjs",
    "snapshot.config.cjs",
  ]);
  if (gitState !== null) {
    if (gitState.dirtyPaths.length > 500) return [];
    for (const dirty of gitState.dirtyPaths) candidates.add(dirty);
  } else {
    if (manifest.files.length > 500) return [];
    // A new file in a pre-existing directory changes that directory's mtime, not the root's.
    // Ancestors of included files were stamped, but an empty (or previously all-ignored)
    // directory had no included descendant, so `lib/new.ts` was invisible until something else
    // changed. Stamp every directory, bounded; over the bound, bypass the cache entirely.
    const directories: string[] = [];
    const pending = [""];
    while (pending.length > 0) {
      const directory = pending.shift() as string;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(path.join(config.cwd, directory), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        const relative = directory === "" ? entry.name : directory + "/" + entry.name;
        directories.push(relative);
        pending.push(relative);
        if (directories.length > 500) return [];
      }
    }
    for (const directory of directories) candidates.add(directory);
    for (const file of manifest.files) {
      candidates.add(file.relativePath);
      // Every ancestor directory, not only the immediate parent: a new file in `src/` changes
      // `src`'s mtime, and with only `src/deep` stamped the cached index saw no change.
      let dir = path.posix.dirname(file.relativePath);
      while (dir !== "." && dir !== "/" && dir.length > 0) {
        candidates.add(dir);
        const parent = path.posix.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
  }
  const stamps: StatStamp[] = [];
  for (const relative of [...candidates].sort((left, right) => left.localeCompare(right))) {
    const target = relative.length === 0 ? config.cwd : path.join(config.cwd, relative);
    try {
      const stat = fs.lstatSync(target);
      stamps.push({
        path: relative,
        exists: true,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
    } catch {
      stamps.push({ path: relative, exists: false, mtimeMs: 0, size: 0 });
    }
  }
  return stamps;
}

function stampsMatch(cwd: string, stamps: readonly StatStamp[]): boolean {
  if (stamps.length === 0) return false;
  for (const stamp of stamps) {
    const target = stamp.path.length === 0 ? cwd : path.join(cwd, stamp.path);
    try {
      const stat = fs.lstatSync(target);
      if (!stamp.exists || stat.mtimeMs !== stamp.mtimeMs || stat.size !== stamp.size) {
        return false;
      }
    } catch {
      if (stamp.exists) return false;
    }
  }
  return true;
}

export function liveIndexCachePath(config: ResolvedSnapshotConfig): string {
  const key = sha256Hex(config.cwd.replace(/\\/g, "/") + "\0" + config.outDir);
  return path.join(cacheDirectory(), "live-index", key + ".json");
}

function isStatStamp(value: unknown): value is StatStamp {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.path === "string" &&
    typeof record.exists === "boolean" &&
    typeof record.mtimeMs === "number" &&
    typeof record.size === "number"
  );
}

function isOverlayStats(value: unknown): value is NonNullable<TrustEnvelope["overlayStats"]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.reusedFromManifest === "number" &&
    typeof record.reparsedChanged === "number" &&
    typeof record.added === "number" &&
    typeof record.deleted === "number"
  );
}

function readCache(config: ResolvedSnapshotConfig): CacheEnvelope | null {
  const file = liveIndexCachePath(config);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const candidate = parsed as Record<string, unknown>;
  if (candidate.schemaVersion !== 2) return null;
  if (candidate.generatorVersion !== GENERATOR_VERSION) return null;
  if (candidate.configDigest !== configDigest(config)) return null;
  if (candidate.root !== config.cwd) return null;
  if (
    candidate.baselineFingerprint !== null &&
    typeof candidate.baselineFingerprint !== "string"
  ) {
    return null;
  }
  if (
    candidate.indexSource !== "live-memory" &&
    candidate.indexSource !== "live-overlay" &&
    candidate.indexSource !== "snapshot"
  ) {
    return null;
  }
  if (candidate.freshness !== "current" && candidate.freshness !== "live-computed") return null;
  if (!isOverlayStats(candidate.overlayStats)) return null;
  if (candidate.gitHead !== null && typeof candidate.gitHead !== "string") return null;
  if (candidate.gitStatusDigest !== null && typeof candidate.gitStatusDigest !== "string") return null;
  if (!Array.isArray(candidate.watchStamps) || !candidate.watchStamps.every(isStatStamp)) return null;
  if (describeManifestShapeProblem(candidate.manifest) !== null) return null;
  return candidate as unknown as CacheEnvelope;
}

function writeCache(config: ResolvedSnapshotConfig, payload: CacheEnvelope): void {
  try {
    const file = liveIndexCachePath(config);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = file + "." + process.pid + "." + Date.now() + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temporary, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      return;
    }
  } catch {
    return;
  }
}

function overlayStats(
  baseline: Manifest | null,
  current: Manifest
): NonNullable<TrustEnvelope["overlayStats"]> {
  if (baseline === null) {
    return {
      reusedFromManifest: 0,
      reparsedChanged: 0,
      added: current.files.length,
      deleted: 0,
    };
  }
  const prior = new Map(baseline.files.map((file) => [file.relativePath, file.hashSha256]));
  const present = new Map(current.files.map((file) => [file.relativePath, file.hashSha256]));
  let reused = 0;
  let changed = 0;
  let added = 0;
  let deleted = 0;
  for (const [relativePath, hash] of present) {
    const before = prior.get(relativePath);
    if (before === undefined) added += 1;
    else if (before === hash) reused += 1;
    else changed += 1;
  }
  for (const relativePath of prior.keys()) {
    if (!present.has(relativePath)) deleted += 1;
  }
  return { reusedFromManifest: reused, reparsedChanged: changed, added, deleted };
}

function coverageFor(manifest: Manifest): { coverage: "complete" | "partial"; reasons: string[]; omitted: number } {
  const reasons: string[] = [];
  const readErrors = manifest.skipped.filter((skip) => skip.reason === "read-error").length;
  if (readErrors > 0) reasons.push(readErrors + " file(s) could not be read");
  let parseErrors = 0;
  let summariesOmitted = 0;
  for (const file of manifest.files) {
    const summary = file.summary;
    if (summary !== undefined && "parseErrors" in summary && typeof summary.parseErrors === "number") {
      parseErrors += summary.parseErrors;
    }
    if (file.summaryOmitted === true) summariesOmitted += 1;
  }
  if (parseErrors > 0) reasons.push(parseErrors + " syntax error(s) were reported while indexing");
  if (manifest.incomplete.length > 0) reasons.push(manifest.incomplete.length + " file(s) were incomplete");
  if (summariesOmitted > 0) reasons.push(summariesOmitted + " summary record(s) were omitted");
  return {
    coverage: reasons.length === 0 ? "complete" : "partial",
    reasons,
    omitted: manifest.incomplete.length + summariesOmitted,
  };
}

function trustFor(
  baseline: Manifest | null,
  manifest: Manifest,
  stats: NonNullable<TrustEnvelope["overlayStats"]>,
  source: TrustEnvelope["indexSource"],
  freshness: TrustEnvelope["freshness"]
): TrustEnvelope {
  const coverage = coverageFor(manifest);
  return {
    indexSource: source,
    freshness,
    coverage: coverage.coverage,
    ...(baseline === null ? {} : { snapshotFingerprint: baseline.fingerprint }),
    overlayStats: stats,
    sensitiveExcludedCount: manifest.skipped.filter((skip) => skip.reason === "sensitive-file").length,
    redactedLines: manifest.totals.redactedLines,
    omittedCount: coverage.omitted,
    unresolvedCount: 0,
    reasons: coverage.reasons,
  };
}

const CASE_INSENSITIVE_PATHS = process.platform === "win32" || process.platform === "darwin";

function buildFileSet(manifest: Manifest): Set<string> {
  const allowed = new Set<string>();
  for (const file of manifest.files) {
    allowed.add(CASE_INSENSITIVE_PATHS ? file.relativePath.toLowerCase() : file.relativePath);
  }
  return allowed;
}

function readRedacted(
  config: ResolvedSnapshotConfig,
  allowedFiles: ReadonlySet<string>,
  relativePath: string
): LiveReadResult | null {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (normalized.length === 0 || normalized.split("/").includes("..")) return null;
  if (isSensitivePath(normalized)) return null;
  const lookup = CASE_INSENSITIVE_PATHS ? normalized.toLowerCase() : normalized;
  if (!allowedFiles.has(lookup)) return null;
  let read = readConfinedBytes(config.cwd, normalized, MAX_READ_BYTES);
  if (!read.ok && read.reason === "not-file") {
    // `collectFiles` admits a file symlink whose canonical target is in the root, regular and
    // non-sensitive. `readConfinedBytes` refuses every symlink by design, so the live index
    // listed a file it could never read. Resolve the alias once and read the canonical target,
    // re-checking that the target is itself an admitted, non-sensitive path — the confinement
    // rule stays exactly the same.
    try {
      const alias = path.join(config.cwd, normalized);
      if (fs.lstatSync(alias).isSymbolicLink()) {
        const rootReal = fs.realpathSync(config.cwd);
        const targetReal = fs.realpathSync(alias);
        const targetRelative = path.relative(rootReal, targetReal).split(path.sep).join("/");
        if (
          targetRelative === "" ||
          targetRelative === ".." ||
          targetRelative.startsWith("../") ||
          path.isAbsolute(targetRelative) ||
          isSensitivePath(targetRelative)
        ) {
          return null;
        }
        const targetLookup = CASE_INSENSITIVE_PATHS
          ? targetRelative.toLowerCase()
          : targetRelative;
        if (!allowedFiles.has(targetLookup)) return null;
        read = readConfinedBytes(config.cwd, targetRelative, MAX_READ_BYTES);
      }
    } catch {
      return null;
    }
  }
  if (!read.ok) return null;
  const decoded = decodeText(read.bytes);
  if (decoded.binary) return null;
  const result = scanAndRedactSecrets(decoded.text, config.secretRules, normalized);
  const lines = new Set<number>();
  for (const finding of result.findings) lines.add(finding.line);
  return { text: result.redacted, redactedLines: lines.size };
}

export async function buildLiveIndex(
  config: ResolvedSnapshotConfig,
  options: LiveIndexOptions = {}
): Promise<LiveIndexResult> {
  if (options.serverSafe === true && config.includeSensitiveFiles) {
    throw new Error("Live indexing refuses includeSensitiveFiles in the MCP and serve transports.");
  }
  const useCache = options.useDiskCache !== false && process.env.SNAPSHOT_NO_CACHE !== "1";
  const baseline = readBaseline(config);
  if (options.requireExistingManifest === true && baseline === null) {
    throw new Error("Manifest not found at " + manifestPathFor(config) + ".");
  }

  const usableBaseline = baseline !== null && baselineUsable(baseline.manifest, config) ? baseline : null;
  const gitState = gitWorkingState(config.cwd);

  if (
    usableBaseline !== null &&
    gitState !== null &&
    gitState.dirtyPaths.length === 0 &&
    gitState.head === usableBaseline.manifest.git.commit &&
    usableBaseline.manifest.git.isDirty !== true
  ) {
    const stats = overlayStats(usableBaseline.manifest, usableBaseline.manifest);
    const allowedFiles = buildFileSet(usableBaseline.manifest);
    return {
      manifest: usableBaseline.manifest,
      trust: trustFor(usableBaseline.manifest, usableBaseline.manifest, stats, "snapshot", "current"),
      readRedactedFile: (relativePath) => readRedacted(config, allowedFiles, relativePath),
      dispose: () => undefined,
    };
  }

  const expectedBaselineFp = usableBaseline?.manifest.fingerprint ?? null;
  if (useCache) {
    const cached = readCache(config);
    if (
      cached !== null &&
      cached.baselineFingerprint === expectedBaselineFp &&
      stampsMatch(config.cwd, cached.watchStamps) &&
      (gitState === null
        ? cached.gitHead === null && cached.gitStatusDigest === null
        : cached.gitHead === gitState.head && cached.gitStatusDigest === gitState.statusDigest)
    ) {
      const allowedFiles = buildFileSet(cached.manifest);
      return {
        manifest: cached.manifest,
        trust: trustFor(
          usableBaseline?.manifest ?? null,
          cached.manifest,
          cached.overlayStats,
          cached.indexSource,
          cached.freshness
        ),
        readRedactedFile: (relativePath) => readRedacted(config, allowedFiles, relativePath),
        dispose: () => undefined,
      };
    }
  }

  const current = generateSnapshot(config, { dryRun: true, indexOnly: true });
  const stats = overlayStats(usableBaseline?.manifest ?? null, current);
  const changed = stats.added + stats.deleted + stats.reparsedChanged;
  const source: TrustEnvelope["indexSource"] =
    usableBaseline === null ? "live-memory" : changed === 0 ? "snapshot" : "live-overlay";
  const freshness: TrustEnvelope["freshness"] =
    source === "snapshot" || (gitState !== null && gitState.dirtyPaths.length === 0)
      ? "current"
      : "live-computed";
  if (useCache) {
    const watchStamps = collectStatStamps(config, current, gitState);
    if (watchStamps.length > 0) {
      writeCache(config, {
        schemaVersion: 2,
        generatorVersion: GENERATOR_VERSION,
        configDigest: configDigest(config),
        root: config.cwd,
        baselineFingerprint: expectedBaselineFp,
        indexSource: source,
        freshness,
        overlayStats: stats,
        gitHead: gitState?.head ?? null,
        gitStatusDigest: gitState?.statusDigest ?? null,
        watchStamps,
        manifest: current,
      });
    }
  }
  const allowedFiles = buildFileSet(current);
  return {
    manifest: current,
    trust: trustFor(usableBaseline?.manifest ?? null, current, stats, source, freshness),
    readRedactedFile: (relativePath) => readRedacted(config, allowedFiles, relativePath),
    dispose: () => undefined,
  };
}
