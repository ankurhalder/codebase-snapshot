import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_SECRET_PATTERNS, scanAndRedactSecrets } from "../dist/index.js";

/**
 * Two fail-open shapes from the deep audit.
 *
 * A POSIX fallback may quote its default (`${VAR:-"secret"}`), and the generic rules either
 * refused the leading `$` or classified the whole `${...}` as a runtime reference. Docker also
 * allows `ENV \` with the first variable on the next physical line, which the per-line matcher
 * never saw. Both emitted literal credentials.
 */

const scan = (content, filePath) =>
  scanAndRedactSecrets(content, DEFAULT_SECRET_PATTERNS, filePath);

test("quoted fallback credentials are masked in env, shell and compose", () => {
  const cases = [
    [".env", 'POSTGRES_PASSWORD=${POSTGRES_PASSWORD:-"prodSecret999"}'],
    ["deploy.sh", 'export POSTGRES_PASSWORD=${POSTGRES_PASSWORD:-"prodSecret999"}'],
    ["docker-compose.yml", 'POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-"prodSecret999"}'],
    [".github/workflows/deploy.yml", 'POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-"prodSecret999"}'],
  ];
  for (const [filePath, line] of cases) {
    const { redacted } = scan(line, filePath);
    assert.equal(redacted.includes("prodSecret999"), false, filePath + ": " + redacted);
    assert.match(redacted, /REDACTED/, filePath + ": " + redacted);
  }
});

test("a plain variable reference is readable", () => {
  for (const line of [
    "POSTGRES_PASSWORD=${POSTGRES_PASSWORD}",
    "POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}",
    "export POSTGRES_PASSWORD=${POSTGRES_PASSWORD}",
  ]) {
    const { redacted } = scan(line, ".env");
    assert.equal(redacted, line);
  }
});

test("ENV \\ before the first variable does not leak its value", () => {
  const assignment = "ENV \\\n  API_KEY=\\\n  supersecret123\n";
  const spaceForm = "ENV \\\n  API_KEY supersecret123\n";
  const mixed = "ARG \\\n  DEBUG=1\n  API_KEY=supersecret123\n";
  for (const content of [assignment, spaceForm, mixed]) {
    const { redacted } = scan(content, "Dockerfile");
    assert.equal(redacted.includes("supersecret123"), false, JSON.stringify(redacted));
    assert.match(redacted, /REDACTED/);
  }
  const { redacted } = scan(mixed, "Dockerfile");
  assert.match(redacted, /DEBUG=1/);
});
