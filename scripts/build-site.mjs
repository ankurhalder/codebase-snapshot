/**
 * Builds the documentation site from the Markdown that already exists.
 *
 * There is exactly one source of truth for the docs: `README.md` and `docs/*.md`.
 * This script renders them into static HTML under `site/`; it does not hold a
 * second copy of the prose, and it is not allowed to — a docs site that drifts
 * from the docs it documents is worse than no site.
 *
 * Why a site at all: GitHub's robots.txt blocks directory-tree and raw-file
 * paths, and there is no repository sitemap, so `docs/` has no crawlable entry
 * point. A static site gives each page a real URL, a title, a canonical and a
 * sitemap, and lets the origin serve its own `robots.txt` and `llms.txt` — none
 * of which a repository tree can do. That is the entire reason this exists.
 *
 * Head metadata is not decoration either. A page with `twitter:card` set to
 * `summary_large_image` and no `og:image` renders as a blank card every time
 * someone shares it, which is how this site shipped until 0.9.3: eleven pages,
 * zero social cards. Titles are written query-first here rather than derived
 * from the first heading, and every page declares an author, a breadcrumb and a
 * typed JSON-LD node so an answer engine can attribute the page to a person.
 *
 * Output:
 *   index.html + docs/*.html       rendered pages, with canonical, JSON-LD,
 *                                 GitHub-compatible heading ids and a
 *                                 `text/markdown` twin link per llms.txt v2
 *   *.md                           the raw Markdown twin for each page
 *   assets/*                       the images the pages and social cards use
 *   sitemap.xml, robots.txt        crawl instructions
 *   llms.txt, llms-full.txt        the agent-facing index, and everything at once
 *   favicon.svg, apple-touch-icon  tab and home-screen icons
 *   .nojekyll                      stop Jekyll reprocessing the artifact
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { marked } from "marked";
import { INDEXNOW_KEY } from "./indexnow-key.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOCS = path.join(ROOT, "docs");
const OUT = path.join(ROOT, "site");
// The canonical base. This must be a host that resolves TODAY: a canonical, a
// sitemap and an llms.txt that all point at a domain with no DNS record tell
// every crawler to index nothing. When the custom domain is wired up, GitHub
// Pages 301s the github.io URL to it, so this constant can move then without
// stranding anything.
const SITE = "https://ankurhalder.github.io/codebase-snapshot";
/** The author's own site: the entity this project hangs off. */
const AUTHOR_URL = "https://github.com/ankurhalder";
const AUTHOR_NAME = "Ankur Halder";
const OG_IMAGE = `${SITE}/assets/social-card.png`;

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const write = (...parts) => process.stdout.write(`${parts.join("\n")}\n`);

/** Stable entity ids: every page references the same nodes instead of repeating them. */
const PERSON_ID = `${SITE}/about.html#author`;
const WEBSITE_ID = `${SITE}/#website`;
const SOFTWARE_ID = `${SITE}/#software`;

/**
 * Page dates from git, not from the checkout clock.
 *
 * A fresh CI checkout stamps every file with the same mtime, so a sitemap built from mtime told
 * Google that all 36 pages changed on every deploy. Commit dates are stable; a file with
 * uncommitted edits uses its mtime so a local preview does not claim an older change.
 */
const SOURCE_FILE = new Map([
  ["index", "README.md"],
  ...fs
    .readdirSync(DOCS)
    .filter((entry) => entry.endsWith(".md"))
    .map((entry) => [path.basename(entry, ".md"), `docs/${entry}`]),
]);

