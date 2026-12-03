import * as fs from "node:fs";
import * as path from "node:path";
import type { FileEntry, Manifest, SourceSummary } from "./types.js";

/** One changed public surface that no documentation file mentions. */
export interface DocumentationGap {
  path: string;
  symbols: string[];
}

const DOC_PATH = /\.(?:md|mdx|rst|adoc)$/i;
const MAX_DOC_BYTES = 512 * 1024;
const MAX_DOC_FILES = 200;
const MAX_SYMBOLS = 5;

function publicSymbols(entry: FileEntry): string[] {
  const summary = entry.summary;
  if (summary === null || typeof summary !== "object") return [];
  const record = summary as unknown as SourceSummary;
  const values: unknown[] = [
    ...(Array.isArray(record.exports) ? record.exports : []),
    ...(Array.isArray(record.reactComponents) ? record.reactComponents : []),
    ...(Array.isArray(record.routeHandlers) ? record.routeHandlers : []),
  ];
  return [...new Set(values.filter((value): value is string => typeof value === "string" && value.length >= 3))];
}

function inside(root: string, relative: string): string | null {
  const absolute = path.resolve(root, relative);
  const rel = path.relative(root, absolute);
  if (rel === "" || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return null;
  return absolute;
}

/**
 * Finds changed public symbols that no documentation file mentions.
 *
 * This is deliberately conservative: only exported/component/route names of at least three
 * characters, only files with a real Markdown/reStructuredText/AsciiDoc surface, and only when the
 * docs were not themselves part of the change. A false positive here is a noisy PR comment; a
 * false negative is the documentation drift the guard is meant to catch.
 */
export function findDocumentationGaps(
  manifest: Manifest,
  cwd: string,
  changedPaths: ReadonlySet<string>
): DocumentationGap[] {
  const docs = manifest.files
    .filter((entry) => DOC_PATH.test(entry.relativePath) && !changedPaths.has(entry.relativePath))
    .slice(0, MAX_DOC_FILES);
  if (docs.length === 0) return [];

  const texts: string[] = [];
  for (const doc of docs) {
    const absolute = inside(cwd, doc.relativePath);
    if (absolute === null) continue;
    try {
      const stat = fs.statSync(absolute);
      if (!stat.isFile() || stat.size > MAX_DOC_BYTES) continue;
      texts.push(fs.readFileSync(absolute, "utf8").toLowerCase());
    } catch {
      // An unreadable doc cannot prove the symbol is documented; it also cannot prove it is not.
      // Skip it rather than turning a permission error into a documentation accusation.
    }
  }
  if (texts.length === 0) return [];

  const gaps: DocumentationGap[] = [];
  for (const entry of manifest.files) {
    if (!changedPaths.has(entry.relativePath)) continue;
    if (DOC_PATH.test(entry.relativePath)) continue;
    const symbols = publicSymbols(entry);
    if (symbols.length === 0) continue;
    const mentioned = texts.some((text) =>
      symbols.some((symbol) => text.includes(symbol.toLowerCase()))
    );
    if (!mentioned) gaps.push({ path: entry.relativePath, symbols: symbols.slice(0, MAX_SYMBOLS) });
    if (gaps.length >= 5) break;
  }
  return gaps;
}
