# SEO and AI discovery roadmap

**Status:** active. The research baseline was refreshed on **2026-11-30** for **0.21.0**; the
previous 0.20.13 plan is superseded.

**Scope:** Google Search, AI Overviews and AI Mode, ChatGPT, Claude, Perplexity, Copilot, the MCP
registry and the documentation site.

This file lives outside docs and outside the npm package. It is the working strategy, not a
marketing page.

## Research synthesis

The short version: there is no special file or metadata switch that makes a developer tool rank in
AI answers. The durable levers are the old ones, applied with more discipline, plus an
agent-readable site.

### 1. Google's own guidance

Google's [Generative AI optimization guide](https://developers.google.com/search/docs/fundamentals/ai-optimization-guide)
names the things that matter: unique, non-commodity content with a first-hand point of view;
clear organisation and headings; high-quality images and video; page experience; reduced duplicate
content; and Search Console's Generative AI performance report. It explicitly says to ignore
"chunking" tricks, unnecessary AI text files such as llms.txt, and inauthentic mentions.

Google's [helpful content guidance](https://developers.google.com/search/docs/fundamentals/creating-helpful-content)
adds the questions we can actually test: original information, substantial coverage, clear sourcing,
author and site background, no easily verified factual errors, and a page someone would bookmark or
share.

Consequence: every claim page must have a named author, a date, primary sources, worked examples and
an honest limits section. Structured data helps machines parse the page; it does not replace the
content.

### 2. What earns AI citations

