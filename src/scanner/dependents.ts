import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { stripJsonComments } from "../ast/structured.js";
import { readConfinedText } from "../security/confine.js";
import type { EdgeProvenance } from "../types.js";

const RELATIVE_SPECIFIER = /^\.{1,2}\//;
const IMPORT_CANDIDATE_SUFFIXES = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.js",
  "/index.mjs",
  "/index.jsx",
];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const PYTHON_EXTENSIONS = new Set([".py", ".pyi"]);
const RUBY_EXTENSIONS = new Set([".rb", ".rake", ".gemspec"]);
const C_EXTENSIONS = new Set([".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hxx", ".m", ".mm"]);
const PYTHON_SUFFIXES = [".py", ".pyi", "/__init__.py", "/__init__.pyi"];
const CASE_INSENSITIVE_FILESYSTEM = process.platform === "win32" || process.platform === "darwin";
const MAX_CONFIG_FILES = 64;
const MAX_PACKAGE_FILES = 64;
const MAX_CONFIG_BYTES = 4 * 1024 * 1024;
const MAX_PACKAGE_BYTES = 1 * 1024 * 1024;

interface TsconfigPathRule {
  pattern: string;
  targets: readonly string[];
}

export interface TsconfigPaths {
  baseUrl: string | null;
  pathsBasePath?: string | null;
  paths: readonly TsconfigPathRule[];
}

export interface ConfigPathEntry {
  configDir: string;
  baseUrl: string | null;
  pathsBasePath?: string | null;
  paths: readonly TsconfigPathRule[];
  rootDir?: string;
  outDir?: string;
}

export interface PackageAliasMap {
  packageDir: string;
  name?: string;
  subpathImports: ReadonlyArray<{ pattern: string; targets: readonly string[] }>;
  exportsMap: ReadonlyArray<{ subpath: string; targets: readonly string[] }>;
  rootDir?: string;
  outDir?: string;
}

export interface WorkspaceResolutionContext {
  configs: readonly ConfigPathEntry[];
  packages: readonly PackageAliasMap[];
}

export interface ImportResolver {
  byPath: Map<string, string>;
  byPathFolded: Map<string, string>;
  byStem: Map<string, string>;
  byStemFolded: Map<string, string>;
  tsconfig: TsconfigPaths | null;
  workspace: WorkspaceResolutionContext | null;
}

export interface ImportCandidate {
  relativePath: string;
}

export interface ImportResolverOptions {
  extraPaths?: Iterable<string>;
  tsconfig?: TsconfigPaths | null;
  workspace?: WorkspaceResolutionContext | null;
  cwd?: string;
}

export interface ResolvedSpecifier {
  target: string;
  provenance: EdgeProvenance;
}

function repositoryRelative(cwd: string, target: string): string | null {
  const absolute = path.isAbsolute(target) ? target : path.resolve(cwd, target);
  const relative = path.relative(cwd, absolute).replace(/\\/g, "/");
  return relative.length === 0 ||
    (relative !== ".." &&
      !relative.startsWith(".." + path.sep) &&
      !relative.startsWith("../") &&
      !path.isAbsolute(relative))
    ? relative
    : null;
}

function insideCwd(cwd: string, file: string): string | null {
  return repositoryRelative(cwd, file);
}

