import * as crypto from "node:crypto";
import { countBodyLines, countLines, truncateToBytes } from "./preview.js";
import { escapeControls, UNTRUSTED_CONTENT_NOTICE } from "../terminal.js";
import { estimateTokens, formatTokens } from "../tokenize.js";
import type { FileEntry, PartFileEntry, PartMetadata, TruncationReason } from "../types.js";

export interface PartitionedPart {
  filename: string;
  markdown: string;
  metadata: PartMetadata;
}

/**
 * Worst-case header overhead for a chunk: title, prev/next, counts, fingerprint,
 * the capped layer/kind summary lines and the untrusted-content notice.
 * Reserving it up front guarantees that a chunk holding a single pre-truncated
 * file always fits.
 */
const HEADER_RESERVE_BYTES = 2048 + Buffer.byteLength(UNTRUSTED_CONTENT_NOTICE, "utf8") + 8;
const MIN_SECTION_BUDGET_BYTES = 512;

/**
 * The smallest budget this module can honour.
 *
 * A part always carries its header — path, layer, kind, language, size, the untrusted-content
 * notice and a code fence — plus at least one line of content. Below this the header alone is
 * larger than the budget, so the partitioner used to clamp the value up: budgets of 20, 46, 100,
 * 1 000 and 2 600 B all produced parts around 2.6 kB, up to 130× what the caller asked for, with
 * no error. Every configuration surface already rejects a budget under 4096; this is the same
 * rule for the public `partitionFiles`.
 */
export const MIN_PART_BUDGET_BYTES = MIN_SECTION_BUDGET_BYTES + HEADER_RESERVE_BYTES;
const MAX_SPLIT_PASSES = 64;

/** Bytes reserved for the `[N lines omitted]` notice a budget-cut body must carry. */
const BUDGET_MARKER_RESERVE = 96;

/**
 * Inserts the token line under the file count.
 *
 * The estimate is taken on the part *without* this line and then states itself, so the
 * header and the manifest always carry the same number. Folding the line into its own
 * estimate made them disagree by one, because writing the digits changes the count that is
 * being written — a ~10-token difference either way, in a number that is labelled an
 * estimate, and an exact match between two places that claim the same thing is worth more
 * than the last digit.
 */
function insertTokenLine(markdown: string, tokens: number): string {
  return markdown.replace(
    /^(- Files: .*)$/m,
    `$1\n- Estimated Tokens: ~${formatTokens(tokens)}`
  );
}

/**
 * Rewrites the headline token estimate in place, or inserts it when the header has none.
 *
 * `insertTokenLine` only ever inserts, so calling it on a part that already carries the line
 * would emit two of them.
 */
function replaceTokenLine(markdown: string, tokens: number): string {
  const line = `- Estimated Tokens: ~${formatTokens(tokens)}`;
  if (/^- Estimated Tokens: .*$/m.test(markdown)) {
    return markdown.replace(/^- Estimated Tokens: .*$/m, line);
  }
  return insertTokenLine(markdown, tokens);
}

/** Recognises a marker already appended, so a second shrink does not cut it in half. */
const BUDGET_MARKER_SUFFIX = /\n\.\.\. \[\d+ lines omitted: part budget \d+ B\] \.\.\.$/;

/** The headline token estimate, rewritten in place after a part is clipped. */
const TOKEN_LINE = /^- Estimated Tokens: .*$/m;

/**
 * Room reserved for rewriting {@link TOKEN_LINE} after a part has been clipped to its budget.
 *
 * Clipping happens at `budget - marker`, and fixing the token count afterwards changes the
 * header: the new number is not always as wide as the old one (`~99` grows to `~100`), and when
 * the clip cut the header itself away, `replaceTokenLine` falls back to *inserting* the line —
 * about 28 bytes that were not in the clipped text. Reserving the room is what keeps the byte
 * bound a guarantee instead of an aspiration; both clip sites subtract it.
 */
const TOKEN_LINE_SLACK = 32;

interface PreparedSection {
  file: FileEntry;
  text: string;
  byteSize: number;
}

/**
 * Truncates to `maxBytes` and appends the omission notice the preview route has always carried.
 *
 * The marker is mandatory (item 8): a body cut by the part budget with no marker reads like a
 * complete file, and an agent counting lines has no way to see the cut. `budget` is the part
 * budget the reader was promised — `maxPartBytes` or a per-layer override — never the smaller
 * allowance left for a body after the fixed header metadata is reserved. Those two numbers used
 * to be the same parameter, so the marker named an internal allowance (1887 B for a 4096 B part)
 * the CLI and manifest never print; a reader could not reconcile it with either.
 *
 * `originalLines` is the file's real line count, not the count of what is being cut down
 * here. A large file arrives already reduced to a head/tail preview, and measuring the
 * omission against *that* string counted only the second cut — a 5,000-line file reduced
 * to 120 preview lines and then to 40 told the reader "80 lines omitted" when 4,960 were
 * missing. The number has to describe the file, because that is the question a reader
 * asks of it.
 */
