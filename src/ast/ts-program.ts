import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";
import { readConfinedText } from "../security/confine.js";
import { isSensitivePath } from "../scanner/files.js";

// esbuild currently rewrites `import.meta.url` for the CJS bundles, but relying on that is a
// packaging bet: the bundle is also loaded by plain `require()`, where the ambient `require` is
// already available and cannot be undefined. Keep both paths explicit so a bundler change cannot
// turn a working CommonJS entry point into a load-time TypeError.
// esbuild's CommonJS output rewrites `import.meta.url` to a `file://` URL for the bundle, so
// this works in both formats. The packaging test loads all three `.cjs` entries with `require()`
// rather than trusting that rewrite: a bundler change must fail a test, not a consumer.
const requireFromHere: NodeRequire = createRequire(import.meta.url);
const TYPESCRIPT_LIB_DIR = path.dirname(requireFromHere.resolve("typescript"));
export const DEFAULT_MAX_PROGRAM_FILES = 2500;
const DEFAULT_TIMEOUT_MS = 4000;
const MAX_REFERENCES = 5000;
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

export type PrecisionMode = "ts-semantic" | "syntactic-fallback";

export interface TsProgramFile {
  relativePath: string;
  content?: string;
}

export interface ScopedProgramOptions {
  root: string;
  files: readonly TsProgramFile[];
  maxProgramFiles?: number;
  timeoutMs?: number;
}

export interface ScopedProgram {
  root: string;
  program: ts.Program | null;
  checker: ts.TypeChecker | null;
  fileCount: number;
  precisionMode: PrecisionMode;
  coverage: "complete" | "partial";
  reasons: string[];
  deadline: number;
}

export interface SymbolReference {
  path: string;
  line: number;
  column: number;
  name: string;
  isDefinition: boolean;
  confidence: "ts-semantic";
}

export interface SymbolReferencesOptions extends ScopedProgramOptions {
  symbolName: string;
  targetPath?: string;
  maxResults?: number;
}

export interface SymbolReferencesResult {
  symbol: string;
  targetPath?: string;
  precisionMode: PrecisionMode;
  coverage: "complete" | "partial";
  truncated: boolean;
  reasons: string[];
  references: SymbolReference[];
}

export interface PreciseCallersOptions extends ScopedProgramOptions {
  changedFiles: readonly string[];
  changedSymbols: Readonly<Record<string, readonly string[]>>;
}

export interface PreciseCallersResult {
  precisionMode: PrecisionMode;
  coverage: "complete" | "partial";
  reasons: string[];
  callers: Array<{ path: string; symbol: string; references: SymbolReference[] }>;
}

const CASE_INSENSITIVE_PATHS = process.platform === "win32" || process.platform === "darwin";

export interface SymbolQueryTarget {
  symbolName: string;
  targetPath?: string;
}

export interface MultiSymbolReferencesOptions extends ScopedProgramOptions {
  targets: readonly SymbolQueryTarget[];
  maxResults?: number;
}

export interface MultiSymbolReferencesResult {
  precisionMode: PrecisionMode;
  coverage: "complete" | "partial";
  truncated: boolean;
  reasons: string[];
  results: Array<{ symbol: string; targetPath?: string; references: SymbolReference[] }>;
}

function foldPathKey(value: string): string {
  return CASE_INSENSITIVE_PATHS ? path.resolve(value).toLowerCase() : path.resolve(value);
}