function gitOutput(args) {
  try {
    return execFileSync("git", args, {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

const DIRTY_FILES = new Set(
  gitOutput(["status", "--porcelain"])
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3).trim().replace(/^"|"$/g, ""))
);

const DATE_CACHE = new Map();

/** A git ISO date as a UTC calendar day. `%cs` was the committer's local day, which can be
 * tomorrow in UTC and makes the sitemap look like it has a future lastmod. */
function utcDate(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
}

function datesFor(slug) {
  const relative = SOURCE_FILE.get(slug);
  if (relative === undefined) return { published: "2026-01-01", modified: "2026-01-01" };
  const cached = DATE_CACHE.get(relative);
  if (cached !== undefined) return cached;
  const absolute = path.join(ROOT, relative);
  const dirty = DIRTY_FILES.has(relative) || DIRTY_FILES.has(relative.replace(/\\/g, "/"));
  const modified = dirty
    ? fs.statSync(absolute).mtime.toISOString().slice(0, 10)
    : utcDate(gitOutput(["log", "-1", "--format=%cI", "--", relative])) ||
      fs.statSync(absolute).mtime.toISOString().slice(0, 10);
  const first = utcDate(
    gitOutput(["log", "--reverse", "--format=%cI", "--", relative]).split("\n")[0]
  );
  const result = { published: first || modified, modified };
  DATE_CACHE.set(relative, result);
  return result;
}

/**
 * The repository this site documents, derived rather than repeated.
 *
 * The owner and repository name were written twice — once here and once in the
 * links the site builder recognises — which is how a fork ends up linking its
 * readers back to a repository it does not own. `package.json` already names the
 * repository, so that is the one source.
 */
export const REPO = String(pkg.repository.url).replace(/\.git$/, "").replace(/\/+$/, "");
const REPO_SEGMENTS = new URL(REPO).pathname.split("/").filter(Boolean);
export const REPO_OWNER = REPO_SEGMENTS[0];
export const REPO_NAME = REPO_SEGMENTS[1];

/**
 * Page titles, written query-first.
 *
 * The previous form was `<heading> — codebase-snapshot`, which spends the part
 * of a search result a reader actually scans on a brand nobody is searching for
 * yet. These lead with the words someone would type; the brand is carried by
 * `og:site_name` and the JSON-LD publisher instead.
 */
const TITLES = {
  index: "Codebase snapshot for AI agents — repo to LLM context",
  install: "Install codebase-snapshot with npm, yarn, pnpm or bun",
  cli: "CLI reference: every command and option",
  configuration: "Configuration, byte budgets and the 25 project presets",
  answer: "snapshot_context: cited, line-numbered context in one call",
  brief: "Briefs: one redacted, bounded review pack",
  impact: "Impact reports: what a change reaches and which tests to run",
  output: "Snapshot output: parts, manifest and reports",
  agent: "Using codebase-snapshot with an AI agent",
  mcp: "MCP server: serve a codebase to any AI client",
  troubleshooting: "Troubleshooting: every message and its one-line fix",
  "how-to-feed-a-repo-to-claude": "How to feed a whole codebase to ChatGPT, Claude or Cursor",
  "repo-to-llm": "Repo to LLM: how to give a model the right code context",
  "codebase-to-markdown": "Codebase to Markdown: turn a repo into LLM-ready context",
  "codebase-prompt": "Codebase prompt: make one that fits and cites its evidence",
  "how-to-context-budget": "How to size an LLM context budget for a codebase",
  "stale-context-is-your-bug": "Stale LLM context is a bug: detect drift in a snapshot",
  "codebase-token-budget": "How many tokens is a codebase? The arithmetic",
  "vs-repomix": "repomix alternative: codebase-snapshot compared",
  "vs-gitingest": "gitingest alternative: a verifiable CLI snapshot",
  "vs-code2prompt": "code2prompt alternative: artefact versus prompt",
  "codebase-context-tools": "Best codebase context tools for AI agents: 2026 comparison",
  tools: "MCP tools for codebase context: 7 calls, 6 read-only",
  health: "Snapshot health: hashes, secrets and drift checks",
  guard: "Change Guard: untouched consumers, tests and routes",
  serve: "Local snapshot server and MCP endpoint",
  remote: "Snapshot a remote Git repository safely",
  delta: "Incremental snapshots: send only what changed",
  slice: "Question-scoped snapshots within a token budget",
  budget: "Fit a codebase into a token budget by value",
  benchmarks: "Token benchmarks: 10 repositories, 3 packers",
  workspace: "Monorepo snapshots with a workspace index",
  migration: "Upgrade to 0.21: 7 MCP tools and live impact",
  deploy: "Deploy as a container, compose service or timer",
  "security-review": "Security review: threat model and controls",
  signing: "Sign a snapshot with Ed25519 and verify it",
  contents: "All codebase-snapshot documentation",
  faq: "Codebase snapshot FAQ: MCP, tokens, secrets and CI",
  about: "About codebase-snapshot and its author",
  glossary: "Codebase snapshot and LLM context glossary",
  "llm-codebase-context": "LLM codebase context: what it is and how to build it",
  "mcp-server-for-codebase": "MCP server for a codebase: local setup and tools",
};

/**
 * Meta descriptions, 100–160 characters.
 *
 * Derived from the first paragraph, these used to be whatever sentence happened
 * to come first, cut mid-word at 158. Written by hand, each one now states the
 * problem, the artefact and the differentiator — which is what the snippet has
 * to do in the two lines a result gets.
 */
const DESCRIPTIONS = {
  index:
    "Turn a repo into token-budgeted Markdown for LLMs or MCP clients, with a manifest of every " +
    "file and skip, line-numbered context and drift validation.",
  install:
    "Install with npm, yarn, pnpm or bun, or run it with npx. Node 18+. A global install gives " +
    "you the short `snapshot` command.",
  cli:
    "Every command and option: generate, validate, report, health, impact, guard, brief, setup, " +
    "init, explain, diff, describe, skill, mcp, serve and update.",
  impact:
    "A verified change-impact report: symbol-pruned reverse imports, per-hop evidence, candidate " +
    "tests, routes and the limits of the answer.",
  brief:
    "One redacted, bounded review brief: the change, what it reaches, candidate tests and source " +
    "windows, with a trust stamp and every omission named.",
  configuration:
    "Every setting and its default: byte budgets, the 25 auto-detected presets, artifacts, " +
    "hooks, ignore rules and secret handling.",
  output:
    "What a run writes: budgeted parts, the manifest that indexes every file and skip, the " +
    "project tree, navigation and the audit report.",
  agent:
    "A machine-readable contract and an installable skill, so an agent with no prior knowledge " +
    "can drive the tool and never guess a flag.",
  troubleshooting:
    "Every message the tool prints and the one-line fix: refusals, config errors, drift, " +
    "sensitive-file skips and non-interactive first runs.",
  answer:
    "snapshot_context turns one question into cited, line-numbered windows inside a token budget, " +
    "and names every planned file that did not fit.",
  tools:
    "All 7 MCP tools in one reference: impact, context, locate, read, validate, explain and generate, " +
    "with cost classes, trust envelopes and a call each accepts.",
  mcp:    "Serve a repository to Claude, Cursor or any MCP client: 7 tools and snapshot:// " +
    "resources, so an agent reads the one part it needs instead of all of them.",
  health:
    "Audit a generated snapshot: part hashes, artifact claims, unmasked secrets, host paths, " +
    "token accounting and freshness, with a score and a strict exit code.",
  guard:
    "A change guard for agents: untouched importers, candidate tests and routes after an edit, " +
    "as a hook-safe note with configurable ceilings.",
  serve:
    "A local page to generate a snapshot, read the brief and download the zip. The same " +
    "process serves MCP, with a bearer token and a loopback bind by default.",
  remote:
    "Fetch a public repository with a shallow, SSRF-safe clone: https only, private addresses " +
    "refused, and the commit recorded in the manifest.",
  delta:
    "Send only what changed since a base snapshot, plus the files that import it. Unchanged " +
    "files are accounted for, never dropped silently.",
  slice:
    "Build a snapshot for one question: the retrieval planner picks the files within a token " +
    "budget, and every unselected path is recorded.",
  budget:
    "Fit a repository into a token budget by selecting whole files in value order instead of " +
    "truncating them, with a record of everything that did not fit.",
  benchmarks:
    "Reproducible token and time numbers for the full snapshot, a task slice and a token " +
    "budget, on this repository, with the script that produced them.",
  workspace:
    "One snapshot per member of a monorepo, plus WORKSPACE.json: real paths, local budgets, " +
    "and a failure that is reported instead of skipped.",
  migration:
    "What changed up to 0.21.0: the seven-tool MCP surface, live impact and brief, every new " +
    "command, flag and config key, " +
    "the two behaviour changes, and how to upgrade.",
  deploy:
    "Run it as a service: a container that refuses to start without a token, a compose file, " +
    "and a systemd timer that gates on validate.",
  "security-review":
    "The threat model of the CLI, the HTTP server, the browser page and remote ingestion, " +
    "the controls, the tests and the residual risks stated plainly.",
  signing:
    "Sign the manifest with Ed25519 so a reader can prove who produced a snapshot and that it " +
    "has not changed since. health verifies it.",
  "how-to-feed-a-repo-to-claude":
    "Hand a whole codebase to ChatGPT, Claude or Cursor: generate a snapshot locally, pick a " +
    "budget that fits the window, and tell the model what it is reading.",
  "repo-to-llm":
    "Five ways to give a model a repository — raw paste, dump, RAG, repo map or snapshot — and " +
    "which one fits a whole-repo handoff versus a single task.",
  "codebase-to-markdown":
    "Convert a repository to Markdown without silent truncation: budgeted parts, an indexed " +
    "manifest, a task slice and the checks to run before trusting it.",
  "codebase-prompt":
    "A codebase prompt that fits: task, constraints, line-numbered evidence, an output contract " +
    "and verification, with commands to build the evidence and keep it current.",
  "how-to-context-budget":
    "Choose maxPartBytes and largeFileBytes from the model's context window instead of from " +
    "taste, with the arithmetic spelled out.",
  "stale-context-is-your-bug":
    "A snapshot goes stale the moment the code moves, and a model cannot tell. Detect drift " +
    "with validate, gate it in CI, and know when to regenerate.",
  "codebase-token-budget":
    "How many tokens is a repository? The arithmetic of source lines, tokens and context " +
    "windows, with a table for choosing a part budget.",
  "vs-repomix":
    "A repomix alternative for a narrower job: both pack a repository, but this one adds a byte " +
    "ceiling, an omission record and drift validation.",
  "vs-gitingest":
    "A gitingest alternative when you need a repeatable artefact: a CLI that writes parts, an " +
    "index and a validate command instead of a browser digest.",
  "vs-code2prompt":
    "A code2prompt alternative for the payload, not the prompt: bounded parts plus an index that " +
    "can tell you when the code has moved.",
  "codebase-context-tools":
    "Repomix, Gitingest, CodeNib, SigMap, riprewire, readfirst and codebase-snapshot compared " +
    "by job: packs, indexes, maps and portable task context.",
  contents:
    "Every codebase-snapshot guide, reference and comparison in one place, grouped by the task " +
    "you are doing.",
  faq:
    "Direct answers about codebase snapshots, MCP, token budgets, secret handling, CI and how " +
    "this differs from repomix or gitingest.",
  about:
    "Who builds codebase-snapshot, how the documentation is verified, and the editorial rules " +
    "behind every claim on this site.",
  glossary:
    "Definitions for codebase snapshot, token budget, manifest, drift, MCP, agent experience and " +
    "the other terms this project uses.",
  "llm-codebase-context":
    "What LLM codebase context is, why a raw dump fails, and how to give Claude, ChatGPT or " +
    "Cursor the right files within a token budget.",
  "mcp-server-for-codebase":
    "Run a local MCP server for your codebase: seven tools, setup for Claude and Cursor, security " +
    "boundaries and large-repo limits.",
};

const ORDER = [
  "index",
  "install",
  "cli",
  "configuration",
  "output",
  "agent",
  "mcp",
  "tools",
  "guard",
  "health",
  "troubleshooting",
  "how-to-feed-a-repo-to-claude",
  "repo-to-llm",
  "codebase-to-markdown",
  "codebase-prompt",
  "how-to-context-budget",
  "stale-context-is-your-bug",
  "codebase-token-budget",
  "vs-repomix",
  "vs-gitingest",
  "vs-code2prompt",
  "codebase-context-tools",
  "llm-codebase-context",
  "mcp-server-for-codebase",
  "glossary",
  "faq",
  "about",
  "contents",
];

const LABELS = {
  index: "Overview",
  install: "Installation",
  cli: "CLI",
  configuration: "Configuration",
  output: "Output",
  agent: "AI agents",
  mcp: "MCP server",
  tools: "MCP tools",
  guard: "Change Guard",
  health: "Snapshot health",
  troubleshooting: "Troubleshooting",
  "how-to-feed-a-repo-to-claude": "Feeding a repo to an LLM",
  "repo-to-llm": "Repo to LLM",
  "codebase-to-markdown": "Codebase to Markdown",
  "codebase-prompt": "Codebase prompt",
  "how-to-context-budget": "Context budgeting",
  "stale-context-is-your-bug": "Stale context",
  "codebase-token-budget": "Token arithmetic",
  "vs-repomix": "vs repomix",
  "vs-gitingest": "vs gitingest",
  "vs-code2prompt": "vs code2prompt",
  "codebase-context-tools": "Codebase context tools",
  "llm-codebase-context": "LLM codebase context",
  "mcp-server-for-codebase": "MCP server for a codebase",
  glossary: "Glossary",
  faq: "FAQ",
  about: "About",
  contents: "All docs",
};

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * GitHub's heading-anchor rules, as a function.
 *
 * The same Markdown is read on GitHub and npm as well as here, and both derive a heading's id
 * from its text: lowercase it, keep letters, numbers, marks, connector punctuation, spaces and
 * hyphens, remove everything else, then turn spaces into hyphens. The site has to mint the same
 * ids or a link that works in the repository is dead on the published page — which is exactly
 * how this site shipped: every table-of-contents link pointed at a heading carrying no id.
 *
 * No trimming after the spaces become hyphens: GitHub does not trim either, so a heading ending
 * in an ellipsis keeps the trailing hyphen its readers have been linking to.
 */
const SLUG_STRIP = /[^\p{L}\p{N}\p{M}\p{Pc} -]/gu;

export function headingSlug(text) {
  return String(text).toLowerCase().replace(SLUG_STRIP, "").replace(/ /g, "-");
}

/** The named entities a heading can contain; numeric ones are decoded in `headingText`. */
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

/** The text a reader sees, which is what GitHub slugs and what `textContent` returns. */
function headingText(html) {
  return html.replace(/<[^>]*>/g, "").replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]*);/gi, (whole, body) => {
    if (body.startsWith("#")) {
      const code =
        body[1].toLowerCase() === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    const name = body.toLowerCase();
    return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : whole;
  });
}