function truncateWithBudgetMarker(
  content: string,
  maxBytes: number,
  budget: number,
  originalLines: number
): { content: string; isTruncated: boolean; cutMidLine: boolean } {
  const base = content.replace(BUDGET_MARKER_SUFFIX, "");
  const truncated = truncateToBytes(base, Math.max(0, maxBytes));
  if (!truncated.isTruncated) return { content: base, isTruncated: false, cutMidLine: false };
  const keptLines = countLines(truncated.content);
  const omitted = Math.max(1, Math.max(countLines(base), originalLines) - keptLines);
  // A cut that lands exactly on a line terminator kept that line whole. Any other byte offset
  // stopped inside a line, and that line belongs in `omittedRanges` even though its prefix is
  // visible: the range describes lines not present **in full**.
  const next = base[truncated.content.length];
  const cutMidLine = next !== undefined && next !== "\n" && next !== "\r";
  // Do not open an empty line before the notice when the cut already ended on a terminator.
  // Counting that blank line as an emitted line made `includedLines` exceed `lines` by two,
  // and the validator rejected the manifest the generator had just written.
  const separator =
    truncated.content.endsWith("\n") || truncated.content.endsWith("\r") ? "" : "\n";
  return {
    content: `${truncated.content}${separator}... [${omitted} lines omitted: part budget ${budget} B] ...`,
    isTruncated: true,
    cutMidLine,
  };
}

/** One set of files to pack, with the byte budget that applies to it. */
export interface PartitionBucket {
  files: FileEntry[];
  budgetBytes: number;
}

/** A run of sections that will be rendered as one part, and the budget it must fit. */
interface RenderGroup {
  sections: PreparedSection[];
  budget: number;
}

/**
 * Partitions rendered file sections into byte-bounded parts.
 *
 * The budget is a hard bound: a section that cannot fit into a part on its own
 * is byte-truncated (and marked `isPreviewTruncated`) rather than emitted whole.
 * The previous implementation skipped the flush check for an empty chunk, so one
 * large file produced a part 13.5x over the configured budget.
 */
export function partitionFiles(
  files: FileEntry[],
  maxPartBytes: number,
  contentFingerprint?: string
): PartitionedPart[] {
  return partitionFilesForBuckets([{ files, budgetBytes: maxPartBytes }], contentFingerprint);
}

/**
 * Partitions several file sets, each under its own budget, as **one** sequence of parts.
 *
 * This exists so per-layer budgets can be honoured without re-numbering afterwards. The previous
 * arrangement ran `partitionFiles` once per budget and then rewrote every part's header to fit the
 * merged numbering — which meant a part that had already been fitted to its budget grew by up to
 * fourteen bytes (`- Previous: none` becomes `- Previous: part-001.md`, `- Next: none` becomes
 * `- Next: part-042.md`), and `renumberParts` re-applied the byte bound to the *rewritten* part.
 * Whatever that clamp did to a part, it did after the fact: the part's recorded bytes, its file
 * list and its closing fence had already been decided.
 *
 * Numbers and links are only knowable once the whole set is known, so they are decided once, here,
 * and each part is rendered with what it will actually say. The byte bound then holds because of
 * how a part is built rather than because something checked it afterwards.
 */
