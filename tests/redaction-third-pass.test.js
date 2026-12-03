import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_SECRET_PATTERNS, scanAndRedactSecrets } from "../dist/index.js";

/**
 * The third adversarial pass: Dockerfile's unanchored `$` exemption and the YAML/JSON
 * collection shapes that the per-line rules cannot see.
 */

const scan = (content, filePath) =>
  scanAndRedactSecrets(content, DEFAULT_SECRET_PATTERNS, filePath).redacted;

test("Dockerfile values that merely start with $ are masked", () => {
  const cases = [
    "ENV DB_PASSWORD ${DB_PASSWORD:-MyProdSecret123}\n",
    "ENV API_SECRET=${PREFIX}MyProdSecret123\n",
    "ENV \\\n  API_KEY part1 \\\n  part2_RealSecret123\n",
    "ENV \\\n  DB_PASSWORD \\\n  MyContinuedSecret123\n",
  ];
  for (const content of cases) {
    const redacted = scan(content, "Dockerfile");
    assert.equal(/MyProdSecret123|part2_RealSecret123|MyContinuedSecret123/.test(redacted), false, redacted);
  }
  const plain = "ENV DB_PASSWORD ${DB_PASSWORD}\n";
  assert.equal(scan(plain, "Dockerfile"), plain);
});

test("YAML block scalars, comments, quoted keys and lists are masked", () => {
  const cases = [
    ["db_password: # production\n  MyNextLineSecret123\n", "MyNextLineSecret123"],
    ["api_token: |2-\n  MyBlockScalarSecret123\n", "MyBlockScalarSecret123"],
    ['"client_secret": pa&ss\n', "pa&ss"],
    ['"auth_token": correct horse battery staple\n', "correct horse battery staple"],
    ["api_key:\n  - LiveSecretKey12345\n", "LiveSecretKey12345"],
  ];
  for (const [content, secret] of cases) {
    const redacted = scan(content, "config.yaml");
    assert.equal(redacted.includes(secret), false, JSON.stringify(redacted));
  }
});

test("a JSON array under a credential key is masked", () => {
  const content = '{\n  "client_secret": [\n    "LiveClientSecret12345"\n  ]\n}\n';
  const redacted = scan(content, "config.json");
  assert.equal(redacted.includes("LiveClientSecret12345"), false, redacted);
  assert.match(redacted, /\[\s*"\[REDACTED/);
});

test("a YAML list of paths under secret: is not silently exempt", () => {
  const content = "secret:\n  ignored_paths:\n    - /tmp/not-a-secret\n";
  const redacted = scan(content, ".gitguardian.yaml");
  assert.match(redacted, /ignored_paths/);
});