function canonicalRoot(root: string): string {
  try {
    return fs.realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

function inside(parent: string, child: string): boolean {
  const relative = path.relative(foldPathKey(parent), foldPathKey(child));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
  );
}

function canonicalCandidate(root: string, candidate: string): string | null {
  const absolute = path.isAbsolute(candidate) ? candidate : path.resolve(root, candidate);
  if (!inside(root, absolute)) return null;
  try {
    const stat = fs.lstatSync(absolute);
    if (!stat.isFile() && !stat.isSymbolicLink()) return null;
    const real = fs.realpathSync(absolute);
    if (!inside(root, real)) return null;
    const relative = path.relative(root, real).replace(/\\/g, "/");
    if (isSensitivePath(relative)) return null;
    return real;
  } catch {
    return null;
  }
}

function isTypeScriptLib(file: string): boolean {
  const absolute = path.isAbsolute(file) ? file : path.resolve(TYPESCRIPT_LIB_DIR, file);
  return inside(TYPESCRIPT_LIB_DIR, absolute) && /^lib(?:\.[^/\\]+)?\.d\.ts$/.test(path.basename(absolute));
}

function compilerOptionsFor(root: string): ts.CompilerOptions {
  let loaded: ts.CompilerOptions = {};
  const configFile = ["tsconfig.json", "jsconfig.json"].find((name) =>
    readConfinedText(root, name, 4 * 1024 * 1024).ok
  );
  const configPath = configFile === undefined ? null : path.join(root, configFile);
  const read = configFile === undefined ? null : readConfinedText(root, configFile, 4 * 1024 * 1024);
  if (read !== null && read.ok && configPath !== null) {
    const parsed = ts.parseConfigFileTextToJson(configPath, read.text);
    if (parsed.error === undefined) {
      const parseHost: ts.ParseConfigHost = {
        useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
        readDirectory: () => [],
        fileExists: (file) => {
          const relative = path.relative(root, file).replace(/\\/g, "/");
          return relative.length > 0 && !isSensitivePath(relative) && readConfinedText(root, relative).ok;
        },
        readFile: (file) => {
          const relative = path.relative(root, file).replace(/\\/g, "/");
          if (relative.length === 0 || isSensitivePath(relative)) return undefined;
          const text = readConfinedText(root, relative);
          return text.ok ? text.text : undefined;
        },
        getDirectories: () => [],
      };
      try {
        loaded = ts.parseJsonConfigFileContent(
          parsed.config,
          parseHost,
          root,
          undefined,
          configPath
        ).options;
      } catch {
        loaded = {};
      }
    }
  }
  return {
    ...loaded,
    noEmit: true,
    skipLibCheck: true,
    skipDefaultLibCheck: true,
    allowJs: true,
    checkJs: false,
    incremental: false,
    target: loaded.target ?? ts.ScriptTarget.ES2022,
    module: loaded.module ?? ts.ModuleKind.NodeNext,
    moduleResolution: loaded.moduleResolution ?? ts.ModuleResolutionKind.NodeNext,
    jsx: loaded.jsx ?? ts.JsxEmit.Preserve,
  };
}

function sourceKind(relativePath: string): ts.ScriptKind {
  const lower = relativePath.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function isSourcePath(relativePath: string): boolean {
  return SOURCE_EXTENSIONS.has(path.posix.extname(relativePath).toLowerCase());
}

export function createScopedProgram(options: ScopedProgramOptions): ScopedProgram {
  const root = canonicalRoot(options.root);
  const maxFiles = Math.max(1, options.maxProgramFiles ?? DEFAULT_MAX_PROGRAM_FILES);
  const deadline = Date.now() + Math.max(100, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const reasons: string[] = [];
  const overlay = new Map<string, string>();
  const rootNames: string[] = [];
  const seen = new Set<string>();
  for (const file of options.files) {
    const normalized = file.relativePath.replace(/\\/g, "/").replace(/^\.\/+/, "");
    if (!isSourcePath(normalized) || isSensitivePath(normalized)) continue;
    const absolute = path.resolve(root, normalized);
    const key = foldPathKey(absolute);
    if (!inside(root, absolute) || seen.has(key)) continue;
    seen.add(key);
    rootNames.push(absolute);
    if (file.content !== undefined) overlay.set(key, file.content);
  }
  if (rootNames.length > maxFiles) {
    return {
      root,
      program: null,
      checker: null,
      fileCount: rootNames.length,
      precisionMode: "syntactic-fallback",
      coverage: "partial",
      reasons: [
        "TypeScript compiler pass skipped: " +
          rootNames.length +
          " TS/JS files exceed the " +
          maxFiles +
          "-file cap; fell back to import-binding results",
      ],
      deadline,
    };
  }

  const allowed = new Set(rootNames.map((entry) => foldPathKey(entry)));
  const compilerOptions = compilerOptionsFor(root);
  const getCanonicalFileName = (fileName: string): string =>
    CASE_INSENSITIVE_PATHS ? fileName.toLowerCase() : fileName;

  const overlaidContent = (absolute: string): string | undefined => {
    const direct = overlay.get(foldPathKey(absolute));
    if (direct === undefined) return undefined;
    const relative = path.relative(root, absolute).replace(/\\/g, "/");
    return isSensitivePath(relative) ? undefined : direct;
  };

  const host: ts.CompilerHost = {
    getSourceFile: (fileName, languageVersion) => {
      const absolute = path.isAbsolute(fileName) ? fileName : path.resolve(root, fileName);
      const content = overlaidContent(absolute) ?? (() => {
        if (isTypeScriptLib(fileName)) {
          try {
            return fs.readFileSync(absolute, "utf8");
          } catch {
            return undefined;
          }
        }
        if (!allowed.has(foldPathKey(absolute))) return undefined;
        const confined = canonicalCandidate(root, absolute);
        if (confined === null) return undefined;
        const relative = path.relative(root, confined).replace(/\\/g, "/");
        if (isSensitivePath(relative)) return undefined;
        const read = readConfinedText(root, relative);
        return read.ok ? read.text : undefined;
      })();
      if (content === undefined) return undefined;
      return ts.createSourceFile(
        absolute,
        content,
        languageVersion,
        true,
        sourceKind(absolute)
      );
    },
    getDefaultLibFileName: (compilerOptions) =>
      path.join(TYPESCRIPT_LIB_DIR, ts.getDefaultLibFileName(compilerOptions)),
    writeFile: () => undefined,
    getCurrentDirectory: () => root,
    getCanonicalFileName,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getNewLine: () => "\n",
    fileExists: (fileName) => {
      const absolute = path.isAbsolute(fileName) ? fileName : path.resolve(root, fileName);
      if (overlaidContent(absolute) !== undefined) return true;
      if (isTypeScriptLib(fileName)) {
        try {
          return fs.statSync(absolute).isFile();
        } catch {
          return false;
        }
      }
      const relative = path.relative(root, absolute).replace(/\\/g, "/");
      if (isSensitivePath(relative)) return false;
      if (!allowed.has(foldPathKey(absolute))) return false;
      return canonicalCandidate(root, absolute) !== null;
    },
    readFile: (fileName) => {
      const absolute = path.isAbsolute(fileName) ? fileName : path.resolve(root, fileName);
      const overlaid = overlaidContent(absolute);
      if (overlaid !== undefined) return overlaid;
      if (isTypeScriptLib(fileName)) {
        try {
          return fs.readFileSync(absolute, "utf8");
        } catch {
          return undefined;
        }
      }
      if (!allowed.has(foldPathKey(absolute))) return undefined;
      const confined = canonicalCandidate(root, absolute);
      if (confined === null) return undefined;
      const relative = path.relative(root, confined).replace(/\\/g, "/");
      if (isSensitivePath(relative)) return undefined;
      const read = readConfinedText(root, relative);
      return read.ok ? read.text : undefined;
    },
    readDirectory: (directory, extensions) => {
      const absolute = path.resolve(directory);
      if (!inside(root, absolute)) return [];
      const result: string[] = [];
      for (const file of rootNames) {
        if (!inside(absolute, file)) continue;
        const extension = path.extname(file);
        if (!extensions.includes(extension)) continue;
        if (isSensitivePath(path.relative(root, file).replace(/\\/g, "/"))) continue;
        result.push(file);
      }
      return result.sort();
    },
    directoryExists: (directory) => {
      const absolute = path.isAbsolute(directory) ? directory : path.resolve(root, directory);
      if (isTypeScriptLib(directory)) return true;
      if (!inside(root, absolute)) return false;
      try {
        return fs.statSync(absolute).isDirectory();
      } catch {
        return false;
      }
    },
    getDirectories: () => [],
  };

  if (Date.now() > deadline) {
    reasons.push("TypeScript compiler pass deadline expired before program creation");
    return {
      root,
      program: null,
      checker: null,
      fileCount: rootNames.length,
      precisionMode: "syntactic-fallback",
      coverage: "partial",
      reasons,
      deadline,
    };
  }

  try {
    const program = ts.createProgram({
      rootNames,
      options: compilerOptions,
      host,
    });
    if (Date.now() > deadline) {
      return {
        root,
        program: null,
        checker: null,
        fileCount: rootNames.length,
        precisionMode: "syntactic-fallback",
        coverage: "partial",
        reasons: ["TypeScript compiler pass exceeded its deadline during program creation"],
        deadline,
      };
    }
    return {
      root,
      program,
      checker: program.getTypeChecker(),
      fileCount: rootNames.length,
      precisionMode: "ts-semantic",
      coverage: "complete",
      reasons,
      deadline,
    };
  } catch (error) {
    return {
      root,
      program: null,
      checker: null,
      fileCount: rootNames.length,
      precisionMode: "syntactic-fallback",
      coverage: "partial",
      reasons: [
        "TypeScript compiler pass failed: " + (error instanceof Error ? error.message : String(error)),
      ],
      deadline,
    };
  }
}

function canonicalSymbol(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
  let current = symbol;
  for (let depth = 0; depth < 8; depth += 1) {
    if ((current.flags & ts.SymbolFlags.Alias) === 0) break;
    try {
      const next = checker.getAliasedSymbol(current);
      if (next === current) break;
      current = next;
    } catch {
      break;
    }
  }
  return current;
}

function sameRelativePath(left: string, right: string): boolean {
  return CASE_INSENSITIVE_PATHS ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function relativeInRoot(root: string, fileName: string): string {
  return path.relative(root, path.resolve(fileName)).replace(/\\/g, "/");
}

function symbolKey(
  checker: ts.TypeChecker,
  symbol: ts.Symbol,
  fileKeyCache?: WeakMap<ts.SourceFile, string>
): string | null {
  if (
    (symbol.flags & ts.SymbolFlags.Alias) === 0 &&
    symbol.declarations?.[0]?.getSourceFile().isDeclarationFile === true
  ) {
    return null;
  }
  const canonical = canonicalSymbol(checker, symbol);
  const declaration = canonical.valueDeclaration ?? canonical.declarations?.[0];
  if (declaration === undefined) return null;
  const sourceFile = declaration.getSourceFile();
  if (sourceFile.isDeclarationFile) return null;
  let fileKey = fileKeyCache?.get(sourceFile);
  if (fileKey === undefined) {
    fileKey = foldPathKey(sourceFile.fileName);
    fileKeyCache?.set(sourceFile, fileKey);
  }
  return fileKey + ":" + declaration.pos;
}

function declarationNameNodes(statement: ts.Statement): ts.Node[] {
  if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) ||
      ts.isEnumDeclaration(statement)) {
    return statement.name === undefined ? [] : [statement.name];
  }
  if (ts.isVariableStatement(statement)) {
    const nodes: ts.Node[] = [];
    for (const declaration of statement.declarationList.declarations) {
      const collect = (name: ts.BindingName): void => {
        if (ts.isIdentifier(name)) nodes.push(name);
        else for (const element of name.elements) {
          if (!ts.isOmittedExpression(element)) collect(element.name);
        }
      };
      collect(declaration.name);
    }
    return nodes;
  }
  if (ts.isExportAssignment(statement)) {
    return ts.isIdentifier(statement.expression) ? [statement.expression] : [statement];
  }
  return [];
}

function hasSymbolName(node: ts.Node, name: string): boolean {
  if (ts.isIdentifier(node)) return node.text === name;
  return false;
}

function resolveTargetSymbolKey(
  checker: ts.TypeChecker,
  program: ts.Program,
  root: string,
  target: SymbolQueryTarget
): string | null {
  const normalizedTarget = target.targetPath?.replace(/\\/g, "/").replace(/^\.\/+/, "");
  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile) continue;
    const relative = relativeInRoot(root, sourceFile.fileName);
    if (normalizedTarget !== undefined && !sameRelativePath(relative, normalizedTarget)) continue;
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
    if (moduleSymbol !== undefined) {
      for (const exported of checker.getExportsOfModule(moduleSymbol)) {
        if (
          exported.name === target.symbolName ||
          (target.symbolName === "default" && exported.escapedName === "export=")
        ) {
          const key = symbolKey(checker, exported);
          if (key !== null) return key;
        }
      }
    }
    for (const statement of sourceFile.statements) {
      for (const node of declarationNameNodes(statement)) {
        if (!hasSymbolName(node, target.symbolName)) continue;
        const symbol = checker.getSymbolAtLocation(node);
        if (symbol === undefined) continue;
        const key = symbolKey(checker, symbol);
        if (key !== null) return key;
      }
    }
  }
  return null;
}