export function partitionFilesForBuckets(
  buckets: readonly PartitionBucket[],
  contentFingerprint?: string
): PartitionedPart[] {
  const groups: RenderGroup[] = [];
  for (const bucket of buckets) {
    if (bucket.files.length === 0) continue;
    // No silent clamp: a budget this function cannot honour is a usage error, the same way it is
    // at every configuration surface (4096 B). `Math.max` here turned 20 B into ~2.6 kB.
    if (!Number.isFinite(bucket.budgetBytes)) {
      throw new Error(
        `A part budget must be a finite number of bytes; received ${String(bucket.budgetBytes)}.`
      );
    }
    if (bucket.budgetBytes < MIN_PART_BUDGET_BYTES) {
      throw new Error(
        `A part budget of ${bucket.budgetBytes} B is below the ${MIN_PART_BUDGET_BYTES} B minimum: ` +
          "the header every part must carry is larger than that, so the budget could not be " +
          "honoured. Use a budget of at least 4096 B."
      );
    }
    const budget = bucket.budgetBytes;
    const sectionBudget = budget - HEADER_RESERVE_BYTES;
    const prepared = bucket.files.map((file) => prepareSection(file, sectionBudget, budget));
    for (const sections of greedyGroups(prepared, budget)) groups.push({ sections, budget });
  }
  if (groups.length === 0) return [];

  /**
   * Measured sizes, reused across split passes.
   *
   * A part's rendered size depends on its own sections, its index and the *width* of the numbering
   * — nothing else. The header writes `part-007 of 012`, and while the digits change with the
   * total, their width does not: every number is zero-padded to the same field, so a group that
   * was measured at total 40 has exactly the same byte size at total 41. That is what makes the
   * cache usable across a loop that adds one group per pass.
   *
   * Without it, every pass re-rendered, re-hashed and re-token-estimated *all* groups to find the
   * one that overflowed: fifty parts and a handful of splits re-hashed tens of megabytes for
   * numbers that had not changed.
   */
  type Assembly = ReturnType<typeof assembleGroup>;
  const assemblies = new Map<RenderGroup, { index: number; width: number; value: Assembly }>();
  const widthOf = (total: number): number => Math.max(3, String(total).length);

  /**
   * The part exactly as it will be written, assembled once.
   *
   * Measuring used to assemble the whole markdown and the final render then assembled every group
   * again from the same sections — roughly double the string building and token estimation on the
   * largest data this tool handles. The cache key is (group, index, numbering width): those are
   * the only inputs beyond the sections, and a split invalidates the group it changed.
   */
  const assemble = (group: RenderGroup, index: number, total: number): Assembly => {
    const width = widthOf(total);
    const cached = assemblies.get(group);
    if (cached !== undefined && cached.index === index && cached.width === width) {
      return cached.value;
    }
    const value = assembleGroup(group, index, total, contentFingerprint);
    assemblies.set(group, { index, width, value });
    return value;
  };

  const measure = (group: RenderGroup, index: number, total: number): number =>
    Buffer.byteLength(assemble(group, index, total).content, "utf8");

  for (let pass = 0; pass < MAX_SPLIT_PASSES; pass++) {
    const total = groups.length;
    let oversized = -1;
    for (let index = 0; index < total; index += 1) {
      const group = groups[index] as RenderGroup;
      if (measure(group, index, total) > group.budget) {
        oversized = index;
        break;
      }
    }
    if (oversized === -1) return renderGroups(groups, contentFingerprint, assemble);

    const group = groups[oversized] as RenderGroup;
    if (group.sections.length > 1) {
      const moved = group.sections.pop() as PreparedSection;
      groups.splice(oversized + 1, 0, { sections: [moved], budget: group.budget });
      assemblies.delete(group);
      continue;
    }

    // A single section still exceeds the budget (its metadata alone is huge):
    // shrink the body until it fits.
    const [section] = group.sections;
    if (section === undefined) return renderGroups(groups, contentFingerprint, assemble);
    const overflow = measure(group, oversized, total) - group.budget;
    const currentContent = section.file.content ?? "";
    const shrinkTo = Math.max(
      0,
      Buffer.byteLength(currentContent, "utf8") - overflow - BUDGET_MARKER_RESERVE
    );
    const shrunk = truncateWithBudgetMarker(
      currentContent,
      shrinkTo,
      group.budget,
      section.file.originalLines
    );
    if (shrunk.isTruncated) {
      applyTruncatedContent(section.file, shrunk.content, "part-budget", shrunk.cutMidLine);
      section.text = renderFileSection(section.file);
      section.byteSize = Buffer.byteLength(section.text, "utf8");
      assemblies.delete(group);
      continue;
    }

    // Last resort: the single section still does not fit, so hard-truncate the
    // rendered part. The byte bound is a guarantee, not an aspiration — which includes the
    // token line {@link rehashPart} rewrites below, so the same room is held back here as in
    // `enforceBudget`. Without it a part clipped exactly to budget came out over it whenever the
    // rewoven estimate was a digit wider.
    const rendered = renderGroups(groups, contentFingerprint, assemble);
    const marker = TRUNCATION_MARKER;
    assertBudgetHoldsMarker(group.budget);
    const target = Math.max(
      0,
      group.budget - Buffer.byteLength(marker, "utf8") - TOKEN_LINE_SLACK
    );
    const clipped = truncateToBytes((rendered[oversized] as PartitionedPart).markdown, target);
    rendered[oversized] = rehashPart(
      rendered[oversized] as PartitionedPart,
      clipped.content + marker
    );
    return rendered;
  }

  // The split-pass budget is exhausted (or every remaining group is a single
  // section). Clip anything still over budget so the byte bound is a guarantee
  // rather than a best effort — against the budget each part was built for, which
  // with per-layer budgets is not the same for every part.
  return renderGroups(groups, contentFingerprint, assemble).flatMap((part) =>
    enforceBudget([part], part.metadata.budgetBytes)
  );
}

/** Appended to a part that had to be cut because it could not fit its budget. */
const TRUNCATION_MARKER = "\n... [part truncated: cannot fit budget] ...\n";

/**
 * Refuses a budget that cannot hold the notice a truncated part is required to carry.
 *
 * Below this ceiling the two obligations are contradictory: the part must fit, and a part that was
 * cut must say so. Keeping its own marker after the cut means the smallest honest part is the
 * marker itself, so a budget under its length cannot be honoured — and returning a part that is
 * bigger than the budget it was clipped to is the one thing a byte bound may not do. A configured
 * budget cannot request this (`--max-part-bytes` has a floor of 4096), so this is a guard for
 * direct callers of `partitionFiles` and `enforceBudget`.
 */
function assertBudgetHoldsMarker(budget: number): void {
  const minimum = Buffer.byteLength(TRUNCATION_MARKER, "utf8");
  if (budget < minimum) {
    throw new Error(
      `A part budget of ${budget} B cannot hold the truncation notice (${minimum} B), so a ` +
        "clipped part could not fit and still say it was clipped. Use a budget of at least " +
        `${minimum} B.`
    );
  }
}

/**
 * Hard-clips any part that is still above `budget`, re-hashing what it wrote.
 *
 * Exported so the clip path can be tested at all: the partitioner splits oversized sections
 * rather than clipping them, so no ordinary fixture reaches this branch, and the stale token
 * count it used to leave behind was therefore invisible to every end-to-end test.
 */
export function enforceBudget(parts: PartitionedPart[], budget: number): PartitionedPart[] {
  const target = Math.max(
    0,
    budget - Buffer.byteLength(TRUNCATION_MARKER, "utf8") - TOKEN_LINE_SLACK
  );

  return parts.map((part) => {
    if (part.metadata.byteSize <= budget) return part;
    assertBudgetHoldsMarker(budget);
    const clipped = truncateToBytes(part.markdown, target);
    return rehashPart(part, clipped.content + TRUNCATION_MARKER);
  });
}

/**
 * Re-numbers a set of parts as one sequence and rewrites their headers.
 *
 * Needed when parts are produced by more than one partition pass (per-layer
 * budgets): each pass numbers from `part-001`, so the merged set would otherwise
 * contain duplicate filenames and every `Previous:`/`Next:` link would lie.
 */