/**
 * Puts a stable, GitHub-compatible id on every heading.
 *
 * Done on the rendered HTML, not in a Markdown token hook, because the slug has to come from the
 * *rendered* text: the heading whose text is `validate / check` slugifies to `validate--check`,
 * because the slash is stripped and both neighbouring spaces become hyphens. An explicit `id`
 * written as raw HTML is kept as-is, and generated ids are de-duplicated with the `-1`, `-2`
 * suffixes GitHub uses.
 */
export function addHeadingIds(html) {
  const used = new Set();
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) used.add(match[1]);
  return html.replace(/<h([1-6])([^>]*)>([\s\S]*?)<\/h\1>/g, (whole, depth, attributes, inner) => {
    if (/\bid="/.test(attributes)) return whole;
    const base = headingSlug(headingText(inner)) || "section";
    let id = base;
    for (let suffix = 1; used.has(id); suffix += 1) id = `${base}-${suffix}`;
    used.add(id);
    return `<h${depth}${attributes} id="${id}">${inner}</h${depth}>`;
  });
}

/** One page body: Markdown rendered to HTML, with GitHub-compatible ids on its headings. */
export function renderMarkdown(markdown) {
  return addHeadingIds(marked.parse(markdown));
}

/**
 * Rewrites a link that points at a published Markdown file into the page that
 * file becomes.
 *
 * Two spellings of the same link reach this site. The docs use relative links
 * (`docs/foo.md`, `../README.md`), and `README.md` deliberately uses absolute
 * GitHub URLs so the same text works on npmjs.com. On the site both must resolve
 * to the local page: a visitor who clicks a guide link on the homepage should
 * stay on the homepage's site, not be handed back to GitHub.
 *
 * Only links that point at *this* repository and at a file the site actually
 * publishes are rewritten. Everything else — another repository, a file with no
 * page here such as `LICENSE`, a directory (`tree/…`) — keeps working exactly as
 * written, because rewriting those would turn a working link into a 404.
 *
 * Exported so `tests/site-link-rewriting.test.js` can exercise the rule as a
 * table instead of grepping the generated HTML.
 */
