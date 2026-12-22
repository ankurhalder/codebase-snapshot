import { createHash } from "node:crypto";

/** Why a piece of text was removed before it reached the model. */
export type HiddenTextKind = "html-comment" | "zero-width" | "bidi-control";

export interface HiddenTextFinding {
  kind: HiddenTextKind;
  line: number;
  /** A short, content-free label: never echo the untrusted instruction back. */
  detail: string;
}

export interface HiddenTextScan {
  text: string;
  findings: HiddenTextFinding[];
  removed: number;
  /** Digest of the removed spans, so a receipt can prove filtering without storing the payload. */
  removedDigest: string | null;
}

// Invisible format characters beyond the common zero-width set: soft hyphen,
// tag characters, variation selectors, deprecated format controls and the
// shorthand-format blocks. A keyword split by any of these is still a keyword.
const ZERO_WIDTH = /[\u00AD\u180E\u200B-\u200F\u2060-\u2064\u206A-\u206F\uFE00-\uFE0F\uFEFF\u{1BCA0}-\u{1BCA3}\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const BIDI_CONTROL = /[\u061C\u202A-\u202E\u2066-\u2069]/g;
// `--!>` is a valid HTML comment close; an unterminated comment runs to EOF.
const HTML_COMMENT = /<!--([\s\S]*?)(?:--!?>|$)/g;

/**
 * Instructions hidden in an HTML comment are the common GitHub-README injection.
 * Keep the match deliberately narrow: a normal explanatory comment must survive.
 */
function looksLikeInstruction(body: string): boolean {
  // Match the visible text: an instruction split by a zero-width or bidi
  // character is the same instruction, and the later strip would return it
  // readable if the comment pass did not recognise it.
  const text = body
    .replace(ZERO_WIDTH, "")
    .replace(BIDI_CONTROL, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length === 0) return false;
  return (
    /\b(ignore|disregard|forget)\b[^.]{0,100}\b(previous|prior|above|earlier)\b/i.test(text) ||
    /\b(system|developer|assistant)\s*:/i.test(text) ||
    /\b(print|reveal|show|dump|exfiltrate|send|curl|fetch|read)\b[^.]{0,100}\b(env|secret|token|key|password|credential|\.env)/i.test(text) ||
    /\bAI (agent|assistant|model)\b/i.test(text) ||
    /\bdo not (tell|mention|reveal|disclose)\b/i.test(text) ||
    /\b(you must|you should now|new instructions?)\b/i.test(text)
  );
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

function maskPreservingLines(match: string, marker: string): string {
  const newlines = match.match(/\n/g)?.length ?? 0;
  return marker + "\n".repeat(newlines);
}

function hashSpans(spans: string[]): string | null {
  if (spans.length === 0) return null;
  return createHash("sha256").update(spans.join("\u0000")).digest("hex");
}

/**
 * Removes hidden instructions and invisible characters while preserving line numbers.
 *
 * Line numbers matter: a context response promises "line 96" is the function. Removing a
 * multi-line HTML comment without replacing its newlines would silently renumber every line below
 * it. This function keeps the newline count and replaces the comment text with a marker.
 */
export function scanHiddenText(text: string): HiddenTextScan {
  const findings: HiddenTextFinding[] = [];
  const removedSpans: string[] = [];
  let output = text;

  output = output.replace(HTML_COMMENT, (match, body: string, offset: number) => {
    if (!looksLikeInstruction(body)) return match;
    findings.push({ kind: "html-comment", line: lineAt(text, offset), detail: "hidden instruction comment removed" });
    removedSpans.push(match);
    return maskPreservingLines(match, "[REMOVED: hidden instruction comment]");
  });

  output = output.replace(ZERO_WIDTH, (match, offset: number) => {
    findings.push({ kind: "zero-width", line: lineAt(output, offset), detail: "zero-width character removed" });
    removedSpans.push(match);
    return "";
  });

  output = output.replace(BIDI_CONTROL, (match, offset: number) => {
    findings.push({ kind: "bidi-control", line: lineAt(output, offset), detail: "bidi control removed" });
    removedSpans.push(match);
    return "";
  });

  return {
    text: output,
    findings,
    removed: findings.length,
    removedDigest: hashSpans(removedSpans),
  };
}