export function renumberParts(
  parts: PartitionedPart[],
  contentFingerprint?: string
): PartitionedPart[] {
  const total = parts.length;
  if (total === 0) return [];

  const zeroPad = (index: number): string =>
    String(index).padStart(Math.max(3, String(total).length), "0");
  const nameFor = (position: number): string => `part-${zeroPad(position)}.md`;
  const marker = "## Contents\n";

  const renumbered = parts.map((part, index) => {
    const markerIndex = part.markdown.indexOf(marker);
    const body = markerIndex === -1 ? "" : part.markdown.slice(markerIndex + marker.length);    const included = part.metadata.includedFiles;
    if (markerIndex === -1) {
      throw new Error(`${part.filename} has no "## Contents" section to re-number.`);
    }

    // Null-prototype maps: a layer or kind name from the config may be `constructor` or
    // `__proto__`, which a plain object reads from its prototype instead of counting.
    const layerCounts: Record<string, number> = Object.create(null) as Record<string, number>;
    const kindCounts: Record<string, number> = Object.create(null) as Record<string, number>;
    for (const file of included) {
      layerCounts[file.layer] = (layerCounts[file.layer] || 0) + 1;
      kindCounts[file.kind] = (kindCounts[file.kind] || 0) + 1;
    }

    const pathLines = included.map((file) => displayPath(file.relativePath));
    const listFence = fenceForText(pathLines.join("\n"), 3);

    const header = [
      `# Codebase Snapshot Part ${zeroPad(index + 1)} of ${zeroPad(total)}`,
      "",
      `- Previous: ${index === 0 ? "none" : nameFor(index)}`,
      `- Next: ${index === total - 1 ? "none" : nameFor(index + 2)}`,
      `- Files: ${included.length}`,
      `- Content Fingerprint: ${contentFingerprint || "none"}`,
      `- Layers: ${topEntries(layerCounts, 6) || "none"}`,
      `- Kinds: ${topEntries(kindCounts, 8) || "none"}`,
      "",
      UNTRUSTED_CONTENT_NOTICE,
      "",
      "## Files",
      "",
      `${listFence}text`,
      ...pathLines,
      listFence,
      "",
      "## Contents",
      "",
    ].join("\n");

    const assembled = (header + body).replace(/\r\n/g, "\n");
    const estimatedTokens = estimateTokens(assembled);
    const markdown = insertTokenLine(assembled, estimatedTokens);
    const metadata: PartMetadata = {
      ...part.metadata,
      index: index + 1,
      filename: nameFor(index + 1),
      byteSize: Buffer.byteLength(markdown, "utf8"),
      estimatedTokens,
      sha256: crypto.createHash("sha256").update(markdown).digest("hex"),
      lines: countLines(markdown),
      fileCount: included.length,
      layersCovered: Object.keys(layerCounts).sort(),
    };

    return { filename: metadata.filename, markdown, metadata };
  });

  // Renumbering rewrites the header ("of 3" becomes "of 12") and re-renders the file list,
  // so a part that fitted its budget when it was partitioned can come out over it. The byte
  // bound is a guarantee, so it is re-applied here — against the budget each part was built
  // for, which with per-layer budgets is not the same for every part.
  return renumbered.map(
    (part) => enforceBudget([part], part.metadata.budgetBytes)[0] ?? part
  );
}

/** Line reserved for the notice a section cut by the part budget has to carry. */
const SECTION_TRUNCATION_NOTICE =
  "... [section truncated: the fixed metadata and a code fence did not fit the part budget] ...";
/** Cap on any single metadata value interpolated into a section or header. */
const METADATA_VALUE_MAX = 200;
/** Cap on a path shown in the `## Files` list and the `### FILE:` heading. */
const DISPLAY_PATH_MAX = 300;

/** Shortens a value from the middle so both ends stay recognisable. */
function capValue(value: string, max: number): string {
  if (value.length <= max) return value;
  const half = Math.floor((max - 1) / 2);
  return `${value.slice(0, half)}…${value.slice(value.length - half)}`;
}

const capMetadata = (value: string): string => capValue(escapeControls(value), METADATA_VALUE_MAX);

/**
 * The form of a path that is written into a part.
 *
 * Paths reach the `## Files` list, the `### FILE:` heading and the navigation
 * index, so a control character in a name is rendered as `\uXXXX` instead of
 * being emitted raw: a bidi override visually reorders the line, a C1 CSI drives
 * the terminal, and a newline would break the line-oriented layout. Escaping
 * also keeps the `## Files` fence safe (see {@link fenceForText}). Paths are
 * legal UTF-8, so this is reachable with an ordinary `git mv`.
 *
 * Exported because the reader has to compare against it: a section heading holds this
 * form, not the manifest's `relativePath`, and the two differ for any path with a
 * control character or one longer than {@link DISPLAY_PATH_MAX}.
 */
export const displayPath = (value: string): string =>
  capValue(escapeControls(value), DISPLAY_PATH_MAX);

/** Top-N `Layer (count)` / `Kind (count)` summary used in a part header. */
function topEntries(counts: Record<string, number>, limit: number): string {
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, limit)
    .map(([key, value]) => `${capMetadata(key)} (${value})`)
    .join(", ");
}

/**
 * Renders a section and guarantees it fits within `sectionBudget` bytes.
 *
 * Order matters: the body is truncated while keeping the summary, then the
 * summary is dropped if the section still does not fit, then the body is
 * truncated again with the reclaimed room, and only as a last resort is the
 * rendered section hard-truncated. Dropping the summary first and truncating
 * afterwards is what previously collapsed the body to zero bytes while most of
 * the budget was still free.
 *
 * `partBudget` is only what the omission marker prints — the budget the reader was promised.
 * `sectionBudget` is the internal allowance for this section after the header reservation, and
 * naming it in the marker made the part contradict the manifest and the CLI.
 */
