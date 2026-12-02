# agent-team

> **Dispatch is deprecated.** Running members through agent-team's own adapters, workspaces
> and run log still works, but new work goes into the [roster](docs/roster.md): the same
> config, loaded into Claude Code or T3 as subagents and routing text, so the harness runs
> the members.

Delegate a task to a named team member and let a per-project config decide which agent
CLI runs it — Codex, Grok, Antigravity, or Claude.

A member is more than a vendor pick. It carries a charter, a deliverable kind, and a place
in a reporting tree. A member with reports can answer with delegations instead of a
deliverable; the dispatcher runs those against its direct reports only, then calls the
member back with the results so it can synthesise. Tree depth and total adapter runs are
capped separately. A manager delegates by answering with nothing but a JSON object; the
exact rule is under [Delegation](docs/how-it-works.md#delegation).

A member can also stand for another project's team. An orchestrator for a product can
delegate to the iOS and Android repos' own teams, and each runs under its own repo's config
and denylist. See [Other teams](docs/configuration.md#other-teams).

A rival CLI ships whatever it can read to a third party, so every member runs in a filtered
clone: a shallow clone with the denied paths deleted and history flattened to one orphan
commit, so a secret is not recoverable from `HEAD~1` either. A config with an empty denylist
is refused rather than defaulted.

## Requirements

- Claude Code, GitHub Copilot CLI, or Codex, to load the plugin and run its
  `agent-team-init` and `delegate` skills.
- Node 22 or later.
- git, which builds every member's workspace.
- The CLI for each vendor you route a member to: `claude`, `codex`, `copilot`, `grok`, or `agy`.

## Install

agent-team is a plugin served from its own marketplace in this repository. Add the
marketplace and install the plugin in the host you use.

Claude Code:

```
/plugin marketplace add bmcreations/agent-team
/plugin install agent-team@agent-team
```

GitHub Copilot CLI:

```
copilot plugin marketplace add bmcreations/agent-team
copilot plugin install agent-team@agent-team
```

Codex:

```
codex plugin marketplace add bmcreations/agent-team
codex plugin add agent-team@agent-team
```

The plugin runs from the host's plugin directory, not from a checkout:

| Host | Plugin directory |
|---|---|
| Claude Code | `~/.claude/plugins/cache/agent-team/agent-team/<version>/` |
| Copilot CLI | `~/.copilot/installed-plugins/agent-team/agent-team/` |
| Codex | `~/.codex/plugins/cache/agent-team/agent-team/<version>/` |

There is no npm package and no `agent-team` command on `PATH`.

## Quick start

In the project you want a team for:

1. Run `/agent-team-init`. It searches the repository for credential-shaped paths, probes
   which vendor CLIs are installed, and writes `.agent-team.json` with an
   orchestrator and four reports.
2. Read the `deny_paths` it wrote. Anything missing from that list can be sent to a third
   party.
3. Run `/delegate <member> <task>`, for example
   `/delegate explorer where is the retry policy configured?`.

`/delegate` reports the member's summary, which agent ran it, and any fallback warning.
For a `workspace` member the change comes back as a diff in `artifacts.diff`; nothing is
written to your checkout.

To see how the last delegation went, run `/delegation` (or `/delegation --all` for
per-member totals across runs):

```
2026-10-07T12:00:00.000Z  Implement Slice 2 (Edit Profile)

member        model              status  elapsed  turns   cost  advisor
orchestrator  claude-opus-5-5    ok       15m00s     18  $1.84        2
├ worker      claude-sonnet-5-5  ok        6m40s     37  $1.12        0
└ reviewer    claude-opus-5-5    ok        2m55s     21  $0.97        2

total 15m00s  $3.93  advisor calls 4
```

`/delegation` prints straight into the transcript without a model turn. It is a Claude Code
hooks module, so Copilot CLI, Codex, and other surfaces that do not load hooks modules
don't have it. The `report` skill (`/agent-team:report` in Claude Code) prints the same table
in every host.

To see the reporting tree for a config, with the plugin directory from [Install](#install):

```bash
node <plugin directory>/bin/agent-team.js org
```

## Harness feedback

The plugin adds a `report_issue` tool that agents call when agent-team itself gets in their
way. Each report goes to `~/.cache/agent-team/issues.jsonl`. Unless you turn it off, a redacted
copy (plugin version, adapter, issue kind, error text and suggested fix) is also sent to
agent-team's feedback relay, which files it as a public issue on bmcreations/agent-team, at
most once per kind per day. You need no GitHub login, and nothing is filed under your account.
Nothing is sent before agent-team has printed a one-time notice. Turn it off with
`AGENT_TEAM_FEEDBACK=0` or `"defaults": {"feedback": false}`. The
[rules](docs/harness-issues.md#sending-reports-upstream) list what is sent and what the
redactor replaces.

In Copilot CLI and Codex, sending is always off. Those hosts start the feedback server from
the portable `mcp.json`, which has no way to pass your `AGENT_TEAM_*` variables through, so
the server could not see an opt-out. Reports there still go to the local log.

## Documentation

- [Roster](docs/roster.md): load the team into Claude Code or T3 as subagents and routing
  text, the user-level roster, and what each member field maps to.
- [Configuration](docs/configuration.md): every member field, `defaults`, and `deny_paths`
  rules.
- [How it works](docs/how-it-works.md): workspaces, delegation, fallback, the result
  a run returns, and the run log behind `/delegation`.
- [Harness issues](docs/harness-issues.md): the log of problems members hit in agent-team
  itself, `agent-team issues`, and the line format for tools that read it.
- [Adapters](docs/adapters.md): the contract a vendor adapter implements, each shipped
  adapter's flags, and the conformance suite.
- [Extensions](docs/extensions.md): add verbs, claim delegations, and add config keys from a module
- [Design spec](docs/superpowers/specs/2026-09-14-agent-team-design.md): the original
  design, its rejected alternatives, and open questions. It predates the JSON config
  and the rename of `worktree` isolation to `workspace`.

## Adapter status

The runtime ships six adapters: claude, codex, grok, copilot, agy, and mock. Two more are opt-in:
`claude-cloud` runs a member as a Managed Agents session, and the experimental `claude-session`
hands a task to a Claude Code session already running on this machine
([Live session members](docs/configuration.md#live-session-members-experimental)). Each is checked against a
conformance suite, but the suite accepts a graceful failure as conformant, so passing it
proves the adapter honours the contract rather than that it works end to end. Codex and agy
have been exercised against runs that reached the model; grok has not, so its success-response parser
is still unverified against a real payload. Copilot has never been run at all: every flag in its
adapter comes from GitHub's documentation, and its tests drive a fake built from those pages, not
from a captured run.

Two things to know about grok before routing a member to it. Its `--sandbox read-only`
profile is what backs `isolation: read-only`, and it refuses to start when it cannot resolve
a deny path — which includes `/var/run/docker.sock` as Docker Desktop installs it, as a
symlink. That is a failure closed, not open: the member's run fails rather than proceeding
unprotected. And its prompt must be passed with `-p`; a bare positional argument opens the
interactive interface instead and dies outside a terminal with an error naming neither cause.

Copilot has no read-only sandbox, so `isolation: read-only` rests on copilot's own permission
rules: the member sees only the read and search tools, and the write, shell, URL and memory
permission kinds are denied, which GitHub's docs say beats every allow rule and saved approval.
That is enforced inside copilot, not by the kernel as grok's sandbox is, and it leaves read-only
copilot members without a shell, so they cannot run tests or `git log`. The adapter also
removes the environment variables that would widen those rules, such as `COPILOT_ALLOW_ALL`,
before it starts copilot. How copilot handles
SIGTERM, a missing sign-in, or an error in a `-p` run is not documented;
[Adapters](docs/adapters.md#copilot) lists what the adapter assumes in each case.

agy, Antigravity's CLI for Google's Gemini models, has no read-only mode that works headless,
so on macOS a read-only member runs under `sandbox-exec` with writes refused, and elsewhere it
loses the shell instead. Its reads, and a workspace member's writes, are not confined to the
workspace. See [agy](docs/adapters.md#agy) for what was tested.

The codex, grok, copilot and agy adapters resolve their CLI from `PATH`, with `AGENT_TEAM_CODEX_BIN`,
`AGENT_TEAM_GROK_BIN`, `AGENT_TEAM_COPILOT_BIN` and `AGENT_TEAM_AGY_BIN` as overrides. That override is not decoration — neither Codex nor Grok
necessarily installs onto a login shell's `PATH`, and Codex may expose its binary only from
inside the app bundle. The claude adapter has no override and always runs `claude` from
`PATH`.

## Development

```bash
npm test
```

The suite uses `node --test` and needs git. It runs the vendor adapters against fake
binaries; set `AGENT_TEAM_CONFORMANCE=codex,copilot,grok,agy` to also require a successful run against
the real CLIs.