function sortReferences(refs: SymbolReference[]): SymbolReference[] {
  return refs.sort((left, right) =>
    left.path === right.path
      ? left.line === right.line
        ? left.column - right.column
        : left.line - right.line
      : left.path.localeCompare(right.path)
  );
}

export function findMultipleSymbolReferences(
  options: MultiSymbolReferencesOptions
): MultiSymbolReferencesResult {
  const targets = options.targets;
  const emptyResults = targets.map((target) => ({
    symbol: target.symbolName,
    ...(target.targetPath === undefined ? {} : { targetPath: target.targetPath }),
    references: [] as SymbolReference[],
  }));
  if (targets.length === 0) {
    return {
      precisionMode: "ts-semantic",
      coverage: "complete",
      truncated: false,
      reasons: [],
      results: emptyResults,
    };
  }
  const roots = createScopedProgram(options);
  const maxResults = Math.max(1, options.maxResults ?? MAX_REFERENCES);
  if (roots.program === null || roots.checker === null) {
    return {
      precisionMode: roots.precisionMode,
      coverage: roots.coverage,
      truncated: false,
      reasons: roots.reasons,
      results: emptyResults,
    };
  }
  const checker = roots.checker;
  const fileKeyCache = new WeakMap<ts.SourceFile, string>();
  const reasons = [...roots.reasons];
  const indicesByKey = new Map<string, number[]>();
  const refsByTarget: SymbolReference[][] = targets.map(() => []);
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];
    const key = resolveTargetSymbolKey(checker, roots.program, roots.root, target);
    if (key === null) {
      reasons.push("No declaration named " + target.symbolName + " was found in the scoped program");
      continue;
    }
    const existing = indicesByKey.get(key) ?? [];
    existing.push(index);
    indicesByKey.set(key, existing);
  }
  if (indicesByKey.size === 0) {
    return {
      precisionMode: roots.precisionMode,
      coverage: roots.coverage,
      truncated: false,
      reasons: [...new Set(reasons)],
      results: emptyResults,
    };
  }
  let truncated = false;
  let totalRefs = 0;
  for (const sourceFile of roots.program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile) continue;
    if (Date.now() > roots.deadline) {
      truncated = true;
      reasons.push("Symbol reference search exceeded its deadline; results are partial");
      break;
    }
    const relative = relativeInRoot(roots.root, sourceFile.fileName);
    // An explicit stack, for the same reason ts-parser.ts and skeleton.ts use one: a generated
    // file with thousands of chained binary expressions overflowed the call stack here even
    // though the parser itself handles them.
    const stack: ts.Node[] = [sourceFile];
    while (stack.length > 0) {
      const node = stack.pop() as ts.Node;
      if (totalRefs >= maxResults || Date.now() > roots.deadline) {
        truncated = true;
        break;
      }
      if (ts.isIdentifier(node)) {
        const symbol = checker.getSymbolAtLocation(node);
        if (symbol !== undefined) {
          const key = symbolKey(checker, symbol, fileKeyCache);
          const matchingTargets = key === null ? undefined : indicesByKey.get(key);
          if (matchingTargets !== undefined) {
            const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
            const parent = node.parent;
            const ref: SymbolReference = {
              path: relative,
              line: position.line + 1,
              column: position.character + 1,
              name: node.text,
              isDefinition: parent !== undefined && (ts.isFunctionDeclaration(parent) ||
                ts.isClassDeclaration(parent) || ts.isInterfaceDeclaration(parent) ||
                ts.isTypeAliasDeclaration(parent) || ts.isEnumDeclaration(parent) ||
                ts.isVariableDeclaration(parent)),
              confidence: "ts-semantic",
            };
            for (const targetIndex of matchingTargets) {
              refsByTarget[targetIndex].push(ref);
            }
            totalRefs += 1;
          }
        }
      }
      const children: ts.Node[] = [];
      ts.forEachChild(node, (child) => {
        children.push(child);
      });
      for (let index = children.length - 1; index >= 0; index -= 1) {
        stack.push(children[index] as ts.Node);
      }
    }
    if (truncated) break;
  }
  return {
    precisionMode: roots.precisionMode,
    coverage: truncated ? "partial" : roots.coverage,
    truncated,
    reasons: [...new Set(reasons)],
    results: targets.map((target, index) => ({
      symbol: target.symbolName,
      ...(target.targetPath === undefined ? {} : { targetPath: target.targetPath }),
      references: sortReferences(refsByTarget[index]),
    })),
  };
}