function prepareSection(
  file: FileEntry,
  sectionBudget: number,
  partBudget: number
): PreparedSection {
  let text = renderFileSection(file);
  let byteSize = Buffer.byteLength(text, "utf8");
  if (byteSize <= sectionBudget) return { file, text, byteSize };

  const shrinkBody = (): void => {
    const content = file.content ?? "";
    const overhead = byteSize - Buffer.byteLength(content, "utf8");
    const allowed = sectionBudget - overhead - BUDGET_MARKER_RESERVE;
    if (allowed <= 0) return;
    const truncated = truncateWithBudgetMarker(
      content,
      allowed,
      partBudget,
      file.originalLines
    );
    if (!truncated.isTruncated) return;
    applyTruncatedContent(file, truncated.content, "part-budget", truncated.cutMidLine);
    text = renderFileSection(file);
    byteSize = Buffer.byteLength(text, "utf8");
  };

  shrinkBody();

  if (byteSize > sectionBudget && file.summary) {
    file.summary = undefined;
    file.summaryOmitted = true;
    file.summaryOmittedReason = "part-budget";
    text = renderFileSection(file);
    byteSize = Buffer.byteLength(text, "utf8");
    // Reclaim the room the summary was occupying.
    shrinkBody();
  }

  if (byteSize > sectionBudget) {
    // The fixed metadata and the fence the body forces do not fit together. The body goes, and
    // the notice takes its place inside the code block.
    //
    // The alternative — cutting the *rendered* text at a byte offset — is what left the fence
    // open: the cut lands in the body or in the opening fence, the closing fence it removed is
    // the one that ends the block, and every section after this one in the part is then rendered
    // inside this file's code block (`parsePartSections` merges the next file into this body).
    // Dropping the body instead keeps the section whole and readable, and marking the file first
    // is what makes the re-render honest: `- Meta:` says `preview`, the summary is dropped, and
    // the fence collapses to four backticks because there is no body left to outrun.
    applyTruncatedContent(file, SECTION_TRUNCATION_NOTICE, "section-metadata");
    file.summary = undefined;
    file.summaryOmitted = true;
    file.summaryOmittedReason = "part-budget";
    text = renderFileSection(file);
    byteSize = Buffer.byteLength(text, "utf8");
    if (byteSize > sectionBudget) {
      // Fixed metadata alone is over budget, which needs a path near its display cap *and* a
      // summary that was not dropped — kept as a guard rather than as an expected path. The byte
      // bound wins, and the cut still may not leave a fence open.
      text = truncateRenderedSection(text, sectionBudget, fenceForContent(file.content ?? ""));
      byteSize = Buffer.byteLength(text, "utf8");
    }
  }

  return { file, text, byteSize };
}

/**
 * Cuts a rendered section down to `sectionBudget` bytes without leaving a code fence open.
 *
 * The cut is rounded down to a whole line first: a partial run of backticks is still a fence to
 * Markdown, and it is not a line the reader will ever match. If an opening fence survives the
 * cut, the closing one is appended along with the notice; if it does not fit either, the block is
 * replaced by an empty one carrying the notice, because a section with no block at all is
 * invisible to `parsePartSections`.
 */
function truncateRenderedSection(text: string, sectionBudget: number, fence: string): string {
  const closing = `\n${SECTION_TRUNCATION_NOTICE}\n${fence}\n`;
  const bodyRoom = sectionBudget - Buffer.byteLength(closing, "utf8");
  if (bodyRoom > 0) {
    const cut = truncateToBytes(text, bodyRoom).content;
    const lastBreak = cut.lastIndexOf("\n");
    const kept = lastBreak >= 0 ? cut.slice(0, lastBreak + 1) : "";
    if (fenceIsOpen(kept, fence)) return `${kept}${closing}`;
  }

  // The fence is longer than the budget on its own. The replacement block measures its fence on
  // the complete metadata lines that precede the code block, never on the section as a whole —
  // inheriting the body's fence length is exactly what did not fit.
  const probe = text.slice(0, 512);
  const emptyFence = fenceForText(probe.slice(0, Math.max(0, probe.lastIndexOf("\n") + 1)), 4);
  const block = `\n${emptyFence}\n${SECTION_TRUNCATION_NOTICE}\n${emptyFence}\n`;
  const prefixRoom = sectionBudget - Buffer.byteLength(block, "utf8");
  const cut = prefixRoom > 0 ? truncateToBytes(text, prefixRoom).content : "";
  const lastBreak = cut.lastIndexOf("\n");
  const prefix = lastBreak >= 0 ? cut.slice(0, lastBreak + 1) : "";
  return `${dropTrailingOpenFence(prefix, fence)}${block}`;
}

/**
 * Removes a complete opening-fence line and everything after it.
 *
 * Only reachable defensively: the caller reaches this path when the fence did not fit in a
 * *larger* budget, so it cannot fit here either.
 */
function dropTrailingOpenFence(text: string, fence: string): string {
  if (!fenceIsOpen(text, fence)) return text;
  const lines = text.split("\n");
  const opening = lines.findIndex((line) => line.startsWith(fence));
  if (opening < 0) return text;
  return lines.slice(0, opening).join("\n") + (opening > 0 ? "\n" : "");
}

