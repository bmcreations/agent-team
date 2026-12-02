# Roster

`agent-team roster` prints the team in a shape another harness can load, so a Claude Code
session uses the members' models and rules while the harness runs them. Nothing goes through
dispatch.

```bash
agent-team roster --for claude [--project <dir>]   # Claude Code --agents JSON
agent-team roster --for text   [--project <dir>]   # routing text for the session's system prompt
agent-team roster --for hook   [--project <dir>]   # the routing text as SessionStart hook output
```

`bin/agent-team-claude` puts the first two on a `claude` command line. Point a harness's claude
binary setting at it, and every session the harness starts gets the roster for its working
directory. A harness built on the Agent SDK, T3 Code among them, replaces the routing text with
its own, so it needs the hook as well (see [T3 Code](#t3-code)).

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
Every other member appears only in the routing text, which gives the session the T3
`delegate_task` call and a brief to start the task with (see
[Members on other providers](#members-on-other-providers)).

| Member field | Subagent (`--for claude`) | Routing text (`--for text`) |
|---|---|---|
| `model`, `effort` | `model`, `effort` | shown on the member's line; the `delegate_task` target for other providers |
| `title`, `charter` | `description`, and the prompt | shown on the member's line |
| `persona`, `skill`, `deliverable`, `output_path` | the prompt | the brief, for other providers |
| `isolation: "workspace"` | `isolation: "worktree"` | |
| `isolation: "read-only"` | `isolation: "worktree"`, without Edit, Write and NotebookEdit | |
| `isolation: "none"` | no worktree, without Edit, Write, NotebookEdit and Bash | a line on what it can read |
| `distinct_from` | | a rule |
| `deny_paths` | a line in every prompt | a rule |

### Model and effort

A `model` or `effort` passed on the Agent call replaces the member's. Each subagent's
description, and the routing text, tell the session to call members with neither, including
where other instructions say to set both on every Agent call. Check a member's transcript under
`~/.claude/projects/<project>/<session>/subagents/` to see the model and effort it ran on.

A read-only member keeps Bash so it can run `git diff` and tests, and the worktree keeps
anything those commands change out of the caller's checkout. Removing the editing tools alone
does not stop writes: a subagent without Write still wrote a file through Bash. A subagent's
own `permissionMode: "dontAsk"` and a `Bash(git log:*)` entry in `tools` both failed to stop
that write under a parent session that bypasses permissions.

Claude Code cuts a subagent's worktree from the repository's default branch, not from the
caller's commit, unless the `worktree.baseRef` setting is `"head"`
([worktrees](https://code.claude.com/docs/en/worktrees)). A WorktreeCreate hook replaces that
step and picks its own base. So the routing text tells the session to put its commit in the
prompt. The member's prompt tells it to run `git reset --keep <commit>` before anything else and
to name the commit it worked from. `--keep` stops rather than discard uncommitted changes.

The worktree has none of the caller's uncommitted or untracked files, as dispatch's clones did
not, so the routing text also tells the session to put any a member needs in its prompt.

A member with `isolation: "none"` can read a file by its path and nothing more. Claude Code
has no Glob or Grep tool, so it lists and searches through Bash, which this member does not
have. Give a search member `read-only`.

### Members on other providers

Each member on another agent gets two lines under its entry in the routing text:

- **Call**: the `target` and `isolation` to pass to `delegate_task`. The provider is T3's
  instance name, which is the agent's name except that `agy` runs on `antigravity`. Effort goes
  in the provider's own option: `reasoningEffort` on codex, `thought_level` on antigravity. T3
  rejects an option a provider does not have, so for any other provider the effort is written
  out for the session to place. `workspace` and `read-only` members get `worktree`; `none`
  members get `shared`, the caller's checkout.
- **Brief**: the member's charter, persona, skill, deliverable and `deny_paths` on one line. A
  `delegate_task` child sees only its task, so the routing text tells the session to start the
  task with it.

```text
- `red-team` (codex, gpt-6.2-astra, xhigh, read-only) — Red team: Reviews a change adversarially …
  - Call: `target` `{"providerInstanceId":"codex","model":"gpt-6.2-astra","options":{"reasoningEffort":"xhigh"}}`, `isolation` `worktree`
  - Brief: You are Red team, a member of this project's agent team. … Do not fix anything. …
```

T3 cannot remove a child's editing tools, so `read-only` and `none` are instructions in the
brief. A `read-only` member's edits stay in its own worktree. A `none` member works in the
caller's checkout, so nothing stops it from changing files there.

If the provider is not listed, or the run stops on a usage limit or quota, the routing text
tells the session to say so rather than run the member on another provider. `fallback` is not
carried over.

### Not carried over

- `deny_paths` is text, not enforcement. Dispatch deleted denied files from each member's
  clone. A subagent's worktree has them, and the prompt tells it not to read them.
- `reports_to`: the session routes to every member itself.
- `advisor`, `allowed_tools`, `permission_mode` and fallback have no subagent equivalent.
- Members with `team`, and `claude-cloud` and `claude-session` members, run only through
  dispatch. The routing text lists them as not available.

## T3 Code

T3 runs claude through the Agent SDK. The SDK's `initialize` request carries T3's own append
to the system prompt, and that replaces the wrapper's `--append-system-prompt`. The subagents
from `--agents` survive, because `initialize` sends none of its own. So the wrapper supplies the
members, and a SessionStart hook supplies the routing text.

Put the hook in a settings file, such as `~/.config/agent-team/t3-settings.json`:

```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [{ "type": "command", "command": "node /path/to/agent-team/bin/agent-team.js roster --for hook" }] }
    ]
  }
}
```

Then add a second Claude provider instance in `~/.t3/userdata/settings.json` whose binary is
the wrapper and whose launch arguments name that file. Keep the default instance as it is.

```json
"providerInstances": {
  "claudeAgent_agent_team": {
    "driver": "claudeAgent",
    "displayName": "Claude (agent-team)",
    "enabled": true,
    "config": {
      "binaryPath": "/path/to/agent-team/bin/agent-team-claude",
      "launchArgs": "--settings=~/.config/agent-team/t3-settings.json"
    }
  }
}
```

T3 reads a `--settings` launch argument (a file path, or inline JSON starting with `{`) and
merges it beneath its own settings, so the hook reaches claude. The same file can set
`"worktree": {"baseRef": "head"}` to have Claude Code cut members' worktrees from the thread's
commit, unless a WorktreeCreate hook creates them. Threads started on that
instance load the roster for their worktree, and the hook runs again when T3 resumes a thread.
A roster changed while a thread is open reaches it on the next start or resume, and the thread
keeps the earlier text as well.

## When the roster is not loaded

If the roster cannot be read (no config, a config that fails validation, no `node`), the
wrapper runs claude with the harness's arguments unchanged and appends the reason to
`$XDG_STATE_HOME/agent-team/claude-wrapper.log` (`~/.local/state/agent-team/claude-wrapper.log`
by default). The hook prints nothing in that case. `AGENT_TEAM_CLAUDE_BIN` and
`AGENT_TEAM_NODE` choose the `claude` and `node` the wrapper runs. It adds `~/.local/bin`,
`/opt/homebrew/bin` and `/usr/local/bin` to `PATH` for a harness started without them. If
claude is in none of those and not on `PATH`, nothing starts.