function readJson(cwd: string, relativePath: string, maxBytes: number): unknown {
  const read = readConfinedText(cwd, relativePath, maxBytes);
  if (!read.ok) return null;
  try {
    return JSON.parse(stripJsonComments(read.text)) as unknown;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function flattenTargets(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap((item) => flattenTargets(item, depth + 1));
  const record = asRecord(value);
  if (record === null || depth >= 5) return [];
  const out: string[] = [];
  for (const item of Object.values(record)) out.push(...flattenTargets(item, depth + 1));
  return out;
}

function normalizeTarget(raw: string): string | null {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (trimmed.length === 0) return null;
  const withoutPrefix = trimmed.replace(/^\.\//, "");
  if (withoutPrefix.startsWith("/") || /^[A-Za-z]:\//.test(withoutPrefix)) return null;
  const normalized = path.posix.normalize(withoutPrefix);
  if (normalized === ".." || normalized.startsWith("../")) return null;
  return normalized;
}

function targetList(value: unknown): string[] {
  return flattenTargets(value)
    .map(normalizeTarget)
    .filter((target): target is string => target !== null);
}

function parseExports(value: unknown): Array<{ subpath: string; targets: readonly string[] }> {
  if (typeof value === "string" || Array.isArray(value)) {
    return [{ subpath: ".", targets: targetList(value) }];
  }
  const record = asRecord(value);
  if (record === null) return [];
  const keys = Object.keys(record);
  if (keys.some((key) => key.startsWith("."))) {
    return keys
      .filter((key) => key.startsWith("."))
      .map((key) => ({ subpath: key, targets: targetList(record[key]) }));
  }
  return [{ subpath: ".", targets: targetList(value) }];
}

function parseImports(value: unknown): Array<{ pattern: string; targets: readonly string[] }> {
  const record = asRecord(value);
  if (record === null) return [];
  return Object.entries(record)
    .filter(([key]) => key.startsWith("#"))
    .map(([pattern, target]) => ({ pattern, targets: targetList(target) }));
}

function readPackageJson(
  cwd: string,
  packageDir: string
): { name?: string; imports: Array<{ pattern: string; targets: readonly string[] }>; exports: Array<{ subpath: string; targets: readonly string[] }> } | null {
  const relative = packageDir.length === 0 ? "package.json" : packageDir + "/package.json";
  const parsed = asRecord(readJson(cwd, relative, MAX_PACKAGE_BYTES));
  if (parsed === null) return null;
  const exportsMap = parseExports(parsed.exports);
  if (exportsMap.length === 0) {
    const targets: string[] = [];
    for (const key of ["module", "main", "types"]) {
      const value = parsed[key];
      if (typeof value === "string") {
        const normalized = normalizeTarget(value);
        if (normalized !== null) targets.push(normalized);
      }
    }
    if (targets.length > 0) exportsMap.push({ subpath: ".", targets });
  }
  return {
    ...(typeof parsed.name === "string" ? { name: parsed.name } : {}),
    imports: parseImports(parsed.imports),
    exports: exportsMap,
  };
}

function parsePnpmWorkspace(cwd: string): string[] {
  const read = readConfinedText(cwd, "pnpm-workspace.yaml", MAX_PACKAGE_BYTES);
  if (!read.ok) return [];
  const patterns: string[] = [];
  let inPackages = false;
  for (const rawLine of read.text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, "").trimEnd();
    if (line.trim().length === 0) continue;
    if (!/^\s/.test(line)) {
      inPackages = /^packages:\s*$/.test(line);
      continue;
    }
    if (!inPackages) continue;
    const match = /^\s*-\s+(.+?)\s*$/.exec(line);
    if (match === null) continue;
    const value = match[1].replace(/^['"]|['"]$/g, "").trim();
    if (value.length > 0 && !value.startsWith("!")) patterns.push(value);
  }
  return patterns;
}

function listChildDirectories(cwd: string, relativeDir: string): string[] {
  const absolute = path.resolve(cwd, relativeDir);
  const relative = repositoryRelative(cwd, absolute);
  if (relative === null) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absolute === cwd ? cwd : absolute, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const child = relative.length === 0 ? entry.name : relative + "/" + entry.name;
    if (child.split("/").includes("node_modules")) continue;
    out.push(child);
  }
  return out.sort();
}

function expandWorkspacePattern(cwd: string, rawPattern: string): string[] {
  let pattern = rawPattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (pattern.length === 0 || pattern.startsWith("/") || pattern.split("/").includes("..")) return [];
  if (pattern.endsWith("/**")) pattern = pattern.slice(0, -3) + "/*";
  if (pattern.endsWith("/*")) {
    const base = pattern.slice(0, -2);
    return listChildDirectories(cwd, base).filter(
      (dir) => fs.existsSync(path.join(cwd, dir, "package.json"))
    );
  }
  if (pattern.includes("*")) {
    const base = path.posix.dirname(pattern);
    const direct = listChildDirectories(cwd, base === "." ? "" : base);
    return direct.filter((dir) => fs.existsSync(path.join(cwd, dir, "package.json")));
  }
  return fs.existsSync(path.join(cwd, pattern, "package.json")) ? [pattern] : [];
}

function workspaceDirectories(cwd: string, files: readonly string[]): string[] {
  const root = asRecord(readJson(cwd, "package.json", MAX_PACKAGE_BYTES));
  const patterns: string[] = [];
  if (root !== null) {
    const workspaces = root.workspaces;
    if (Array.isArray(workspaces)) {
      for (const item of workspaces) if (typeof item === "string") patterns.push(item);
    } else {
      const record = asRecord(workspaces);
      if (record !== null && Array.isArray(record.packages)) {
        for (const item of record.packages) if (typeof item === "string") patterns.push(item);
      }
    }
  }
  patterns.push(...parsePnpmWorkspace(cwd));
  const directories = new Set<string>([""]);
  for (const pattern of patterns) {
    for (const dir of expandWorkspacePattern(cwd, pattern)) directories.add(dir);
  }
  for (const relativePath of files) {
    if (!relativePath.endsWith("package.json")) continue;
    if (relativePath.split("/").includes("node_modules")) continue;
    const dir = path.posix.dirname(relativePath);
    directories.add(dir === "." ? "" : dir);
  }
  return [...directories].slice(0, MAX_PACKAGE_FILES);
}

function parseWorkspaceConfig(cwd: string, relativePath: string): ConfigPathEntry | null {
  const read = readConfinedText(cwd, relativePath, MAX_CONFIG_BYTES);
  if (!read.ok) return null;
  const absolutePath = path.resolve(cwd, relativePath);
  const parsed = ts.parseConfigFileTextToJson(absolutePath, read.text);
  if (parsed.error !== undefined) return null;
  const parseHost: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    readDirectory: () => [],
    fileExists: (file) => {
      const inside = insideCwd(cwd, file);
      return inside !== null && readConfinedText(cwd, inside).ok;
    },
    readFile: (file) => {
      const inside = insideCwd(cwd, file);
      if (inside === null) return undefined;
      const content = readConfinedText(cwd, inside);
      return content.ok ? content.text : undefined;
    },
    getDirectories: () => [],
  };
  let options: ts.CompilerOptions;
  try {
    options = ts.parseJsonConfigFileContent(
      parsed.config,
      parseHost,
      path.dirname(absolutePath),
      undefined,
      absolutePath
    ).options;
  } catch {
    return null;
  }
  const configDir = path.posix.dirname(relativePath).replace(/^\.$/, "");
  const baseUrl =
    typeof options.baseUrl === "string"
      ? repositoryRelative(cwd, path.resolve(path.dirname(absolutePath), options.baseUrl))
      : null;
  const paths: TsconfigPathRule[] = [];
  if (options.paths !== undefined) {
    for (const [pattern, targets] of Object.entries(options.paths)) {
      if (!Array.isArray(targets)) continue;
      paths.push({
        pattern,
        targets: targets.map((target) => String(target).replace(/\\/g, "/")),
      });
    }
  }
  const rootDir =
    typeof options.rootDir === "string"
      ? repositoryRelative(cwd, path.resolve(path.dirname(absolutePath), options.rootDir))
      : undefined;
  const outDir =
    typeof options.outDir === "string"
      ? repositoryRelative(cwd, path.resolve(path.dirname(absolutePath), options.outDir))
      : undefined;
  if (baseUrl === null && paths.length === 0 && rootDir === undefined && outDir === undefined) {
    return null;
  }
  const pathsBasePath =
    typeof options.pathsBasePath === "string"
      ? repositoryRelative(cwd, options.pathsBasePath)
      : null;
  return {
    configDir,
    baseUrl,
    ...(pathsBasePath === null ? {} : { pathsBasePath }),
    paths,
    ...(rootDir === null || rootDir === undefined ? {} : { rootDir }),
    ...(outDir === null || outDir === undefined ? {} : { outDir }),
  };
}

/**
 * True when a repository-relative candidate stays inside the repository.
 *
 * `configCandidates` probes the filesystem up the directory chain of every
 * scanned path. A path carrying `..` (or an absolute or drive-rooted one) makes
 * `path.join(cwd, candidate)` name something outside the repository, which turns
 * an existence probe into an oracle for arbitrary host paths. Scanner output is
 * repository-relative by construction; this makes the probe rely on that instead
 * of assuming it.
 */
export function isConfinedCandidate(value: string): boolean {
  if (value.length === 0) return false;
  const normalised = value.replaceAll("\\", "/");
  if (normalised.startsWith("/") || /^[A-Za-z]:/.test(normalised)) return false;
  return !normalised.split("/").includes("..");
}

function configCandidates(cwd: string, files: readonly string[], packageDirs: readonly string[]): string[] {
  const candidates = new Set<string>(["tsconfig.json", "jsconfig.json"]);
  const confinedFiles = files.filter(isConfinedCandidate);
  for (const relativePath of confinedFiles) {
    if (relativePath.split("/").includes("node_modules")) continue;
    const base = path.posix.basename(relativePath);
    if (base === "tsconfig.json" || base === "jsconfig.json") candidates.add(relativePath);
  }
  for (const dir of packageDirs) {
    for (const base of ["tsconfig.json", "jsconfig.json"]) {
      const candidate = dir.length === 0 ? base : dir + "/" + base;
      if (!isConfinedCandidate(candidate)) continue;
      if (fs.existsSync(path.join(cwd, candidate))) candidates.add(candidate);
    }
  }
  for (const relativePath of confinedFiles) {
    if (relativePath.split("/").includes("node_modules")) continue;
    let dir = path.posix.dirname(relativePath);
    while (dir !== "." && dir.length > 0) {
      for (const base of ["tsconfig.json", "jsconfig.json"]) {
        const candidate = dir + "/" + base;
        if (!isConfinedCandidate(candidate)) continue;
        if (fs.existsSync(path.join(cwd, candidate))) candidates.add(candidate);
      }
      dir = path.posix.dirname(dir);
    }
  }
  return [...candidates]
    .filter((relativePath) => {
      if (!fs.existsSync(path.join(cwd, relativePath))) return false;
      const stat = fs.lstatSync(path.join(cwd, relativePath));
      return stat.isFile() && !stat.isSymbolicLink();
    })
    .slice(0, MAX_CONFIG_FILES * 2);
}

function collectWorkspaceConfigs(
  cwd: string,
  files: readonly string[],
  packageDirs: readonly string[]
): ConfigPathEntry[] {
  const byDirectory = new Map<string, ConfigPathEntry>();
  for (const candidate of configCandidates(cwd, files, packageDirs)) {
    const entry = parseWorkspaceConfig(cwd, candidate);
    if (entry === null) continue;
    const existing = byDirectory.get(entry.configDir);
    if (existing === undefined || path.posix.basename(candidate) === "tsconfig.json") {
      byDirectory.set(entry.configDir, entry);
    }
    if (byDirectory.size >= MAX_CONFIG_FILES) break;
  }
  return [...byDirectory.values()].sort((left, right) => {
    const leftDepth = left.configDir.length === 0 ? 0 : left.configDir.split("/").length;
    const rightDepth = right.configDir.length === 0 ? 0 : right.configDir.split("/").length;
    return rightDepth - leftDepth || left.configDir.localeCompare(right.configDir);
  });
}

export function workspaceResolutionFor(
  cwd: string,
  files: readonly (string | ImportCandidate)[] = []
): WorkspaceResolutionContext {
  const relativeFiles = files.map((file) => (typeof file === "string" ? file : file.relativePath));
  const packageDirs = workspaceDirectories(cwd, relativeFiles);
  const configs = collectWorkspaceConfigs(cwd, relativeFiles, packageDirs);
  const packages: PackageAliasMap[] = [];
  for (const packageDir of packageDirs) {
    const packageJson = readPackageJson(cwd, packageDir);
    if (packageJson === null && packageDir.length > 0) continue;
    const config = configs.find((entry) => entry.configDir === packageDir);
    packages.push({
      packageDir,
      ...(packageJson?.name === undefined ? {} : { name: packageJson.name }),
      subpathImports: packageJson?.imports ?? [],
      exportsMap: packageJson?.exports ?? [],
      ...(config?.rootDir === undefined ? {} : { rootDir: config.rootDir }),
      ...(config?.outDir === undefined ? {} : { outDir: config.outDir }),
    });
  }
  return {
    configs,
    packages: packages.sort((left, right) => {
      const leftDepth = left.packageDir.length === 0 ? 0 : left.packageDir.split("/").length;
      const rightDepth = right.packageDir.length === 0 ? 0 : right.packageDir.split("/").length;
      return rightDepth - leftDepth || left.packageDir.localeCompare(right.packageDir);
    }),
  };
}

export function tsconfigFromWorkspace(
  workspace: WorkspaceResolutionContext | null
): TsconfigPaths | null {
  const root = workspace?.configs.find((entry) => entry.configDir === "");
  if (root === undefined || (root.baseUrl === null && root.paths.length === 0)) return null;
  return {
    baseUrl: root.baseUrl,
    ...(root.pathsBasePath === undefined || root.pathsBasePath === null ? {} : { pathsBasePath: root.pathsBasePath }),
    paths: root.paths,
  };
}

export function tsconfigPathsFor(cwd: string): TsconfigPaths | null {
  return tsconfigFromWorkspace(workspaceResolutionFor(cwd));
}

function rememberFirst(map: Map<string, string>, key: string, value: string): void {
  if (!map.has(key)) map.set(key, value);
}

function synthesizeWorkspace(tsconfig: TsconfigPaths | null | undefined): WorkspaceResolutionContext | null {
  if (tsconfig === undefined || tsconfig === null) return null;
  return {
    configs: [{
      configDir: "",
      baseUrl: tsconfig.baseUrl,
      ...(tsconfig.pathsBasePath === undefined || tsconfig.pathsBasePath === null ? {} : { pathsBasePath: tsconfig.pathsBasePath }),
      paths: tsconfig.paths,
    }],
    packages: [],
  };
}

export function buildImportResolver(
  files: readonly ImportCandidate[],
  options: ImportResolverOptions = {}
): ImportResolver {
  const byPath = new Map<string, string>();
  const byPathFolded = new Map<string, string>();
  const byStem = new Map<string, string>();
  const byStemFolded = new Map<string, string>();
  const register = (relativePath: string): void => {
    const normalized = relativePath.replace(/\\/g, "/");
    rememberFirst(byPath, normalized, normalized);
    if (CASE_INSENSITIVE_FILESYSTEM) rememberFirst(byPathFolded, normalized.toLowerCase(), normalized);
    const extension = path.posix.extname(normalized);
    if (!SOURCE_EXTENSIONS.has(extension)) return;
    const stem = normalized.slice(0, -extension.length);
    rememberFirst(byStem, stem, normalized);
    if (CASE_INSENSITIVE_FILESYSTEM) rememberFirst(byStemFolded, stem.toLowerCase(), normalized);
    if (path.posix.basename(stem) === "index") {
      const directory = path.posix.dirname(stem);
      rememberFirst(byStem, directory, normalized);
      if (CASE_INSENSITIVE_FILESYSTEM) rememberFirst(byStemFolded, directory.toLowerCase(), normalized);
    }
  };
  for (const file of files) register(file.relativePath);
  if (options.extraPaths !== undefined) {
    for (const extra of options.extraPaths) if (!byPath.has(extra)) register(extra);
  }
  const workspace =
    options.workspace ??
    synthesizeWorkspace(options.tsconfig ?? null) ??
    (options.cwd === undefined ? null : workspaceResolutionFor(options.cwd, files));
  const rootConfig = workspace?.configs.find((entry) => entry.configDir === "");
  const tsconfig =
    options.tsconfig !== undefined
      ? options.tsconfig
      : rootConfig === undefined
        ? null
        : {
            baseUrl: rootConfig.baseUrl,
            ...(rootConfig.pathsBasePath === undefined || rootConfig.pathsBasePath === null
              ? {}
              : { pathsBasePath: rootConfig.pathsBasePath }),
            paths: rootConfig.paths,
          };
  return { byPath, byPathFolded, byStem, byStemFolded, tsconfig, workspace };
}

function lookupFunctions(resolver: ImportResolver): {
  exact: (key: string) => string | null;
  firstOf: (candidates: readonly string[]) => string | null;
  lookupPath: (joined: string) => string | null;
} {
  const exact = (key: string): string | null =>
    resolver.byPath.get(key) ??
    (CASE_INSENSITIVE_FILESYSTEM ? resolver.byPathFolded.get(key.toLowerCase()) : undefined) ??
    null;
  const firstOf = (candidates: readonly string[]): string | null => {
    for (const candidate of candidates) {
      const hit = exact(candidate);
      if (hit !== null) return hit;
    }
    return null;
  };
  const byStem = (key: string): string | null =>
    resolver.byStem.get(key) ??
    (CASE_INSENSITIVE_FILESYSTEM ? resolver.byStemFolded.get(key.toLowerCase()) : undefined) ??
    null;
  const lookupPath = (joined: string): string | null => {
    const direct = exact(joined);
    if (direct !== null) return direct;
    for (const suffix of IMPORT_CANDIDATE_SUFFIXES) {
      const hit = exact(joined + suffix);
      if (hit !== null) return hit;
    }
    const stem = joined.replace(/\.(?:js|mjs|cjs|jsx)$/, "");
    return byStem(joined) ?? byStem(stem);
  };
  return { exact, firstOf, lookupPath };
}

function matchPattern(pattern: string, specifier: string): string | null {
  const star = pattern.indexOf("*");
  if (star === -1) return specifier === pattern ? "" : null;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (
    specifier.length < prefix.length + suffix.length ||
    !specifier.startsWith(prefix) ||
    !specifier.endsWith(suffix)
  ) {
    return null;
  }
  return specifier.slice(prefix.length, specifier.length - suffix.length);
}

function isAncestorDirectory(directory: string, file: string): boolean {
  if (directory.length === 0) return true;
  if (CASE_INSENSITIVE_FILESYSTEM) {
    const left = directory.toLowerCase();
    const right = file.toLowerCase();
    return right === left || right.startsWith(left + "/");
  }
  return file === directory || file.startsWith(directory + "/");
}

function resolvePackageImport(
  fromFile: string,
  specifier: string,
  resolver: ImportResolver,
  lookupPath: (joined: string) => string | null
): string | null {
  const packages = (resolver.workspace?.packages ?? []).filter(
    (entry) => entry.subpathImports.length > 0 && isAncestorDirectory(entry.packageDir, fromFile)
  );
  for (const entry of packages) {
    for (const rule of entry.subpathImports) {
      const captured = matchPattern(rule.pattern, specifier);
      if (captured === null) continue;
      for (const target of rule.targets) {
        const substituted = target.split("*").join(captured);
        const joined = path.posix.normalize(path.posix.join(entry.packageDir, substituted));
        const hit = lookupPath(joined);
        if (hit !== null) return hit;
      }
    }
  }
  return null;
}

function mapBuiltExport(
  packageEntry: PackageAliasMap,
  target: string,
  lookupPath: (joined: string) => string | null
): string | null {
  const normalized = target.replace(/^\.\//, "");
  const direct = lookupPath(path.posix.normalize(path.posix.join(packageEntry.packageDir, normalized)));
  if (direct !== null) return direct;
  if (packageEntry.outDir !== undefined && packageEntry.rootDir !== undefined) {
    const repoTarget = path.posix.normalize(
      path.posix.join(packageEntry.packageDir, normalized)
    );
    const outPrefix = packageEntry.outDir.length === 0 ? "" : packageEntry.outDir + "/";
    if (outPrefix.length > 0 && repoTarget.startsWith(outPrefix)) {
      const mapped = path.posix.join(packageEntry.rootDir, repoTarget.slice(outPrefix.length));
      // A declaration target names the same source as the JavaScript target. `lookupPath`
      // strips `.js`/`.mjs` but not `.d.ts`, so a package whose only exported `types` path is
      // `./compiled/index.d.ts` never mapped back to `src/index.ts`.
      const withoutDeclaration = mapped.replace(/\.d\.[cm]?ts$/, "");
      const hit = lookupPath(path.posix.normalize(withoutDeclaration));
      if (hit !== null) return hit;
    }
  }
  for (const prefix of ["dist/", "lib/", "build/"]) {
    if (normalized.startsWith(prefix)) {
      const mapped = path.posix.join(packageEntry.packageDir, "src", normalized.slice(prefix.length));
      const withoutDeclaration = mapped.replace(/\.d\.[cm]?ts$/, "").replace(/\.(?:[cm]?[jt]sx?)$/, "");
      const hit = lookupPath(path.posix.normalize(withoutDeclaration));
      if (hit !== null) return hit;
    }
  }
  return null;
}

function resolveWorkspacePackage(
  specifier: string,
  resolver: ImportResolver,
  lookupPath: (joined: string) => string | null
): string | null {
  for (const entry of resolver.workspace?.packages ?? []) {
    if (entry.name === undefined) continue;
    let subpath: string;
    if (specifier === entry.name) subpath = ".";
    else if (specifier.startsWith(entry.name + "/")) subpath = "./" + specifier.slice(entry.name.length + 1);
    else continue;
    for (const exported of entry.exportsMap) {
      const captured = matchPattern(exported.subpath, subpath);
      if (captured === null) continue;
      for (const target of exported.targets) {
        const substituted = target.split("*").join(captured);
        const hit = mapBuiltExport(entry, substituted, lookupPath);
        if (hit !== null) return hit;
      }
    }
    if (subpath === ".") {
      for (const fallback of ["src/index.ts", "src/index.tsx", "index.ts", "index.tsx"]) {
        const hit = lookupPath(path.posix.join(entry.packageDir, fallback));
        if (hit !== null) return hit;
      }
    } else {
      const rest = subpath.slice(2);
      for (const fallback of [
        "src/" + rest + ".ts",
        "src/" + rest + ".tsx",
        "src/" + rest + "/index.ts",
        "src/" + rest + "/index.tsx",
      ]) {
        const hit = lookupPath(path.posix.join(entry.packageDir, fallback));
        if (hit !== null) return hit;
      }
    }
  }
  return null;
}

export function resolveSpecifierDetailed(
  fromFile: string,
  specifier: string,
  resolver: ImportResolver
): ResolvedSpecifier | null {
  const extension = path.posix.extname(fromFile).toLowerCase();
  const { exact, firstOf, lookupPath } = lookupFunctions(resolver);
  if (PYTHON_EXTENSIONS.has(extension) && specifier.startsWith(".")) {
    const dots = /^\.+/.exec(specifier)?.[0].length ?? 0;
    const rest = specifier.slice(dots).replace(/\./g, "/");
    let base = path.posix.dirname(fromFile);
    for (let up = 1; up < dots; up += 1) base = path.posix.dirname(base);
    const joined = rest ? path.posix.normalize(path.posix.join(base, rest)) : base;
    const target = firstOf([joined, ...PYTHON_SUFFIXES.map((suffix) => joined + suffix)]);
    return target === null ? null : { target, provenance: "relative-import" };
  }
  if (RUBY_EXTENSIONS.has(extension) && specifier.startsWith("./")) {
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
    const target = firstOf([joined + ".rb", joined]);
    return target === null ? null : { target, provenance: "relative-import" };
  }
  if (C_EXTENSIONS.has(extension) && specifier.startsWith("./")) {
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
    const target = exact(joined);
    return target === null ? null : { target, provenance: "relative-import" };
  }
  if (extension === ".dart" && !specifier.includes(":")) {
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
    const target = firstOf([joined, joined + ".dart"]);
    return target === null ? null : { target, provenance: "relative-import" };
  }
  if (RELATIVE_SPECIFIER.test(specifier)) {
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
    const target = lookupPath(joined);
    return target === null ? null : { target, provenance: "relative-import" };
  }
  if (specifier.startsWith("#")) {
    const target = resolvePackageImport(fromFile, specifier, resolver, lookupPath);
    return target === null ? null : { target, provenance: "workspace-alias" };
  }
  const configs = (resolver.workspace?.configs ?? []).filter((entry) =>
    isAncestorDirectory(entry.configDir, fromFile)
  );
  for (const config of configs) {
    for (const rule of config.paths) {
      const captured = matchPattern(rule.pattern, specifier);
      if (captured === null) continue;
      const base = config.baseUrl ?? config.pathsBasePath ?? config.configDir;
      for (const target of rule.targets) {
        const substituted = target.split("*").join(captured);
        const joined = path.posix.normalize(path.posix.join(base, substituted));
        const hit = lookupPath(joined);
        if (hit !== null) return { target: hit, provenance: "tsconfig-alias" };
      }
    }
  }
  for (const config of configs) {
    if (config.baseUrl === null) continue;
    const hit = lookupPath(path.posix.normalize(path.posix.join(config.baseUrl, specifier)));
    if (hit !== null) return { target: hit, provenance: "tsconfig-alias" };
  }
  const workspaceHit = resolveWorkspacePackage(specifier, resolver, lookupPath);
  return workspaceHit === null ? null : { target: workspaceHit, provenance: "workspace-alias" };
}

export function resolveSpecifier(
  fromFile: string,
  specifier: string,
  resolver: ImportResolver
): string | null {
  return resolveSpecifierDetailed(fromFile, specifier, resolver)?.target ?? null;
}

export function importsChangedFile(
  importerPath: string,
  imports: readonly string[],
  changedPaths: ReadonlySet<string>,
  resolver: ImportResolver
): boolean {
  for (const specifier of imports) {
    const resolved = resolveSpecifier(importerPath, specifier, resolver);
    if (resolved !== null && changedPaths.has(resolved)) return true;
  }
  return false;
}