/**
 * True when `text` ends inside a fenced block opened by `fence`.
 *
 * A body cannot contain a run of backticks as long as its own fence — {@link fenceForText} picks
 * one character longer than the longest run in the content — so every line that starts with the
 * fence string is either the opening line (which carries the language) or the closing one.
 */
function fenceIsOpen(text: string, fence: string): boolean {
  let open = false;
  for (const line of text.split("\n")) {
    if (line.startsWith(fence)) open = !open;
  }
  return open;
}

/** Matches either omission notice, whichever route produced it. */
const OMISSION_NOTICE_LINE = /^\.\.\. \[\d+ lines omitted: [^\]]*\] \.\.\.$/;

/**
 * Records a body the partitioner had to shorten, together with what it left out.
 *
 * The cut removes bytes from the end of a body that was already a prefix of the file, so every
 * emitted line is a line of the source from the top: counting them gives the omitted range
 * directly. Notice lines are not source lines, and counting them used to make the range start
 * one line late. `reason` is recorded because `inclusionMode: preview` on its own cannot tell
 * "large file, previewed by policy" from "did not fit the part".
 */
function applyTruncatedContent(
  file: FileEntry,
  content: string,
  reason: TruncationReason,
  cutMidLine = false
): void {
  const keptLines = content
    .split("\n")
    .filter(
      (line) => !OMISSION_NOTICE_LINE.test(line) && line.trim() !== SECTION_TRUNCATION_NOTICE
    ).length;
  file.content = content;
  file.isPreviewTruncated = true;
  file.inclusionMode = "preview";
  file.truncationReason = reason;
  // Lines not present **in full**. A byte cut can stop inside a line, which leaves no whole
  // line missing while still losing part of the last one; naming that line is how a reader
  // learns the body is short without the manifest pretending a clean prefix was emitted.
  const priorGap = file.omittedRanges;
  const lines = content.split("\n");
  const noticeAt = lines.findIndex(
    (line) => OMISSION_NOTICE_LINE.test(line) || line.trim() === SECTION_TRUNCATION_NOTICE
  );
  if (
    noticeAt >= 0 &&
    priorGap !== undefined &&
    priorGap.length === 1 &&
    priorGap[0] !== undefined
  ) {
    const headKept = lines
      .slice(0, noticeAt)
      .filter((line) => !OMISSION_NOTICE_LINE.test(line) && line.trim() !== SECTION_TRUNCATION_NOTICE).length;
    const tailKept = lines
      .slice(noticeAt + 1)
      .filter((line) => !OMISSION_NOTICE_LINE.test(line) && line.trim() !== SECTION_TRUNCATION_NOTICE).length;
    const gapEnd = priorGap[0][1];
    // When the byte cut stopped inside a line, that line is not present in full and must be the
    // first line of the omitted range. The `+ 1` below is right only for a cut on a terminator.
    const headStart = Math.min(
      file.originalLines,
      cutMidLine ? Math.max(1, headKept) : headKept + 1
    );
    const ranges: Array<[number, number]> = [];
    if (tailKept === 0) {
      ranges.push([headStart, file.originalLines]);
    } else {
      if (headStart <= gapEnd) ranges.push([headStart, gapEnd]);
      const tailStart = cutMidLine ? gapEnd + tailKept : gapEnd + tailKept + 1;
      if (tailStart <= file.originalLines) ranges.push([tailStart, file.originalLines]);
    }
    file.omittedRanges = ranges.length === 0 ? [[file.originalLines, file.originalLines]] : ranges;
  } else {
    const firstOmitted = cutMidLine ? Math.max(1, keptLines) : keptLines + 1;
    file.omittedRanges =
      keptLines >= file.originalLines
        ? file.originalLines > 0
          ? [[file.originalLines, file.originalLines]]
          : []
        : [[Math.min(firstOmitted, file.originalLines), file.originalLines]];
  }
  file.includedBytes = Buffer.byteLength(content, "utf8");
  file.includedLines = countBodyLines(content);
}

/** Rebuilds a part's recorded digest/size after its markdown was altered. */
function rehashPart(part: PartitionedPart, markdown: string): PartitionedPart {
  // The estimate describes the text it sits above, and clipping changed that text. Leaving the
  // pre-clip number made a part's own header, its metadata and the report that sums metadata
  // all disagree with the bytes underneath — and `metadata.estimatedTokens` is the field every
  // reader trusts.
  //
  // Estimated over the markdown **without** its token line, which is how `renderGroups` and
  // `renumberParts` estimate theirs. Estimating the text that still carried the *old* number
  // counted the old digits as content, so the rewritten line and the recorded total disagreed
  // by the width of the number being replaced.
  const estimatedTokens = estimateTokens(markdown.replace(TOKEN_LINE, ""));
  const redistributed = replaceTokenLine(markdown, estimatedTokens);
  return {
    filename: part.filename,
    markdown: redistributed,
    metadata: {
      ...part.metadata,
      byteSize: Buffer.byteLength(redistributed, "utf8"),
      sha256: crypto.createHash("sha256").update(redistributed).digest("hex"),
      lines: countLines(redistributed),
      estimatedTokens,
      hardClipped: true,
    },
  };
}

function greedyGroups(sections: PreparedSection[], budget: number): PreparedSection[][] {
  const groups: PreparedSection[][] = [];
  let current: PreparedSection[] = [];
  let bodyBytes = 0;
  let pathBytes = 0;

  for (const section of sections) {
    const sectionPathBytes = Buffer.byteLength(
      `${displayPath(section.file.relativePath)}\n`,
      "utf8"
    );
    const projected =
      bodyBytes + section.byteSize + pathBytes + sectionPathBytes + HEADER_RESERVE_BYTES;

    if (current.length > 0 && projected > budget) {
      groups.push(current);
      current = [];
      bodyBytes = 0;
      pathBytes = 0;
    }

    current.push(section);
    bodyBytes += section.byteSize;
    pathBytes += sectionPathBytes;
  }

  if (current.length > 0) groups.push(current);
  return groups;
}