[What Drives AI Citations?](https://arxiv.org/abs/2610.15033) analysed 158,099 answers and 468,037
citations over two 90-day collections. Three findings change the plan:

- Pages whose **title and paragraphs match the question people ask** are cited more. FAQ blocks,
  structured data, summary boxes and page speed were effective only across websites, not between
  pages of one site.
- Retrieval explains far more variation than page properties: **32% versus 2.8%**. A page is cited
  when the engine's search retrieves it. Content acts mainly by matching the engine's sub-queries in
  meaning.
- Model knowledge and brand familiarity reorder results. A brand the model already knows is written
  into its searches even when a supporting page is weak.

Consequence: question-shaped H2s and direct 40-60 word answers matter more than another schema
block. Brand and entity consistency across GitHub, npm, the site and directories matters more than a
new landing page.

[From Citation Selection to Citation Absorption](https://arxiv.org/abs/2604.25707) adds the shape of
a high-influence page: longer, more structured, semantically aligned, and rich in extractable
evidence such as definitions, numerical facts, comparisons and procedural steps.

[AX is the New AEO](https://arxiv.org/abs/2609.34951) ran 37,927 agent journeys across 1,056
businesses. Only 7-10% of the finished answer came from training knowledge. Agent-ready businesses
had answers built from their own pages 78% of the time versus 56%, and were clearly recommended 1.9x
more often. The mechanism is simple: the agent can fetch and read the site.

### 3. What does not work, or is not worth the risk

- **Paid UGC placement networks.** [GEOHunter](https://arxiv.org/abs/2611.26564) measured one
  network at 466,357 placements; 4.5-20% of retrievable cited pages were attributable to it. It
  works, and it is corrosive. This project will not buy listicles or reviews.
- **Mass-generated AI pages.** [Synthetic Sources?](https://arxiv.org/abs/2605.23684) found about
  16% of cited sources across four engines showed evidence of AI generation. Google's scaled-content
  policy applies. Every new page here is written, tested and dated.
- **llms.txt as a ranking switch.** Adoption grew sharply in 2025-2026, but no major AI platform has
  confirmed that it reads the file, and Google says it is not required. Keep it as an agent-facing
  table of contents; do not count it as SEO.
- **Metadata-only changes.** The 32% versus 2.8% result is the warning: a perfect title tag on a
  page the retrieval engine never selects changes nothing.

### 4. Documentation-specific SEO

The [Read the Docs guide](https://docs.readthedocs.com/platform/latest/guides/technical-docs-seo-guide.html)
and [Redocly's documentation SEO guide](https://redocly.com/blog/seo-best-practices-documentation)
agree on the technical floor:

- pre-rendered HTML with real anchor links, not a client-side router;
- one descriptive title and summary per page;
- a canonical URL per page and a sitemap;
- no orphan pages: every page must be linked from a crawlable page;
- descriptive URLs, accurate headings and no low-content pages;
- image alt text and a readable page experience.

This site already satisfied most of that. The 0.21 audit found the gaps fixed below: missing
per-page titles for 13 reference pages, no dates, no custom 404, a thin documentation hub, and no
single page that links every doc.

## Baseline at 0.21.0

| Surface | State on 2026-11-30 |
| :-- | :-- |
| Docs site | 37 pages, 37 sitemap URLs, 96 heading anchors, 1,300+ internal links, all checks clean |
| Content | 36 documentation pages, including the new context guide, MCP guide, glossary, FAQ, About and a docs index |
| Structured data | WebSite, Person, SoftwareApplication, SoftwareSourceCode, TechArticle/FAQPage/AboutPage/CollectionPage, BreadcrumbList |
| Dates | datePublished and dateModified per page from git; per-URL lastmod in sitemap |
| Crawl files | robots.txt with Content-Signal and named AI crawlers, sitemap.xml, llms.txt, llms-full.txt, IndexNow key |
| npm | 0.21.0 published with provenance on 2026-11-30; PUBLISHED and every docs pin agree |
| GitHub | repository description and 20 topics; social preview uploaded manually |
| MCP registry | listed as `io.github.ankurhalder/codebase-snapshot` at 0.21.0; mcprush claimed 2026-12-02; mcpservers.org approved 2026-12-03 |
| Measurement | Google verification file deployed 2026-12-02; GSC property confirmation pending; no analytics; citation tracker delivered separately |

## What changed in this pass

### Technical

- Per-page titles and descriptions for every reference page, written query-first.
- Git-derived datePublished/dateModified and sitemap lastmod; a shallow checkout no longer stamps all
  pages with the deploy date.
- Article Open Graph tags, article:published_time, article:modified_time and article:section.
- A visible last-updated date and byline on every page.
- Visible breadcrumbs that match the BreadcrumbList schema.
- A WebSite + Person + SoftwareApplication entity graph with sameAs links, softwareVersion,
  downloadUrl, installUrl, featureList and release notes.
- TechArticle/FAQPage/AboutPage/CollectionPage nodes with author, publisher, mainEntityOfPage,
  wordCount and articleSection.
- FAQPage generated from the visible FAQ headings, not a hidden duplicate.
- DefinedTermSet generated from the visible glossary terms.
- A documentation index that links every page; every page links it in the header and footer.
- A custom 404 with noindex and routes back to the index, install, CLI and troubleshooting.
- A web manifest, a sitemap link, a robots meta directive with max-image-preview, and a sitemap
  lastmod audit.
- IndexNow key file and best-effort post-deploy ping. A failure cannot roll back a deploy.
- The site audit now fails on missing dates, missing author/publisher, an indexable 404, an
  incomplete contents page, a future lastmod, or missing required files.

### Content

- New: LLM codebase context (what it is, why dumps fail, four approaches, worked workflow).
- New: MCP server for a codebase (setup, seven tools, security, large-repo limits).
- New: glossary, FAQ, About and docs index.
- Expanded: snapshot_context, briefs, and the three comparison pages now answer
  "repomix/gitingest/code2prompt alternative" explicitly.
- Every comparison page says where the other tool is the better choice.

## Target query map

| Intent | Page | Primary phrasing |
| :-- | :-- | :-- |
| What is this? | index | codebase snapshot, LLM-ready snapshot |
| Install | install | install codebase snapshot, npx codebase-snapshot |
| Reference | cli, configuration, output | codebase-snapshot CLI, config, manifest |
| Give a model my repo | how-to-feed-a-repo-to-claude, llm-codebase-context | feed codebase to Claude, LLM codebase context |
| MCP | mcp, mcp-server-for-codebase, tools | MCP server for codebase, local codebase MCP |
| Token size | codebase-token-budget, budget | how many tokens is a codebase, fit repo in context |
| Freshness | stale-context-is-your-bug | stale LLM context, snapshot drift |
| Alternatives | vs-repomix, vs-gitingest, vs-code2prompt | repomix alternative, gitingest alternative |
| Trust | security-review, about, health | codebase snapshot security, verifiable context |
| Definitions | glossary, faq | codebase snapshot meaning, agent experience |

## Off-site actions still required

These need an account, the public release, or a human decision; they cannot be completed by editing
the repository.

1. **0.21.0 is published.** The source tag, GitHub release, npm `latest`, `create-codebase-snapshot`
   and the wiki/site pins all agree on 0.21.0.
2. **Google Search Console and Bing Webmaster Tools.** The Google proof file is live at
   https://ankurhalder.github.io/codebase-snapshot/google8409a966d643258c.html — click Verify in the
   URL-prefix property, submit /sitemap.xml, and request indexing for the home page, MCP guide, LLM
   context guide and the three comparisons. Then import the property into Bing Webmaster. The project
   Pages subpath means robots.txt at the host root is GitHub's; submit the sitemap explicitly.
3. **MCP directories.** The official registry, Glama, M8ven, mcprush and **mcpservers.org** are live.
   The mcpservers.org free submission was approved on 2026-12-03. **Smithery is no longer a viable
   target:** the service is now part of Arcade and its CLI auth endpoint returns 404. **PulseMCP**
   submissions are paused and it will import the official registry automatically. **mcp.so** is a
   $39 paid placement; skip it unless a dofollow paid link is explicitly wanted.
4. **GitHub metadata.** Keep the description keyword-first and the topic list current. The repository
   already has 20 topics; the recommended set is ai, chatgpt, claude, claude-code, cli, codebase,
   codebase-context, context-engineering, context-window, cursor, drift-detection, llm, llm-context,
   mcp, mcp-server, model-context-protocol, nodejs, repo-to-llm, secret-redaction, token-budget.
5. **Analytics.** Add a privacy-friendly counter only after a property exists; track referrals from
   chatgpt.com, perplexity.ai, claude.ai, gemini.google.com and copilot.microsoft.com with UTMs.
6. **Community placement.** awesome-mcp-servers, awesome-claude-code, awesome-cursor, a Show HN, a
   substantive dev.to or Reddit post, and one newsletter. No paid placement.
7. **A data study.** The ten-repository benchmark already exists; refresh it at 0.21.0 and publish
   the CSV and method. That is a citable asset, not a listicle.

## Measurement

Post-release probe on 2026-11-30, immediately after 0.21.0 reached npm: **#1 for "llm codebase"**,
**#2 for "codebase snapshot"** (the scaffold package is #1 for that phrase), #12 for "codebase prompt";
GitHub search #5 for "codebase-snapshot" and #7 for "codebase snapshot". These are point-in-time
ranks, not a promise; the weekly job records the trend.

- Indexed pages and impressions in Search Console; Bing Webmaster.
- Top-10 positions for the target map, checked monthly.
- 50-prompt citation tracker across ChatGPT, Gemini, Perplexity, Claude and Copilot; three runs
  each; mention, citation URL, position, sentiment; share of voice against repomix and gitingest.
- AI referral sessions after analytics exists.
- GitHub stars/forks, npm weekly downloads, MCP registry and directory listings.
- Quarterly closed-book brand check: ask each model what codebase-snapshot is without web access.

A single run is noise. Report distributions and confidence intervals, not one screenshot.

## Do not

- Buy listicles, reviews, UGC placements or guaranteed inclusion.
- Mass-generate pages or fake statistics.
- Treat llms.txt as a Google ranking factor.
- Block AI crawlers while trying to be discovered by them.
- Add structured data for ratings or reviews the project does not have.
- Publish a page without a date, an author, a testable claim and a limits section.

## Primary sources

- Google: [Generative AI optimization](https://developers.google.com/search/docs/fundamentals/ai-optimization-guide),
  [helpful content](https://developers.google.com/search/docs/fundamentals/creating-helpful-content),
  [Article structured data](https://developers.google.com/search/docs/appearance/structured-data/article),
  [SoftwareApplication](https://developers.google.com/search/docs/appearance/structured-data/software-app),
  [byline dates](https://developers.google.com/search/docs/appearance/publication-dates),
  [sitemaps](https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap)
- Documentation: [Read the Docs SEO guide](https://docs.readthedocs.com/platform/latest/guides/technical-docs-seo-guide.html),
  [Redocly documentation SEO](https://redocly.com/blog/seo-best-practices-documentation)
- Research: [What Drives AI Citations?](https://arxiv.org/abs/2610.15033),
  [Citation Absorption](https://arxiv.org/abs/2604.25707),
  [AX is the New AEO](https://arxiv.org/abs/2609.34951),
  [GEOHunter](https://arxiv.org/abs/2611.26564),
  [Synthetic Sources?](https://arxiv.org/abs/2605.23684)
- Crawlers: [OpenAI bots](https://developers.openai.com/api/docs/bots),
  [Anthropic crawlers](https://support.claude.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler),
  [Perplexity crawlers](https://docs.perplexity.ai/docs/resources/perplexity-crawlers),
  [IndexNow](https://www.indexnow.org/documentation)
- MCP: [Registry quickstart](https://modelcontextprotocol.io/registry/quickstart),
  [registry server.json](https://github.com/modelcontextprotocol/registry)
