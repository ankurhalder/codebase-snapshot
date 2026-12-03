/**
 * snapshot serve: the page, the API it calls, and the MCP endpoint, on one port.
 *
 * The page itself is served unauthenticated (it is HTML); everything that reads or writes a
 * repository requires the token. That split is what the first test pins.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { startWebServer } from "../dist/index.js";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "serve-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "repo", "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "repo", "package.json"), '{"name":"fixture","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(root, "repo", "src", "a.ts"), "export const a = 1;\n");
  return root;
}

async function serve(t, root) {
  const server = await startWebServer({ cwd: root, port: 0, log: () => {} });
  t.after(() => server.close());
  return server;
}

const auth = (server, extra = {}) => ({ authorization: "Bearer " + server.token, ...extra });

test("the page is served without a token; the API is not", async (t) => {
  const root = fixture(t);
  const server = await serve(t, root);

  const page = await fetch(server.url);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /codebase-snapshot/);
  assert.equal(html.includes(server.token), false, "the page never carries the token");

  const denied = await fetch(server.url + "api/snapshot", { headers: {} });
  assert.equal(denied.status, 401);
});

test("generate, preview and download from the API", async (t) => {
  const root = fixture(t);
  const server = await serve(t, root);
  const repo = path.join(root, "repo");

  const generated = await fetch(server.url + "api/generate", {
    method: "POST",
    headers: auth(server, { "content-type": "application/json" }),
    body: JSON.stringify({ source: repo }),
  });
  assert.equal(generated.status, 200, await generated.clone().text());
  const summary = await generated.json();
  assert.ok(summary.files >= 2);
  assert.ok(summary.parts >= 1);
  assert.match(summary.fingerprint, /^[0-9a-f]{64}$/);

  const snapshot = await fetch(server.url + "api/snapshot?path=" + encodeURIComponent(path.join(repo, "snapshot")), {
    headers: auth(server),
  });
  assert.equal(snapshot.status, 200);
  const info = await snapshot.json();
  assert.match(info.prompt, /## The job/);
  assert.ok(info.files.length >= 2);

  const zip = await fetch(server.url + "api/snapshot.zip?path=" + encodeURIComponent(path.join(repo, "snapshot")), {
    headers: auth(server),
  });
  assert.equal(zip.status, 200);
  const bytes = Buffer.from(await zip.arrayBuffer());
  assert.equal(bytes.readUInt32LE(0), 0x04034b50, "a zip local header");
  assert.match(String(zip.headers.get("content-type")), /application\/zip/);
});


test("a repository config cannot point serve at a host directory", async (t) => {
  const root = fixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "serve-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.writeFileSync(
    path.join(repo, "snapshot.config.json"),
    JSON.stringify({ cwd: outside })
  );
  const server = await serve(t, root);
  const response = await fetch(server.url + "api/generate", {
    method: "POST",
    headers: auth(server, { "content-type": "application/json" }),
    body: JSON.stringify({ source: repo }),
  });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /confine every run/);
  assert.equal(fs.existsSync(path.join(outside, "snapshot")), false);
});

test("the MCP endpoint answers with the same token", async (t) => {
  const root = fixture(t);
  const server = await serve(t, root);
  const initialize = await fetch(server.url + "mcp", {
    method: "POST",
    headers: auth(server, { "content-type": "application/json" }),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } }),
  });
  assert.equal(initialize.status, 200);
  const body = await initialize.json();
  assert.equal(body.result.serverInfo.name, "codebase-snapshot");
});

test("an unknown path is a 404, not a stack trace", async (t) => {
  const root = fixture(t);
  const server = await serve(t, root);
  const response = await fetch(server.url + "api/snapshot?path=" + encodeURIComponent(path.join(root, "nope")), {
    headers: auth(server),
  });
  assert.equal(response.status, 404);
  const body = await response.json();
  assert.match(body.error, /manifest/);
});

test("a remote source is cloned and generated with provenance", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "serve-remote-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  fs.mkdirSync(path.join(source, "src"), { recursive: true });
  fs.writeFileSync(path.join(source, "package.json"), '{"name":"r","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(source, "src", "a.ts"), "export const a = 1;\n");
  const git = (args) => spawnSync("git", args, { cwd: source, encoding: "utf8" });
  if (git(["init", "-q"]).status !== 0) {
    t.skip("git is not available");
    return;
  }
  git(["-c", "user.email=t@e.c", "-c", "user.name=T", "add", "-A"]);
  git(["-c", "user.email=t@e.c", "-c", "user.name=T", "commit", "-q", "-m", "one"]);

  const server = await startWebServer({ cwd: root, port: 0, log: () => {}, allowPrivate: true });
  t.after(() => server.close());
  const response = await fetch(server.url + "api/generate", {
    method: "POST",
    headers: { authorization: "Bearer " + server.token, "content-type": "application/json" },
    body: JSON.stringify({ source: pathToFileURL(source).href }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const summary = await response.json();
  assert.match(summary.path, /snapshot$/);
  assert.ok(fs.existsSync(path.join(summary.path, "manifest.json")));
  const manifest = JSON.parse(fs.readFileSync(path.join(summary.path, "manifest.json"), "utf8"));
  assert.equal(manifest.source.host, "file");
});

test("a private remote is refused unless the server allows it", async (t) => {
  const root = fixture(t);
  const server = await serve(t, root);
  const response = await fetch(server.url + "api/generate", {
    method: "POST",
    headers: auth(server, { "content-type": "application/json" }),
    body: JSON.stringify({ source: "https://127.0.0.1/o/r" }),
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.match(body.error, /private address/);
});

test("the page can slice and budget, not only generate everything", async (t) => {
  const root = fixture(t);
  const server = await serve(t, root);
  const repo = path.join(root, "repo");
  const headers = { authorization: "Bearer " + server.token, "content-type": "application/json" };

  const sliced = await fetch(server.url + "api/generate", {
    method: "POST",
    headers,
    body: JSON.stringify({ source: repo, mode: "slice", question: "how is a user authenticated" }),
  });
  assert.equal(sliced.status, 200, await sliced.clone().text());
  const sliceSummary = await sliced.json();
  assert.equal(sliceSummary.mode, "slice");
  assert.equal(typeof sliceSummary.dropped, "number");

  const budgeted = await fetch(server.url + "api/generate", {
    method: "POST",
    headers,
    body: JSON.stringify({ source: repo, mode: "budget", budgetTokens: 800 }),
  });
  assert.equal(budgeted.status, 200, await budgeted.clone().text());
  const budgetSummary = await budgeted.json();
  assert.equal(budgetSummary.mode, "budget");

  const bad = await fetch(server.url + "api/generate", {
    method: "POST",
    headers,
    body: JSON.stringify({ source: repo, mode: "slice", question: "" }),
  });
  assert.equal(bad.status, 400);
  const badBudget = await fetch(server.url + "api/generate", {
    method: "POST",
    headers,
    body: JSON.stringify({ source: repo, mode: "budget", budgetTokens: 10 }),
  });
  assert.equal(badBudget.status, 400);
});

test("the page reports the health of what it generated", async (t) => {
  const root = fixture(t);
  const server = await serve(t, root);
  const repo = path.join(root, "repo");
  const generated = await fetch(server.url + "api/generate", {
    method: "POST",
    headers: { authorization: "Bearer " + server.token, "content-type": "application/json" },
    body: JSON.stringify({ source: repo }),
  });
  assert.equal(generated.status, 200);
  const summary = await generated.json();
  assert.ok(summary.health, "a health summary is returned");
  assert.equal(typeof summary.health.score, "number");
  assert.ok(Array.isArray(summary.health.failed));

  const audited = await fetch(server.url + "api/health?path=" + encodeURIComponent(summary.path), {
    headers: { authorization: "Bearer " + server.token },
  });
  assert.equal(audited.status, 200);
  const report = await audited.json();
  assert.equal(report.score, summary.health.score);
  assert.ok(Array.isArray(report.checks));
});

test("the API refuses a path outside the served directory", async (t) => {
  const root = fixture(t);
  const server = await serve(t, root);
  const repo = path.join(root, "repo");
  assert.equal(
    (await fetch(server.url + "api/generate", {
      method: "POST",
      headers: { authorization: "Bearer " + server.token, "content-type": "application/json" },
      body: JSON.stringify({ source: repo }),
    })).status,
    200
  );

  const outside = path.resolve(root, "..");
  for (const endpoint of ["api/snapshot?path=", "api/health?path=", "api/snapshot.zip?path="]) {
    const response = await fetch(server.url + endpoint + encodeURIComponent(outside), {
      headers: { authorization: "Bearer " + server.token },
    });
    assert.equal(response.status, 403, endpoint + " refuses a directory it was not started for");
  }

  const inside = await fetch(server.url + "api/snapshot?path=" + encodeURIComponent(path.join(repo, "snapshot")), {
    headers: { authorization: "Bearer " + server.token },
  });
  assert.equal(inside.status, 200, "the directory it was started for is still served");
});

test("the page is usable without seeing it: labels on every control and a live status", async (t) => {
  const root = fixture(t);
  const server = await serve(t, path.join(root, "repo"));
  const html = await (await fetch(server.url)).text();

  assert.match(html, /<html lang="en">/);
  assert.match(html, /id="status" role="status" aria-live="polite"/);
  const controls = [...html.matchAll(/<(input|select)\b[^>]*>/g)].map((match) => match[0]);
  assert.ok(controls.length >= 4, "the page has its controls");
  const unlabeled = controls.filter((control) => !/aria-label=|<label/.test(control));
  assert.deepEqual(unlabeled, [], "every control has an accessible name");
});

test("the page refuses an executable config instead of ignoring it", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "serve-exec-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }) + "\n");
  fs.writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(
    path.join(repo, "snapshot.config.ts"),
    'import fs from "node:fs";\nfs.writeFileSync("EXECUTED", "yes");\nexport default {};\n'
  );

  const server = await serve(t, repo);
  const response = await fetch(server.url + "api/generate", {
    method: "POST",
    headers: { ...auth(server), "content-type": "application/json" },
    body: JSON.stringify({ source: ".", mode: "full" }),
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.match(body.error, /executable config/);
  assert.equal(fs.existsSync(path.join(repo, "EXECUTED")), false, "the config was not executed");
});

test("the page honours a JSON config instead of generating on defaults", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "serve-config-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "src", "generated"), { recursive: true });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "c", version: "1.0.0" }) + "\n");
  fs.writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "generated", "skip.ts"), "export const skip = 1;\n");
  fs.writeFileSync(
    path.join(repo, "snapshot.config.json"),
    JSON.stringify({ excludePatterns: ["src/generated/**"] }, null, 2) + "\n"
  );

  const server = await serve(t, repo);
  const response = await fetch(server.url + "api/generate", {
    method: "POST",
    headers: { ...auth(server), "content-type": "application/json" },
    body: JSON.stringify({ source: ".", mode: "full" }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  const manifest = JSON.parse(fs.readFileSync(path.join(body.path, "manifest.json"), "utf8"));
  assert.equal(
    manifest.files.some((file) => file.relativePath === "src/generated/skip.ts"),
    false,
    "the JSON config excluded the path"
  );
  assert.ok(
    manifest.skipped.some((record) => record.path === "src/generated/skip.ts"),
    "and the exclusion is recorded"
  );
});

test("serve's health endpoint uses the repository's custom secret rules", async (t) => {
  const root = fixture(t);
  const repo = path.join(root, "repo");
  fs.writeFileSync(
    path.join(repo, "snapshot.config.json"),
    JSON.stringify({ secrets: { customPatterns: [{ rule: "corp", pattern: "CORP-[A-Z0-9]{8}" }] } })
  );
  const server = await serve(t, root);
  const generated = await fetch(server.url + "api/generate", {
    method: "POST",
    headers: auth(server, { "content-type": "application/json" }),
    body: JSON.stringify({ source: repo }),
  });
  assert.equal(generated.status, 200, await generated.clone().text());
  const partsDir = path.join(repo, "snapshot", "parts");
  const part = fs.readdirSync(partsDir).find((name) => name.endsWith(".md"));
  assert.ok(part);
  fs.appendFileSync(path.join(partsDir, part), "\nCORP-ABCD1234\n");
  const health = await fetch(
    server.url + "api/health?path=" + encodeURIComponent(path.join(repo, "snapshot")),
    { headers: auth(server) }
  );
  const healthText = await health.text();
  assert.equal(health.status, 200, healthText);
  const report = JSON.parse(healthText);
  const failed = (report.checks ?? []).filter((check) => check.status === "fail").map((check) => check.id);
  assert.ok(
    failed.includes("secrets.artifacts") || report.score < 100,
    "custom rule leak is visible: " + JSON.stringify(report)
  );
});