/**
 * The rendered text of one group at one position, without the hash.
 *
 * Rendering is split into assembling and hashing so the split loop can measure a group without
 * hashing it: the loop only needs the byte size to decide whether a group overflows, and it runs
 * that decision over every group on every pass. Hashing there was pure cost — the final
 * `renderGroups` hashes each part exactly once — and the measurement has to agree with the render
 * to the byte, which it does by construction because both go through this function.
 */
function assembleGroup(
  group: RenderGroup,
  index: number,
  total: number,
  contentFingerprint?: string
): { filename: string; content: string; estimatedTokens: number } {
  const width = Math.max(3, String(total).length);
  const zeroPad = (value: number): string => String(value).padStart(width, "0");
  const filename = `part-${zeroPad(index + 1)}.md`;
  const prev = index === 0 ? "none" : `part-${zeroPad(index)}.md`;
  const next = index === total - 1 ? "none" : `part-${zeroPad(index + 2)}.md`;

  for (const section of group.sections) {
    section.file.part = filename;
  }

  // Null-prototype maps: layer and kind names come from the config and may be `constructor`
  // or `__proto__`, which a plain object reads from its prototype instead of counting.
  const layerCounts: Record<string, number> = Object.create(null) as Record<string, number>;
  const kindCounts: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const section of group.sections) {
    layerCounts[section.file.layer] = (layerCounts[section.file.layer] || 0) + 1;
    kindCounts[section.file.kind] = (kindCounts[section.file.kind] || 0) + 1;
  }

  const pathLines = group.sections.map((s) => displayPath(s.file.relativePath));
  // A filename can itself contain a backtick run, so the listing fence is
  // chosen from the listing rather than hardcoded to three backticks.
  const listFence = fenceForText(pathLines.join("\n"), 3);

  const header = [
    `# Codebase Snapshot Part ${zeroPad(index + 1)} of ${zeroPad(total)}`,
    "",
    `- Previous: ${prev}`,
    `- Next: ${next}`,
    `- Files: ${group.sections.length}`,
    `- Content Fingerprint: ${contentFingerprint || "none"}`,
    `- Layers: ${topEntries(layerCounts, 6) || "none"}`,
    `- Kinds: ${topEntries(kindCounts, 8) || "none"}`,
    "",
    UNTRUSTED_CONTENT_NOTICE,
    "",
    "## Files",
    "",
    `${listFence}text`,
    ...pathLines,
    listFence,
    "",
    "## Contents",
    "",
  ].join("\n");

  const assembled = (header + group.sections.map((s) => s.text).join("")).replace(
    /\r\n|\r/g,
    "\n"
  );
  const estimatedTokens = estimateTokens(assembled);
  return { filename, content: insertTokenLine(assembled, estimatedTokens), estimatedTokens };
}

function renderGroups(
  groups: readonly RenderGroup[],
  contentFingerprint?: string,
  assemble: (group: RenderGroup, index: number, total: number) => ReturnType<typeof assembleGroup> =
    (group, index, total) => assembleGroup(group, index, total, contentFingerprint)
): PartitionedPart[] {
  const total = groups.length;
  return groups.map((group, index) => {
    const { filename, content, estimatedTokens } = assemble(group, index, total);
    const byteSize = Buffer.byteLength(content, "utf8");
    const sha256 = crypto.createHash("sha256").update(content).digest("hex");
    const layersCovered = Array.from(new Set(group.sections.map((s) => s.file.layer))).sort();

    const includedFiles: PartFileEntry[] = group.sections.map(({ file }) => ({
      relativePath: file.relativePath,
      sourceBytes: file.sizeBytes,
      includedBytes: file.includedBytes,
      lines: file.includedLines,
      layer: file.layer,
      kind: file.kind,
    }));

    const metadata: PartMetadata = {
      index: index + 1,
      filename,
      byteSize,
      estimatedTokens,
      budgetBytes: group.budget,
      sha256,
      lines: countLines(content),
      fileCount: group.sections.length,
      layersCovered,
      includedFiles,
    };

    return { filename, markdown: content, metadata };
  });
}

/**
 * The body exactly as it reaches the reader: CRLF normalised, closing newline dropped.
 *
 * The manifest's `includedBytes` and `includedLines` have to describe this string rather than the
 * content the generator read. Counting the raw content reported one byte too many for almost every
 * file (the newline the closing fence swallows) and one byte per line too many for a CRLF checkout
 * (the part is written with LF). A number an agent uses to budget context must be the number of
 * bytes it will actually read.
 */
export function emittedBody(content: string): string {
  const normalised = content.replace(/\r\n|\r/g, "\n");
  return normalised.endsWith("\n") ? normalised.slice(0, -1) : normalised;
}

