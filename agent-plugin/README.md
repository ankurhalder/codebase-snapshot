# Change Guard plugin

A portable agent plugin for **codebase-snapshot**. It checks whether an edit is complete against
the repository's symbol graph: untouched consumers, candidate tests, affected routes, and a trust
stamp. When there is nothing to say, it says nothing.

## What is in the package

| Path | Purpose |
| :-- | :-- |
| `plugin.json` | Agent Plugins 1.0 manifest |
| `skills/change-guard/SKILL.md` | The policy the model reads when it needs the full answer |
| `hooks/hooks.json` | Claude Code hook: `PostToolUse` on `Edit` and `Write` |
| `com.github.copilot/hooks.json` | Copilot hook: `postToolUse` |
| `docs/guard.md` | Full documentation in the main repository |

## Install

The plugin calls a pinned CLI, so it works with any host that can run a command:

~~~bash
npx -y codebase-snapshot@0.22.0 --version
~~~

- **Claude Code:** install the plugin from this repository's marketplace, or copy
  `hooks/hooks.json` into your plugin and `skills/change-guard` into your skills directory.
- **Copilot / VS Code:** install as an Agent Plugins 1.0 plugin; the `com.github.copilot`
  directory carries the hook that the portable format does not standardize.
- **Codex:** copy the hook entry into `.codex/hooks.json` and the skill into
  `~/.agents/skills/change-guard`.
- **OpenCode / Grok Build:** use the skill and an explicit CLI call; add a host hook if your
  version supports one.

## Safety

- No network calls.
- No writes into the repository; session state stays in the host's temp or `.git`.
- Sensitive files stay excluded; the guard reuses the redaction engine.
- Hook mode is fail-open: a broken guard returns `{}` and never fails the agent's turn.

## Links

- Documentation: https://ankurhalder.github.io/codebase-snapshot/guard.html
- Repository: https://github.com/ankurhalder/codebase-snapshot
