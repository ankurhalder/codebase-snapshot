# Change Guard plugin

A portable agent plugin for **codebase-snapshot**. It checks whether an edit is complete against
the repository's symbol graph: untouched consumers, candidate tests, affected routes, and a trust
stamp. When there is nothing to say, it says nothing.

## What is in the package

| Path | Purpose |
| :-- | :-- |
| `plugin.json` | Portable Agent Plugins 1.0 manifest |
| `.claude-plugin/plugin.json` | Claude Code manifest |
| `.codex-plugin/plugin.json` | Codex manifest |
| `skills/change-guard/SKILL.md` | The policy the model reads when it needs the full answer |
| `hooks/hooks.json` | Claude Code hook: `PostToolUse` on `Edit` and `Write` |
| `com.github.copilot/hooks.json` | Copilot hook: `postToolUse` |

The catalogs live at the repository root: `.claude-plugin/marketplace.json`,
`.qoder-plugin/marketplace.json`, `.github/plugin/marketplace.json` and
`.agents/plugins/marketplace.json`. All of them point at this directory.

## Install

Pick your host. The plugin calls a pinned CLI, so Node.js 18+ and `npx` are the only
prerequisites.

| Host | Install |
| :-- | :-- |
| Claude Code | `/plugin marketplace add ankurhalder/codebase-snapshot` then `/plugin install codebase-snapshot-change-guard@codebase-snapshot` |
| Codex | `codex plugin marketplace add ankurhalder/codebase-snapshot` then `codex plugin add codebase-snapshot-change-guard@codebase-snapshot` |
| GitHub Copilot CLI | `copilot plugin install ankurhalder/codebase-snapshot:agent-plugin` |
| Devin CLI / Desktop | `devin plugins install ankurhalder/codebase-snapshot#agent-plugin` |
| Qoder | `qoder plugins marketplace add ankurhalder/codebase-snapshot` then `qoder plugins install codebase-snapshot-change-guard` |
| Grok Build | Install this Agent Plugins package from the repository in **Customize > Plugins** |
| Kiro | Add the repository as a **Power** from the Powers page |
| VS Code / Copilot app | Add the repository as a plugin marketplace, or install `agent-plugin` from source |

For hosts that read the portable registry, copy the skill once:

~~~powershell
New-Item -ItemType Directory -Force "$HOME\.agents\skills\change-guard" | Out-Null
Copy-Item ".\agent-plugin\skills\change-guard\SKILL.md" "$HOME\.agents\skills\change-guard\SKILL.md"
~~~

`~/.agents/skills` is read by OpenCode, Kilo, Codex, Devin and Grok Build. Cline uses
`~/.cline/skills`, Trae uses `~/.trae/skills`, Qoder uses `~/.qoder/skills`, and Qwen uses
`~/.qwen/skills`.

Claude Code and Qoder wire the `PostToolUse` hook; Copilot uses
`com.github.copilot/hooks/hooks.json`; Codex, Devin, Grok and Kiro load the skill and call the
guard when the policy says to. Confirm the pinned CLI resolves before installing:

~~~bash
npx -y codebase-snapshot@0.22.0 --version
~~~

## Safety

- No network calls.
- No writes into the repository; session state stays in the host's temp or `.git`.
- Sensitive files stay excluded; the guard reuses the redaction engine.
- Hook mode is fail-open: a broken guard returns `{}` and never fails the agent's turn.

## Links

- Documentation: https://ankurhalder.github.io/codebase-snapshot/guard.html
- Repository: https://github.com/ankurhalder/codebase-snapshot