/**
 * One compact metadata line per file, instead of nine.
 *
 * This is the only per-file metadata a reader pays for, and the nine bullets it replaces were
 * `Layer`, `Kind`, `Language`, `Inclusion`, `Source Bytes`, `Source Lines`, `Included Lines`,
 * `SHA-256` and `Summary Quality` — about 32 tokens on every file in the snapshot, which is
 * roughly 160 000 tokens in a 5 000-file monorepo, spent before a line of code is read.
 *
 * Nothing was dropped that a reader can use:
 *
 * - `layer/kind` and `language` are unchanged, just joined.
 * - `inclusion` is a closed set (`full`, `preview`, `signatures`), which is what lets the
 *   reader in `mcp/part.ts` find it again in a line whose other fields are free-form.
 * - The line counts and the source byte count are unchanged; a body that holds fewer lines
 *   than its source says so (`40 of 300 lines`) instead of needing two labels to say it.
 * - `SHA-256` is **gone from the part** and stays authoritative in `manifest.json`. The part is
 *   the text a model reads; the manifest is the file-machine-reads. The digest was there for two
 *   internal lookups — one of which was a fallback for a path the heading cannot spell, now
 *   answered by {@link anchorForPath}'s own digest — and a 64-character hex string is pure
 *   context cost to the reader.
 */
function compactMetadata(file: FileEntry): string {
  const count = (value: number): string => `${value} line${value === 1 ? "" : "s"}`;
  const lines =
    file.includedLines === file.originalLines
      ? count(file.originalLines)
      : `${count(file.includedLines)} of ${count(file.originalLines)}`;
  return [
    `- Meta: ${capMetadata(file.layer)}/${capMetadata(file.kind)}`,
    capMetadata(file.language),
    file.inclusionMode,
    `${lines} (${file.sizeBytes} B)`,
  ].join(" | ");
}

function renderFileSection(file: FileEntry): string {
  const content = file.content ?? "";
  const body = emittedBody(content);
  // Settled before the metadata line is built, because it is rendered from
  // these values and both are read afterwards by `PartFileEntry` and by the manifest entry.
  file.includedBytes = Buffer.byteLength(body, "utf8");
  // `emittedBody` has already removed the closing newline the fence supplies. A remaining final
  // newline is therefore a real blank line, not a terminator, and must be counted as one. The
  // source convention (`countLines`) is right for the file on disk and wrong for this string.
  file.includedLines = countBodyLines(body);
  const fence = fenceForContent(content);
  const anchor = anchorForPath(file.relativePath);

  return [
    `<a id="${anchor}"></a>`,
    `### FILE: ${displayPath(file.relativePath)}`,
    "",
    compactMetadata(file),
    ...(file.summaryQuality ? [`- Summary Quality: ${file.summaryQuality}`] : []),
    ...renderSummary(file.summary, file.inclusionMode),
    ...(file.summaryOmitted
      ? [
          file.summaryOmittedReason === "preview"
            ? "- Summary: (omitted: the file is a head/tail preview)"
            : file.summaryOmittedReason === "oversize"
              ? "- Summary: (omitted: the file is too large to parse)"
              : "- Summary: (omitted: exceeds the part budget)",
        ]
      : []),
    "",
    file.inclusionMode === "preview" ? "#### Bounded Preview" : "#### Content",
    "",
    `${fence}${capMetadata(file.language)}`,
    body,
    fence,
    "",
    "",
  ].join("\n");
}

/**
 * Chooses a fence longer than any backtick run in `content`, so a file that
 * contains a fenced block cannot break out of its own code block.
 */
export function fenceForContent(content: string): string {
  return fenceForText(content, 4);
}

/**
 * A fence longer than any backtick run in `content`, never shorter than
 * `minimum`.
 *
 * Every fenced block the generator writes goes through this, not just file
 * bodies: a *filename* may contain a backtick run (it is a legal name), and a
 * fixed three-backtick fence around the `## Files` list let such a name close
 * the block and turn the following filenames into live document text.
 */
export function fenceForText(content: string, minimum: number): string {
  const matches = content.match(/`+/g);
  const maxRun = matches?.reduce((max, run) => Math.max(max, run.length), 0) ?? 0;
  return "`".repeat(Math.max(minimum, maxRun + 1));
}

/**
 * The structural summary, when it says something the body does not.
 *
 * A `full` file is about to print every line of itself three lines below, so a pretty-printed
 * JSON summary above it lists every variable, import and export the reader is about to read
 * anyway — 30 duplicated lines for a 12-line file. The summary is still computed, still recorded
 * in `manifest.json`, and still what `snapshot_locate` and `snapshot_impact` answer from; it
 * is only the *part* that stops repeating it. For `preview` and `signatures` the body is not the
 * file, so the summary is the only structural account the reader gets, and it stays.
 *
 * A one-line string summary is kept either way: it costs a dozen tokens and states the shape of
 * the file before the reader commits to reading it.
 */
function renderSummary(summary: FileEntry["summary"], inclusionMode: string): string[] {
  if (!summary) return [];
  if (typeof summary === "string") return [`- Summary: ${summary}`];
  if (inclusionMode === "full") return [];
  // A route or symbol summary can carry a backtick run. A fixed fence let it close the JSON block
  // and turn the rest of the summary into live Markdown.
  const body = JSON.stringify(summary, null, 2);
  const fence = fenceForText(body, 3);
  return ["- Summary:", fence + "json", body, fence];
}

/**
 * Stable, injective anchor for a file path.
 *
 * The previous slug was not injective (`src/a-b.ts` and `src/a/b.ts` produced the
 * same anchor) and, more importantly, no part file ever emitted the anchors that
 * `reports/navigation.md` linked to — every file link was dead.
 */
export function anchorForPath(filePath: string): string {
  const slug = filePath
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const digest = crypto.createHash("sha256").update(filePath).digest("hex").slice(0, 8);
  return `${slug || "file"}-${digest}`;
}
