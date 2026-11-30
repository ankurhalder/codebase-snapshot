/**
 * The instructions an MCP client shows its model at handshake.
 *
 * Seven tools, one order: impact before editing, locate before reading, read a window, explain
 * anything missing, validate before trusting, generate only when a persisted snapshot is wanted.
 */
export const SERVER_INSTRUCTIONS = [
  "codebase-snapshot serves this repository as a live, redacted code index, not as a directory walk.",
  "",
  "Work in this order:",
  "1. snapshot_impact — before editing or reviewing, ask what the change reaches and which tests are candidates.",
  "2. snapshot_locate — find files, symbols, routes or text before reading anything whole.",
  "3. snapshot_read or snapshot_context — read a bounded line window or a budgeted task context.",
  "4. snapshot_explain — when a path is missing, redacted or excluded, ask why instead of reading the disk.",
  "5. snapshot_validate — before trusting context from an earlier session; status, drift or audit.",
  "6. snapshot_generate — only when a persisted, shareable snapshot is required.",
  "",
  "Rules that matter:",
  "- The index is live by default: uncommitted edits and new files are overlaid in memory, and no snapshot directory is required.",
  "- Every response carries a trust envelope. If coverage is partial, read the named reasons; do not assume completeness.",
  "- snapshot_generate is the only tool that writes. It never installs packages and never writes configuration.",
  "- Paths are relative to the repository root the server was started for, and nothing outside it is readable.",
].join("\n");