export function createLinkRewriter({ repositoryUrl, publishedSlugs }) {
  const repository = String(repositoryUrl).replace(/\.git$/, "").replace(/\/+$/, "");
  const segments = new URL(repository).pathname.split("/").filter(Boolean);
  const owner = segments[0];
  const name = segments[1];
  const published = new Set(publishedSlugs);
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  /** The page for a repository path, or `null` when the site does not publish one. */
  const pageFor = (repositoryPath) => {
    if (repositoryPath === "README.md") return "index.html";
    const match = /^docs\/([a-z0-9-]+)\.md$/.exec(repositoryPath);
    if (match && published.has(match[1])) return `${match[1]}.html`;
    return null;
  };

  const bases = [
    `https://github\\.com/${escape(owner)}/${escape(name)}/(?:blob|tree)/(?:main|master)/`,
    `https://raw\\.githubusercontent\\.com/${escape(owner)}/${escape(name)}/(?:main|master)/`,
  ];
  const pattern = new RegExp(`(href|src)="(?:${bases.join("|")})([^"#?]*?)(#[^"]*)?"`, "g");

  return (html) =>
    html.replace(pattern, (whole, attribute, repositoryPath, anchor) => {
      const page = pageFor(repositoryPath);
      return page ? `${attribute}="${page}${anchor ?? ""}"` : whole;
    });
}

/** Slugs the site publishes: the README as the index, then every `docs/*.md`. */
const PUBLISHED_SLUGS = [
  "index",
  ...fs
    .readdirSync(DOCS)
    .filter((entry) => entry.endsWith(".md"))
    .map((entry) => path.basename(entry, ".md")),
];

const rewriteAbsoluteLinks = createLinkRewriter({
  repositoryUrl: pkg.repository.url,
  publishedSlugs: PUBLISHED_SLUGS,
});

/**
 * Turns links between Markdown files into links between the pages they become.
 * Done on the rendered HTML rather than the Markdown so code samples that
 * happen to contain `](docs/x.md)` are left exactly as written.
 */
function rewriteLinks(html) {
  return rewriteAbsoluteLinks(html)
    .replace(/href="\.\.\/README\.md(#[\w-]*)?"/g, 'href="index.html$1"')
    // Anything else one level up is a repository file with no page here — point
    // at the repository rather than at a path above the site root, which 404s.
    .replace(/href="\.\.\/([A-Za-z0-9_.\-]+?)(#[\w-]*)?"/g, `href="${REPO}/blob/main/$1$2"`)
    .replace(/href="docs\/([a-z0-9-]+)\.md(#[\w-]*)?"/g, 'href="$1.html$2"')
    .replace(/href="([a-z0-9-]+)\.md(#[\w-]*)?"/g, 'href="$1.html$2"');
}

/**
 * README images point at raw.githubusercontent so they render on GitHub and on
 * npm; on this site they have a local copy, so rewrite them instead of making
 * every visitor fetch from a second origin.
 */
