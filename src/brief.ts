import { computeImpact, renderImpactText, resolveImpactChanges } from "./impact.js";
import type { ImpactChanges, ImpactReport } from "./impact.js";
import { planForQuestion } from "./mcp/retrieval.js";
import { scanAndRedactSecrets } from "./security/redact.js";
import { windowText } from "./mcp/part.js";
import { escapeControls, inlineCode } from "./terminal.js";
import { findSecretInPath } from "./scanner/files.js";
import { estimateTokens } from "./tokenize.js";
import type { Manifest, SecretRule, TrustEnvelope } from "./types.js";

const TICK = String.fromCharCode(96);

export interface BriefInput {
  cwd: string;
  manifest: Manifest;
  question?: string;
  changes?: ImpactChanges;
  diff?: string;
  /** True when the caller already redacted the diff with its source file types. */
  diffIsRedacted?: boolean;
  diffNotes?: string[];
  readBody: (relativePath: string) => string | null;
  secretRules: readonly SecretRule[];
  maxTokens?: number;
  linesPerFile?: number;
  includeTests?: boolean;
  prComment?: boolean;
  trust?: TrustEnvelope;
  depth?: number;
  maxResults?: number;
}

export interface BriefFile {
  path: string;
  reason: string;
  tokens: number;
}

export interface BriefResult {
  markdown: string;
  usedTokens: number;
  /** True when the whole document exceeds maxTokens; see the budget note. */
  overBudget: boolean;
  files: BriefFile[];
  omitted: string[];
  impact: ImpactReport | null;
}

function display(value: string): string {
  return inlineCode(findSecretInPath(value)?.masked ?? value);
}

/** Masks every known repository path that appears inside a reason string. */
function maskReasonPaths(value: string, files: readonly string[]): string {
  let text = value;
  for (const file of [...files].sort((left, right) => right.length - left.length)) {
    if (!text.includes(file)) continue;
    text = text.split(file).join(findSecretInPath(file)?.masked ?? file);
  }
  return text;
}

