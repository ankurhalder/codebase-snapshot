# SEO and distribution checklist

Last updated for 0.22.4 (2026-12-05).

## Canonical surfaces

- Site: https://ankurhalder.github.io/codebase-snapshot/
- Sitemap: https://ankurhalder.github.io/codebase-snapshot/sitemap.xml
- Repo: https://github.com/ankurhalder/codebase-snapshot
- npm: https://www.npmjs.com/package/codebase-snapshot
- MCP registry: https://registry.modelcontextprotocol.io/v0/servers?search=codebase-snapshot

## Target queries

Head:
- codebase snapshot
- codebase-snapshot
- codebase snapshot for AI agents

Long tail:
- repo to LLM
- codebase to markdown
- codebase prompt
- MCP server for a codebase
- codebase context tools
- token-efficient codebase context

## Google Search Console

1. Verify the property `https://ankurhalder.github.io/codebase-snapshot/`.
2. Submit `sitemap.xml`.
3. URL Inspection → Request indexing for:
   - `/repo-to-llm.html`
   - `/codebase-to-markdown.html`
   - `/codebase-prompt.html`
   - `/codebase-context-tools.html`
4. Do not request indexing repeatedly. Once per URL unless the page materially changes.

## Bing Webmaster Tools

1. Verify the same property.
2. Submit the sitemap.
3. Request indexing for the same four URLs.
4. IndexNow is already triggered by the Pages deploy; Webmaster confirms coverage.

## Directory listings

Keep the existing listings; update them to point at the new pages as well as the repo:

- mcpservers.org
- Glama
- MCPRush
- mcpmarket
- M8ven

For each listing, use the query-first description:

> Codebase snapshot for AI agents: repo to LLM, codebase to Markdown, line-numbered context, and 7 MCP tools.

## Backlinks that are worth pursuing

- MCP/agent directories not already covered.
- Awesome lists for MCP, Claude, Codex, context engineering.
- A real comparison or benchmark post that cites the new pages.
- Community posts where the audience already works: Claude Code, Codex, OpenCode, Cursor, MCP.

Do not buy links. Do not mass-submit to low-quality directories.

## Measurement

Weekly:
- `npm run seo-rank -- --record`
- Search Console: impressions, CTR, average position, indexed pages.
- Bing Webmaster: same.

At day 7 and day 14:
- Are all four pages indexed?
- Do they get impressions for their target query?
- Did npm `codebase snapshot` move from #2 to #1, or is `create-codebase-snapshot` still the blocker?
- Did any directory link produce a referral?

## Do not

- Do not repeatedly search your own pages or click your own results.
- Do not create doorway pages for every query variant.
- Do not compare with competitors using unverified claims.
- Do not publish the same page under two URLs.

## Known blockers

- `create-codebase-snapshot` outranks the main package on npm for `codebase snapshot`. Fixing it means renaming/deprecating the scaffolder or changing how `npm create` resolves; that is a product decision, not an SEO patch.
- Search Console and Bing Webmaster need account access and verification.
- Directory submissions and backlinks need the relevant accounts or maintainers.