const RAW = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/main/`;

/** The Markdown sources in publish order: README.md as the index, then every `docs/*.md`. */
function readSources() {
  const sources = [
    { slug: "index", markdown: fs.readFileSync(path.join(ROOT, "README.md"), "utf8") },
  ];
  for (const entry of fs.readdirSync(DOCS).filter((name) => name.endsWith(".md")).sort()) {
    sources.push({
      slug: path.basename(entry, ".md"),
      markdown: fs.readFileSync(path.join(DOCS, entry), "utf8"),
    });
  }
  return sources;
}

/**
 * Every page rendered from the Markdown, in publish order.
 *
 * Exported for `tests/site-anchors.test.js`, which checks that every in-page and
 * cross-page `#fragment` resolves against the ids this renderer produced. Rendering in
 * memory means the test needs no built `site/`, and it exercises the same pipeline the
 * site build uses instead of a second copy of it.
 */
export function renderPages() {
  return readSources().map((source) => {
    // An image under `docs/assets/` is copied to `assets/` by `buildSite`, so an absolute raw
    // URL to one has to land on that copy. Stripping only `RAW` left `docs/assets/favicon.svg`,
    // a path this site does not serve: every page then requested two 404s (the favicon and the
    // "how it works" diagram) and the only gate that could have seen it checked `href`, never
    // `src`.
    const localised = source.markdown
      .split(`${RAW}docs/assets/`).join("assets/")
      .split(RAW).join("");
    return {
      slug: source.slug,
      markdown: source.markdown,
      html: rewriteLinks(renderMarkdown(localised)),
    };
  });
}