export function findSymbolReferences(options: SymbolReferencesOptions): SymbolReferencesResult {
  const batch = findMultipleSymbolReferences({
    ...options,
    targets: [
      {
        symbolName: options.symbolName,
        ...(options.targetPath === undefined ? {} : { targetPath: options.targetPath }),
      },
    ],
  });
  return {
    symbol: options.symbolName,
    ...(options.targetPath === undefined ? {} : { targetPath: options.targetPath }),
    precisionMode: batch.precisionMode,
    coverage: batch.coverage,
    truncated: batch.truncated,
    reasons: batch.reasons,
    references: batch.results[0]?.references ?? [],
  };
}

export function resolvePreciseChangedCallers(options: PreciseCallersOptions): PreciseCallersResult {
  const changedFiles = new Set(options.changedFiles.map((file) => file.replace(/\\/g, "/")));
  const targets: SymbolQueryTarget[] = [];
  for (const [file, symbols] of Object.entries(options.changedSymbols)) {
    for (const symbol of symbols) {
      if (symbol === "*") continue;
      targets.push({ symbolName: symbol, targetPath: file });
    }
  }
  const found = findMultipleSymbolReferences({ ...options, targets });
  const callers: Array<{ path: string; symbol: string; references: SymbolReference[] }> = [];
  for (const entry of found.results) {
    for (const reference of entry.references) {
      if (changedFiles.has(reference.path)) continue;
      callers.push({ path: reference.path, symbol: entry.symbol, references: [reference] });
    }
  }
  return {
    precisionMode: found.precisionMode,
    coverage: found.coverage,
    reasons: found.reasons,
    callers,
  };
}