/** A reason is prose in a Markdown heading; dangerous markup becomes an inline-code span. */
function renderReason(value: string): string {
  return /[<>`\[\]]/.test(value) ? inlineCode(value) : escapeControls(value);
}

function safeFence(text: string): string {
  let fence = TICK.repeat(3);
  while (text.includes(fence)) fence += TICK;
  return fence;
}

function codeBlock(text: string, language = ""): string {
  const fence = safeFence(text);
  return fence + language + "\n" + text + "\n" + fence;
}

function trustLine(trust: TrustEnvelope | undefined): string {
  if (trust === undefined) return "Trust: synthetic snapshot (no live index envelope).";
  return (
    "Trust: source=" +
    trust.indexSource +
    " · freshness=" +
    trust.freshness +
    " · coverage=" +
    trust.coverage +
    " · redacted=" +
    trust.redactedLines +
    " · omitted=" +
    trust.omittedCount +
    (trust.reasons.length === 0
      ? ""
      : " · " + trust.reasons.map((reason) => escapeControls(reason)).join("; "))
  );
}

export function buildBrief(input: BriefInput): BriefResult {
  const maxTokens = Math.max(500, input.maxTokens ?? 12000);
  const linesPerFile = Math.max(10, input.linesPerFile ?? 80);
  const files: BriefFile[] = [];
  const omitted: string[] = [];
  const blocks: string[] = [];
  let used = 0;
  const manifestPaths = input.manifest.files.map((file) => file.relativePath);

  let impact: ImpactReport | null = null;
  let targets: Array<{ path: string; why: string }> = [];
  if (input.question !== undefined && input.question.trim().length > 0) {
    const plan = planForQuestion(input.manifest, input.question.trim(), {
      maxTokens,
      includeTests: input.includeTests === true,
      cwd: input.cwd,
    });
    targets = plan.files.map((file) => ({ path: file.path, why: maskReasonPaths(file.why, manifestPaths) }));
    omitted.push(...plan.skipped.map((file) => file.path));
  } else if (input.changes !== undefined) {
    impact = computeImpact({
      manifest: input.manifest,
      cwd: input.cwd,
      changes: input.changes,
      ...(input.depth === undefined ? {} : { depth: input.depth }),
      ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
      includeImports: true,
      includeCycles: true,
      ...(input.trust === undefined ? {} : { trust: input.trust }),
    });
    targets = [
      ...impact.changed.map((entry) => ({ path: entry.path, why: "changed" })),
      ...impact.affected.map((entry) => ({
        path: entry.path,
        why: entry.distance + " hop via " + maskReasonPaths(entry.via, manifestPaths),
      })),
    ];
    if (input.includeTests === true) {
      targets.push(...impact.tests.map((entry) => ({ path: entry.path, why: "candidate test" })));
    }
    omitted.push(...impact.changed.filter((entry) => !entry.inSnapshot).map((entry) => entry.path));
  } else {
    throw new Error("brief needs a question, --diff or --paths.");
  }

  const seen = new Set<string>();
  const header: string[] = [];
  header.push(input.question === undefined ? "# Change brief" : "# Question brief");
  header.push("");
  header.push(trustLine(input.trust));
  header.push("");
  if (input.question !== undefined) {
    header.push("**Question:** " + escapeControls(input.question.trim()));
    header.push("");
  }
  if (impact !== null) {
    header.push("**Changed:** " + impact.changed.length + " · **Affected:** " + impact.affected.length + " · **Tests:** " + impact.tests.length);
    if (impact.routesAffected !== undefined && impact.routesAffected.length > 0) {
      header.push("**Routes affected:** " + impact.routesAffected.map((route) => display(route.path)).join(", "));
    }
    header.push("");
    if (input.prComment === true) {
      header.push("<details><summary>Affected files</summary>", "");
      header.push(
        impact.affected.length === 0
          ? "(none)"
          : impact.affected.map((entry) => "- " + display(entry.path) + " — " + entry.distance + " hop via " + display(entry.via)).join("\n")
      );
      header.push("", "</details>", "");
    } else {
      header.push("## Impact");
      header.push(renderImpactText(impact));
      header.push("");
    }
    if (input.includeTests === true && impact.tests.length > 0) {
      header.push("## Candidate tests");
      header.push(...impact.tests.map((test) => "- " + display(test.path) + " — covers " + test.covers.map((cover) => display(cover)).join(", ")));
      header.push("");
    }
    if (impact.warnings.length > 0) {
      header.push("## Warnings");
      header.push(...impact.warnings.map((warning) => "- " + escapeControls(warning)));
      header.push("");
    }
  }

  let preambleTokens = estimateTokens(header.join("\n"));
  if (input.diff !== undefined && input.diff.trim().length > 0) {
    const redacted =
      input.diffIsRedacted === true
        ? input.diff
        : scanAndRedactSecrets(input.diff, input.secretRules, "diff").redacted;
    const diffBudget = Math.max(120, Math.floor((maxTokens - preambleTokens) * (targets.length > 0 ? 0.5 : 0.9)));
    let diffBody = redacted;
    if (estimateTokens(diffBody) > diffBudget) {
      const diffLines = redacted.split("\n");
      const keptLines: string[] = [];
      let runningTokens = 0;
      for (const line of diffLines) {
        const lineTokens = Math.max(1, estimateTokens(line));
        if (runningTokens + lineTokens > diffBudget && keptLines.length > 0) break;
        keptLines.push(line);
        runningTokens += lineTokens;
      }
      const omittedLines = diffLines.length - keptLines.length;
      if (omittedLines > 0) {
        keptLines.push("... (diff truncated: " + omittedLines + " more line(s) omitted to stay within brief budget)");
      }
      diffBody = keptLines.join("\n");
    }
    header.push("## Diff (redacted)");
    for (const note of input.diffNotes ?? []) header.push("> " + escapeControls(note));
    header.push(codeBlock(diffBody, "diff"));
    header.push("");
    preambleTokens = estimateTokens(header.join("\n"));
  }

  used = preambleTokens;
  for (const target of targets) {
    if (seen.has(target.path)) continue;
    seen.add(target.path);
    const body = input.readBody(target.path);
    if (body === null) {
      omitted.push(target.path);
      continue;
    }
    const window = windowText(body, 1, linesPerFile);
    const text = window.text;
    const shownLines = text.length === 0 ? 0 : text.split("\n").length;
    const heading =
      "### " +
      display(target.path) +
      " — " +
      renderReason(target.why) +
      (window.truncated ? " [Lines 1-" + shownLines + " of " + window.totalLines + "]" : "");
    const sectionLines = [heading, "", codeBlock(text), ""];
    const tokens = Math.max(1, estimateTokens(sectionLines.join("\n")));
    if (used + tokens > maxTokens) {
      omitted.push(target.path);
      continue;
    }
    used += tokens;
    files.push({ path: target.path, reason: target.why, tokens });
    blocks.push(...sectionLines);
  }
  if (files.length > 0) {
    header.push("## Files to read");
    header.push("");
    header.push(...blocks);
  }
  if (omitted.length > 0) {
    header.push("## Not included");
    header.push(...[...new Set(omitted)].map((file) => "- " + display(file) + " — did not fit the brief budget or is unavailable"));
    header.push("");
  }
  let markdown = collapseBlankLines(header.join("\n")) + "\n";
  let usedTokens = estimateTokens(markdown);
  const overBudget = usedTokens > maxTokens;
  if (overBudget) {
    // --max-tokens bounds the source-window selection, not the trust/impact/diff
    // preamble or the omission list. Say so in the document rather than letting
    // a caller assume the whole brief fits a window it does not.
    header.push(
      "> Budget note: the selected source windows fit the --max-tokens budget, but this whole",
      "> brief (" + usedTokens + " estimated tokens) exceeds it because the trust/impact/diff",
      "> preamble and omission list are not counted against that budget.",
      ""
    );
    markdown = collapseBlankLines(header.join("\n")) + "\n";
    usedTokens = estimateTokens(markdown);
  }
  return { markdown, usedTokens, overBudget, files, omitted: [...new Set(omitted)], impact };
}

/**
 * Collapse blank-line runs to one and drop trailing blank lines.
 *
 * This is the loop form of replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "").
 * CodeQL flags the regex as polynomial on adversarial newline runs; the loop is
 * linear and produces the same Markdown.
 */
function collapseBlankLines(value: string): string {
  const lines = value.split("\n");
  const out: string[] = [];
  let blanks = 0;
  for (const line of lines) {
    if (line === "") {
      blanks += 1;
      if (blanks > 1) continue;
    } else {
      blanks = 0;
    }
    out.push(line);
  }
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

export function briefFromPaths(
  cwd: string,
  request: { diff?: string; paths?: readonly string[] }
): ImpactChanges {
  return resolveImpactChanges(cwd, {
    ...(request.diff === undefined ? {} : { diff: request.diff }),
    ...(request.paths === undefined ? {} : { paths: request.paths }),
  });
}