/** First real paragraph, for a fallback description when none is written. */
function summarise(markdown) {
  const blocks = markdown.split(/\n\s*\n/);
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("```") || trimmed.startsWith("|") || trimmed.startsWith("---")) continue;
    const text = trimmed
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[*`_>#]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (text.length > 40) return text.slice(0, 158);
  }
  return pkg.description;
}

function nav(slug) {
  return ORDER.filter((name) => name !== "index")
    .map(
      (name) =>
        `<a${name === slug ? ' class="here"' : ""} href="${name}.html">${LABELS[name]}</a>`
    )
    .join("\n        ");
}

/** The author's entity, referenced from every page rather than repeated. */
const PERSON = {
  "@type": "Person",
  "@id": PERSON_ID,
  name: AUTHOR_NAME,
  url: AUTHOR_URL,
  jobTitle: "Software engineer and maintainer",
  description:
    "Builds codebase-snapshot, a local CLI and MCP server for verifiable LLM-ready repository context.",
  sameAs: ["https://github.com/ankurhalder", "https://www.npmjs.com/~ankurhalder"],
  knowsAbout: [
    "codebase context",
    "large language models",
    "Model Context Protocol",
    "TypeScript",
    "developer tooling",
  ],
};

/** The site itself: one entity every page belongs to. */
const WEBSITE = {
  "@type": "WebSite",
  "@id": WEBSITE_ID,
  name: pkg.name,
  url: `${SITE}/`,
  description: pkg.description,
  inLanguage: "en",
  publisher: { "@id": PERSON_ID },
};

/** Plain text from a Markdown block, for schema descriptions that must be prose. */
function plainText(markdown) {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** A first paragraph after each `## ` heading, which is what an FAQ answer is. */
function faqEntities(markdown) {
  const entries = [];
  for (const section of markdown.split(/^## /m).slice(1)) {
    const [heading, ...rest] = section.split("\n");
    const answer = rest.join("\n").trim().split(/\n\s*\n/).find((block) => block.trim().length > 0);
    if (!heading || answer === undefined) continue;
    const text = plainText(answer);
    if (text.length < 40) continue;
    entries.push({
      "@type": "Question",
      name: plainText(heading),
      acceptedAnswer: { "@type": "Answer", text },
    });
  }
  return entries;
}

/** `### Term` definitions, emitted as a DefinedTermSet without duplicating the prose. */
function glossaryTerms(markdown) {
  const terms = [];
  for (const section of markdown.split(/^### /m).slice(1)) {
    const [heading, ...rest] = section.split("\n");
    const body = rest.join("\n").trim().split(/\n\s*\n/).find((block) => block.trim().length > 0);
    if (!heading || body === undefined) continue;
    const text = plainText(body);
    if (text.length < 30) continue;
    terms.push({ "@type": "DefinedTerm", name: plainText(heading), description: text });
  }
  return terms;
}

/** The index's software entity, with the fields Google's SoftwareApplication guide names. */
function softwareNode(description, dates) {
  return {
    "@type": "SoftwareApplication",
    "@id": SOFTWARE_ID,
    name: pkg.name,
    alternateName: "codebase-snapshot CLI",
    applicationCategory: "DeveloperApplication",
    applicationSubCategory: "Developer tools",
    operatingSystem: "Windows, macOS, Linux",
    softwareVersion: pkg.version,
    datePublished: dates.published,
    dateModified: dates.modified,
    description,
    url: `${SITE}/`,
    mainEntityOfPage: { "@type": "WebPage", "@id": `${SITE}/` },
    downloadUrl: "https://www.npmjs.com/package/codebase-snapshot",
    installUrl: `${SITE}/install.html`,
    image: OG_IMAGE,
    screenshot: OG_IMAGE,
    license: "https://opensource.org/licenses/MIT",
    codeRepository: REPO,
    programmingLanguage: "TypeScript",
    author: { "@id": PERSON_ID },
    publisher: { "@id": PERSON_ID },
    offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    keywords: pkg.keywords.join(", "),
    featureList: [
      "Byte-budgeted LLM-ready Markdown parts",
      "A manifest of every included and skipped file",
      "Secret redaction and snapshot health audit",
      "Drift validation that exits non-zero",
      "Symbol-pruned change impact and candidate tests",
      "A local MCP server with six read-only tools and one writable generate tool",
    ],
    sameAs: [
      REPO,
      "https://www.npmjs.com/package/codebase-snapshot",
      "https://glama.ai/mcp/servers/ankurhalder/codebase-snapshot",
      "https://m8ven.ai/mcp/ankurhalder-codebase-snapshot-9hzkhs",
      AUTHOR_URL,
    ],
  };
}

/**
 * Structured data per page.
 *
 * The index describes the software; every other page describes an article that
 * belongs to it, and every page carries a breadcrumb so a result can show the
 * path instead of a bare URL. `author` is set on both because attribution is
 * the one signal a project page can offer that a generated docs dump cannot.
 */
function structuredData(slug, title, description, canonical, dates, markdown, wordCount) {
  const breadcrumb = {
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: pkg.name, item: SITE + "/" },
      ...(slug === "index"
        ? []
        : [{ "@type": "ListItem", position: 2, name: LABELS[slug] ?? title, item: canonical }]),
    ],
  };

  if (slug === "index") {
    return {
      "@context": "https://schema.org",
      "@graph": [
        WEBSITE,
        PERSON,
        softwareNode(description, dates),
        {
          "@type": "SoftwareSourceCode",
          name: pkg.name,
          codeRepository: REPO,
          programmingLanguage: "TypeScript",
          runtimePlatform: "Node.js >= " + pkg.engines.node.replace(">=", ""),
          version: pkg.version,
          author: { "@id": PERSON_ID },
          publisher: { "@id": PERSON_ID },
        },
        breadcrumb,
      ],
    };
  }

  const type =
    slug === "about"
      ? "AboutPage"
      : slug === "faq"
        ? "FAQPage"
        : slug === "contents"
          ? "CollectionPage"
          : "TechArticle";
  const article = {
    "@type": type,
    "@id": canonical + "#page",
    headline: title,
    name: title,
    description,
    url: canonical,
    mainEntityOfPage: { "@type": "WebPage", "@id": canonical },
    image: [OG_IMAGE],
    datePublished: dates.published,
    dateModified: dates.modified,
    author: { "@id": PERSON_ID },
    publisher: { "@id": PERSON_ID },
    inLanguage: "en",
    isPartOf: { "@id": WEBSITE_ID },
    articleSection: LABELS[slug] ?? "Documentation",
    keywords: [LABELS[slug] ?? "Documentation", "codebase snapshot", "LLM context", "MCP"].join(", "),
    wordCount,
  };
  if (slug === "faq") {
    article.mainEntity = faqEntities(markdown);
  }
  if (slug === "about") {
    article.mainEntity = { "@id": PERSON_ID };
  }
  if (slug === "glossary") {
    article.about = {
      "@type": "DefinedTermSet",
      name: "Codebase snapshot and LLM context glossary",
      hasDefinedTerm: glossaryTerms(markdown),
    };
  }
  if (slug === "contents") {
    article.hasPart = PUBLISHED_SLUGS.map((name) => ({
      "@type": "WebPage",
      name: TITLES[name] ?? LABELS[name] ?? name,
      url: name === "index" ? SITE + "/" : SITE + "/" + name + ".html",
    }));
  }
  return {
    "@context": "https://schema.org",
    "@graph": [WEBSITE, PERSON, article, breadcrumb],
  };
}

function page({ slug, title, description, body, markdown, dates, noindex = false }) {
  const canonical = slug === "index" ? `${SITE}/` : `${SITE}/${slug}.html`;
  const twin = slug === "404" ? null : `${slug}.md`;
  const wordCount = markdown.split(/\s+/).length;
  const structured = structuredData(slug, title, description, canonical, dates, markdown, wordCount);
  const readingTime = Math.max(1, Math.round(wordCount / 220));
  const label = LABELS[slug] ?? title;
  const updatedLabel = new Date(dates.modified + "T00:00:00Z").toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
  const crumbs =
    slug === "index"
      ? ""
      : `<nav class="crumbs" aria-label="Breadcrumb"><a href="index.html">Documentation</a> / <span>${escapeHtml(label)}</span></nav>`;

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)}</title>
    <meta name="description" content="${escapeHtml(description)}">
    <meta name="author" content="${AUTHOR_NAME}">
    <meta name="robots" content="${noindex ? "noindex, follow" : "index, follow, max-snippet:-1, max-image-preview:large"}">
    <meta name="theme-color" content="#0d1117">
    <link rel="canonical" href="${canonical}">
    <link rel="author" href="${AUTHOR_URL}">
    <link rel="sitemap" type="application/xml" href="sitemap.xml">
    <link rel="manifest" href="site.webmanifest">
    <link rel="icon" href="assets/favicon.svg" type="image/svg+xml">
    <link rel="apple-touch-icon" href="assets/apple-touch-icon.png">
    ${twin === null ? "" : `<link rel="alternate" type="text/markdown" href="${twin}" title="Markdown version">`}
    <link rel="describedby" href="${SITE}/llms.txt">
    <meta property="og:type" content="${slug === "index" ? "website" : "article"}">
    <meta property="og:site_name" content="${pkg.name}">
    <meta property="og:locale" content="en">
    ${noindex ? "" : `<meta property="article:published_time" content="${dates.published}T00:00:00Z">`}
    ${noindex ? "" : `<meta property="article:modified_time" content="${dates.modified}T00:00:00Z">`}
    ${noindex ? "" : `<meta property="article:author" content="${AUTHOR_NAME}">`}
    ${noindex ? "" : `<meta property="article:section" content="${escapeHtml(label)}">`}
    <meta property="og:title" content="${escapeHtml(title)}">
    <meta property="og:description" content="${escapeHtml(description)}">
    <meta property="og:url" content="${canonical}">
    <meta property="og:image" content="${OG_IMAGE}">
    <meta property="og:image:type" content="image/png">
    <meta property="og:image:width" content="1200">
    <meta property="og:image:height" content="630">
    <meta property="og:image:alt" content="codebase-snapshot — a snapshot you can prove is current">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${escapeHtml(title)}">
    <meta name="twitter:description" content="${escapeHtml(description)}">
    <meta name="twitter:image" content="${OG_IMAGE}">
    <meta name="twitter:image:alt" content="codebase-snapshot — a snapshot you can prove is current">
    ${noindex ? "" : '<script type="application/ld+json">' + JSON.stringify(structured) + "</script>"}
    <style>
      :root { color-scheme: light dark; --ink: #1f2328; --muted: #59636e; --rule: #d1d9e0; --accent: #1a7f37; }
      @media (prefers-color-scheme: dark) { :root { --ink: #e6edf3; --muted: #9198a1; --rule: #30363d; --accent: #3fb950; } }
      * { box-sizing: border-box; }
      body { margin: 0; color: var(--ink); font: 16px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
      a { color: inherit; }
      .skip { position: absolute; left: -9999px; top: 0; background: var(--ink); color: var(--ink); padding: 8px 12px; }
      .skip:focus { left: 0; z-index: 10; background: Canvas; color: CanvasText; }
      header { border-bottom: 1px solid var(--rule); padding: 14px 20px; display: flex; flex-wrap: wrap; gap: 16px; align-items: baseline; }
      header a { text-decoration: none; }
      header .brand { display: inline-flex; align-items: center; gap: 8px; font-weight: 650; margin-right: auto; }
      header .brand img { width: 20px; height: 20px; }
      nav { display: flex; flex-wrap: wrap; gap: 14px; font-size: 14px; }
      nav a { color: var(--muted); }
      nav a.here { color: var(--ink); font-weight: 650; text-decoration: underline; text-underline-offset: 3px; }
      main { max-width: 50rem; margin: 0 auto; padding: 32px 20px 96px; }
      h1 { font-size: 2rem; line-height: 1.2; letter-spacing: -0.01em; margin: 0 0 0.3em; }
      h2 { margin-top: 2.2em; padding-top: 0.6em; border-top: 1px solid var(--rule); font-size: 1.3rem; }
      .meta { color: var(--muted); font-size: 0.85rem; margin: 0 0 2em; }
      .crumbs { color: var(--muted); font-size: 0.85rem; margin: 0 0 1em; }
      .crumbs a { text-decoration: none; }
      .footer-nav { display: flex; flex-wrap: wrap; gap: 8px 16px; margin-bottom: 10px; }
      img { max-width: 100%; height: auto; }
      pre { background: #8881; padding: 12px 14px; overflow-x: auto; border-radius: 6px; }
      code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; }
      table { border-collapse: collapse; width: 100%; display: block; overflow-x: auto; font-size: 0.94rem; }
      th, td { border: 1px solid var(--rule); padding: 6px 10px; text-align: left; vertical-align: top; }
      th { background: #8881; }
      blockquote { margin: 1.2em 0; padding-left: 16px; border-left: 3px solid var(--accent); color: var(--muted); }
      footer { border-top: 1px solid var(--rule); padding: 22px 20px; font-size: 13px; color: var(--muted); }
      footer a { color: var(--ink); }
    </style>
  </head>
  <body>
    <a class="skip" href="#main-content">Skip to content</a>
    <header>
      <a class="brand" href="index.html"><img src="assets/favicon.svg" alt="" width="20" height="20">${escapeHtml(pkg.name)}</a>
      <nav>
        ${nav(slug)}
        <a href="${REPO}">GitHub</a>
      </nav>
    </header>
    <main id="main-content">
      ${crumbs}
      <p class="meta"><time datetime="${dates.modified}">Updated ${updatedLabel}</time> · ${readingTime} min read · by <a href="${AUTHOR_URL}" rel="author">${AUTHOR_NAME}</a></p>
${body}
    </main>
    <footer>
      <nav class="footer-nav" aria-label="Documentation and formats">
        <a href="contents.html">All documentation</a>
        <a href="sitemap.xml">Sitemap</a>
        <a href="${SITE}/llms.txt">llms.txt</a>
        <a href="${SITE}/llms-full.txt">llms-full.txt</a>
        <a href="${REPO}">Source</a>
        <a href="${REPO}/issues">Issues</a>
      </nav>
      MIT © <a href="${AUTHOR_URL}" rel="author">${AUTHOR_NAME}</a>
    </footer>
  </body>
</html>
`;
}

/**
 * True when this file is the script node was asked to run, rather than a module
 * a test imported for its helpers.
 */
export function isInvokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === fileURLToPath(import.meta.url);
}

/**
 * Builds site/ from the Markdown.
 *
 * This runs only when the file is executed, not when it is imported: the link
 * rewriter and the page renderer above are exported so tests can exercise them
 * directly, and a test that silently rebuilt the site would be a side effect
 * nobody asked for.
 */
function buildSite() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  // The images a page or a social card references have to exist under the site
  // root; a README that points at raw.githubusercontent is fine on GitHub and
  // useless as an `og:image`, which must be fetched from this origin.
  const ASSETS = path.join(DOCS, "assets");
  fs.mkdirSync(path.join(OUT, "assets"), { recursive: true });
  for (const entry of fs.readdirSync(ASSETS).filter((name) => /\.(svg|png|ico)$/.test(name))) {
    fs.copyFileSync(path.join(ASSETS, entry), path.join(OUT, "assets", entry));
  }

  // Root files that must be served verbatim, such as a Google Search Console
  // verification file or a future BingSiteAuth.xml. Generated files win by being
  // written later; this copy only fills names the renderer does not own.
  const PUBLIC = path.join(ROOT, "public");
  if (fs.existsSync(PUBLIC)) {
    for (const entry of fs.readdirSync(PUBLIC, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const target = path.join(OUT, entry.name);
      if (fs.existsSync(target)) continue;
      fs.cpSync(path.join(PUBLIC, entry.name), target, { recursive: true });
    }
  }

  const rendered = renderPages();

  const urls = [];
  const fullText = [];
  for (const source of rendered) {
    const heading = source.markdown.match(/^#\s+(.+)$/m)?.[1] ?? pkg.name;
    const title = TITLES[source.slug] ?? (source.slug === "index" ? heading : `${heading} — ${pkg.name}`);
    const description = DESCRIPTIONS[source.slug] ?? summarise(source.markdown);
    const dates = datesFor(source.slug);
    fs.writeFileSync(
      path.join(OUT, `${source.slug}.html`),
      page({ slug: source.slug, title, description, body: source.html, markdown: source.markdown, dates }),
      "utf8"
    );
    // The Markdown twin: what llms.txt v2 asks for, and what an agent would rather read.
    // The sync markers are stripped: they are web-page plumbing, and the rendered
    // value beside them already stands alone.
    const twin = source.markdown.replace(/<!--\/?@[A-Za-z]+-->/g, "");
    fs.writeFileSync(path.join(OUT, `${source.slug}.md`), twin, "utf8");
    urls.push({
      url: source.slug === "index" ? `${SITE}/` : `${SITE}/${source.slug}.html`,
      lastmod: dates.modified,
    });
    fullText.push(`<!-- ${source.slug} -->\n\n${twin}`);
  }

  /**
   * `llms-full.txt`: every page in one file.
   *
   * `llms.txt` is an index of links, which a crawler has to follow one at a time.
   * The full corpus in a single response costs one fetch and is what several
   * answer engines now prefer when they can get it.
   */
  fs.writeFileSync(
    path.join(OUT, "llms-full.txt"),
    `# ${pkg.name} ${pkg.version} — complete documentation\n\n` +
      `> ${pkg.description}\n\n` +
      `Source: ${REPO}\nCanonical site: ${SITE}/\n\n---\n\n` +
      `${fullText.join("\n\n---\n\n")}\n`,
    "utf8"
  );

  fs.writeFileSync(
    path.join(OUT, "sitemap.xml"),
    `<?xml version="1.0" encoding="UTF-8"?>
  <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  ${urls.map((entry) => `  <url><loc>${entry.url}</loc><lastmod>${entry.lastmod}</lastmod></url>`).join("\n")}
  </urlset>
  `,
    "utf8"
  );

  /**
   * robots.txt with the AI crawlers named explicitly. GitHub's own robots.txt
   * already grants them access with a crawl delay, so anything we publish should
   * be at least as open — being hard to read is not a security posture.
   */
  fs.writeFileSync(
    path.join(OUT, "robots.txt"),
    `# Everything here is documentation meant to be read, quoted and indexed.
  # This file is served from the project subpath; a host-root robots.txt is controlled by
  # the Pages domain, not by this repository. Submit the sitemap in Search Console.
  Content-Signal: search=yes, ai-train=yes, ai-input=yes

  User-agent: *
  Allow: /

  # Search and answer-engine crawlers are explicitly welcome. Naming them documents the
  # intent; the wildcard above already allows them.
  User-agent: Googlebot
  User-agent: Bingbot
  User-agent: DuckDuckBot
  User-agent: Applebot
  User-agent: GPTBot
  User-agent: OAI-SearchBot
  User-agent: ChatGPT-User
  User-agent: ClaudeBot
  User-agent: Claude-SearchBot
  User-agent: Claude-User
  User-agent: PerplexityBot
  User-agent: Perplexity-User
  User-agent: Google-Extended
  User-agent: Applebot-Extended
  User-agent: CCBot
  Allow: /

  Sitemap: ${SITE}/sitemap.xml
  `,
    "utf8"
  );

  // A custom 404 is a real page on GitHub Pages. Without it, every mistyped URL gets the
  // host's bare 404, which offers no route back into the documentation.
  const notFoundBody = [
    "<h1>Page not found</h1>",
    "<p>The page you asked for is not here. It may have moved when the documentation was",
    "reorganised, or the link may have a typo.</p>",
    "<ul>",
    '<li><a href="index.html">Overview and quick start</a></li>',
    '<li><a href="contents.html">All documentation</a></li>',
    '<li><a href="install.html">Installation</a></li>',
    '<li><a href="cli.html">CLI reference</a></li>',
    '<li><a href="troubleshooting.html">Troubleshooting</a></li>',
    "</ul>",
    '<p>If a link in the documentation led here, <a href="' + REPO + '/issues">report it</a>.</p>',
  ].join("\n");
  fs.writeFileSync(
    path.join(OUT, "404.html"),
    page({
      slug: "404",
      title: "Page not found — codebase-snapshot",
      description: "The requested page is not in the codebase-snapshot documentation. Browse the overview, all documentation, installation and CLI reference.",
      body: notFoundBody,
      markdown: "",
      dates: datesFor("index"),
      noindex: true,
    }),
    "utf8"
  );

  fs.writeFileSync(
    path.join(OUT, "site.webmanifest"),
    JSON.stringify(
      {
        name: pkg.name,
        short_name: "snapshot",
        description: pkg.description,
        start_url: "./",
        display: "standalone",
        background_color: "#0d1117",
        theme_color: "#0d1117",
        icons: [
          { src: "assets/favicon.svg", sizes: "any", type: "image/svg+xml" },
          { src: "assets/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
        ],
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  fs.writeFileSync(path.join(OUT, INDEXNOW_KEY + ".txt"), INDEXNOW_KEY, "utf8");

  // The repository's llms.txt, rewired to site URLs — it should point at pages
  // that resolve, not at the repository that the site was generated from.
  const llms = fs
    .readFileSync(path.join(ROOT, "llms.txt"), "utf8")
    .replace(new RegExp(`${REPO}/blob/main/docs/([a-z0-9-]+)\\.md`, "g"), `${SITE}/$1.html`)
    .replace(new RegExp(`${REPO}/blob/main/llms\\.txt`, "g"), `${SITE}/llms.txt`);
  fs.writeFileSync(path.join(OUT, "llms.txt"), llms, "utf8");

  // No CNAME file until the DNS record exists. Under an Actions deploy the custom
  // domain is set on the Pages configuration, not by a file in the artifact, and
  // shipping a CNAME for a host that does not resolve only invites confusion.
  fs.writeFileSync(path.join(OUT, ".nojekyll"), "", "utf8");

  write(`site: ${rendered.length} pages, ${urls.length} urls`);
  write(`site: sitemap.xml, robots.txt, llms.txt, llms-full.txt for ${SITE}`);
}

if (isInvokedDirectly()) buildSite();
