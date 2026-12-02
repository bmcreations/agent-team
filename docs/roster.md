# Roster

`agent-team roster` prints the team in a shape another harness can load, so a Claude Code
session uses the members' models and rules while the harness runs them. Nothing goes through
dispatch.

```bash
agent-team roster --for claude [--project <dir>]   # Claude Code --agents JSON
agent-team roster --for text   [--project <dir>]   # routing text for the session's system prompt
```

`bin/agent-team-claude` puts both on a `claude` command line. Point a harness's claude binary
setting at it, and every session the harness starts gets the roster for its working directory.

## Where the roster comes from

The project's config (`.agent-team.json`, or `.claude/agent-team.json` from before 0.7) is
read over a user-level roster at `~/.config/agent-team/roster.json` (`$XDG_CONFIG_HOME` is
honoured, and `AGENT_TEAM_ROSTER` names another file). The user roster has the same schema as
a project config. Members every project shares go there.

- A project member replaces a user member of the same name whole. Its fields are not merged,
  so a project that redefines `reviewer` does not inherit a model it never chose.
- `deny_paths` from both are kept.
- Project `defaults` win.

Either file alone is enough. The merged roster goes through the same validation as a config.

## How members map

A member whose `agent` is `claude` becomes a Claude Code subagent named after the member.
Every other member appears only in the routing text, which tells the session to run it with
T3's `delegate_task` on that agent, model and effort, and to say so rather than run it
elsewhere if that provider is missing.

| Member field | Subagent (`--for claude`) | Routing text (`--for text`) |
|---|---|---|
| `model`, `effort` | `model`, `effort` | shown on the member's line |
| `title`, `charter` | `description`, and the prompt | shown on the member's line |
| `persona`, `skill`, `deliverable`, `output_path` | the prompt | |
| `isolation: "workspace"` | `isolation: "worktree"` | |
| `isolation: "read-only"` | `isolation: "worktree"`, without Edit, Write and NotebookEdit | |
| `isolation: "none"` | no worktree, without Edit, Write, NotebookEdit and Bash | |
| `distinct_from` | | a rule |
| `deny_paths` | a line in every prompt | a rule |

A read-only member keeps Bash so it can run `git diff` and tests, and the worktree keeps
anything those commands change out of the caller's checkout. Removing the editing tools alone
does not stop writes: a subagent without Write still wrote a file through Bash. A subagent's
own `permissionMode: "dontAsk"` and a `Bash(git log:*)` entry in `tools` both failed to stop
that write under a parent session that bypasses permissions.

The worktree is cut from the last commit, so a read-only member does not see the caller's
uncommitted changes.

### Not carried over

- `deny_paths` is text, not enforcement. Dispatch deleted denied files from each member's
  clone. A subagent's worktree has them, and the prompt tells it not to read them.
- `reports_to`: the session routes to every member itself.
- `advisor`, `allowed_tools`, `permission_mode` and fallback have no subagent equivalent.
- Members with `team`, and `claude-cloud` and `claude-session` members, run only through
  dispatch. The routing text lists them as not available.

## T3 Code

Add a second Claude provider instance whose binary is the wrapper, in
`~/.t3/userdata/settings.json`, and keep the default one as it is:

```json
"providerInstances": {
  "claudeAgent_agent_team": {
    "driver": "claudeAgent",
    "displayName": "Claude (agent-team)",
    "enabled": true,
    "config": { "binaryPath": "/path/to/agent-team/bin/agent-team-claude" }
  }
}
```

Threads started on that instance load the roster for their worktree. T3 passes its own
`--settings`, `--model` and `--permission-mode`. The wrapper only adds `--agents` and
`--append-system-prompt` ahead of them.

## When the roster is not loaded

The wrapper never stops claude from starting. If the roster cannot be read (no config, a
config that fails validation, no `node`), it runs claude with the harness's arguments
unchanged and appends the reason to `$XDG_STATE_HOME/agent-team/claude-wrapper.log`
(`~/.local/state/agent-team/claude-wrapper.log` by default). `AGENT_TEAM_CLAUDE_BIN` and
`AGENT_TEAM_NODE` choose the `claude` and `node` it runs.
