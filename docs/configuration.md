# Configuration

agent-team reads one file per project: `.agent-team.json`. `/agent-team-init` writes a
starter version. `src/config.js` validates it every time a member is dispatched and refuses the
whole file on the first error, naming the member and field.

Projects set up before 0.7 have the config at `.claude/agent-team.json`. That path is still read
when `.agent-team.json` is absent, for local projects and for teams named by GitHub repository.
Having both is an error, so move the file with `git mv .claude/agent-team.json .agent-team.json`.

```json
{
  "members": {
    "orchestrator": {
      "agent": "claude", "model": "claude-opus-5-5", "effort": "high",
      "charter": "Break an objective into scoped tasks for your reports, then combine their results into one decision. Does not implement.",
      "isolation": "read-only", "deliverable": "decision"
    },
    "worker": {
      "agent": "claude", "model": "sonnet", "reports_to": "orchestrator",
      "charter": "Make one scoped change and run the narrowest check that proves it.",
      "isolation": "workspace", "deliverable": "diff"
    },
    "reviewer": {
      "agent": "codex", "reports_to": "orchestrator",
      "isolation": "read-only", "deliverable": "review",
      "distinct_from": ["worker"]
    }
  },
  "deny_paths": ["**/.env*", "*.pem", "credentials/"],
  "defaults": { "on_unavailable": "claude", "max_depth": 1, "max_delegations": 12 }
}
```

## Which config a worktree uses

A clean, tracked config follows changes to the same path on the default branch if its bytes
still match the merge base. agent-team checks the local `origin/HEAD` ref first, then
`origin/main`, then `origin/master`. It reads the whole config from that commit, including
`members` and `deny_paths`. This lookup never fetches or writes to your checkout.

A branch-specific change, a staged or unstaged edit, or an untracked config takes precedence.
If Git cannot resolve the ref, merge base, or file, agent-team uses the working tree.
To always use the checkout, set `defaults.config_source` to `"working_tree"` in the local file
or set `AGENT_TEAM_CONFIG_SOURCE=working_tree` for the command.

Dispatch results and `vendors --json` include `config_source`. Its `kind` is `working_tree` or
`base_branch`, its `path` is relative to the project, and `base_branch` includes the ref.
The text form of `vendors` shows the source too. Loading a base-branch config prints its ref
and path on stderr.

## Changing members after init

`/agent-team-init` stops if a config exists. Run `/agent-team-update` instead: it shows which
vendor CLIs start and which members won't run as configured, then applies the changes you agree
to. It runs these commands, which also work from a shell, with `<plugin-root>` being the plugin install directory listed in the README for your host:

```bash
node "<plugin-root>/bin/agent-team.js" vendors [--json]
node "<plugin-root>/bin/agent-team.js" member add security --agent codex --reports-to orchestrator \
  --isolation read-only --deliverable review --charter "Review each diff for security issues."
node "<plugin-root>/bin/agent-team.js" member set reviewer --agent grok --unset model
node "<plugin-root>/bin/agent-team.js" member remove security
```

`vendors` runs the `probe` of every adapter in `adapters/` except `mock`. "binary found" means
the CLI starts, not that it is logged in. `claude-cloud` and `claude-session` are probed only
when a member uses them. For each member whose agent fails its probe, `vendors` prints what
dispatch will do: run it on `defaults.on_unavailable`, or refuse it. It also lists members that
end up on the same agent as a member in their [`distinct_from`](#distinct_from), and so are
refused in a dispatch where that member ran first.

`member` edits one entry under `members`. Field flags are the member keys with `-` for `_`
(`--reports-to`, `--output-path`). `--allowed-tools` and `--distinct-from` take one entry per
flag, and `set` replaces the whole list. `set --unset <field>` deletes a field. `remove` refuses
while another member reports to that member or names it in `distinct_from`.

Each write validates the whole result the way dispatch loads it, including keys from extensions
loaded through `AGENT_TEAM_EXTENSIONS`. If validation fails, the command prints the error, exits 1
and leaves the file byte-for-byte unchanged. A write edits the working-tree file, including
the pre-0.7 path, and rewrites it as 2-space JSON. No command edits `deny_paths`, `defaults` or
`cloud_allow_denied`, or the `team`, `ref` and `member` keys of a member that points at
[another team](#other-teams).

## `members`

Required. An object keyed by member name. A name must start with a letter or digit, contain
only letters, digits, `_` or `-`, and be at most 64 characters, because it becomes part of a
directory name and a git branch name.

| Field | Required | Default | What it does |
|---|---|---|---|
| `agent` | yes | | Which adapter runs the member: `claude`, `codex`, `grok`, `agy`, or `mock`. Any name with an executable in `adapters/` works. |
| `isolation` | no | `read-only` | What the member can see and change. See [Isolation](#isolation). |
| `deliverable` | no | depends on `isolation` | One of `diff`, `review`, `document`, `decision`. Told to the member in its brief. Defaults to `document` for `none`, `review` for `read-only`, `diff` for `workspace`. |
| `charter` | no | | What the member is for. Sent as the brief's `# Your charter` section. |
| `persona` | no | | How the member works. Sent as the brief's `# How you work` section. |
| `title` | no | the member name | Display name passed in the brief. |
| `skill` | no | | Name of a skill in this plugin's `skills/` directory. Its `SKILL.md` is inlined into the brief. |
| `output_path` | no | | A path, relative to the workspace, for the member to write its deliverable to. Absolute paths and `.` or `..` segments are refused. |
| `reports_to` | no | | The member this one reports to. Builds the [reporting tree](how-it-works.md#delegation). Unknown managers and cycles are refused at load. |
| `distinct_from` | no | | Array of member names this member must not share an agent with. See [`distinct_from`](#distinct_from). |
| `model` | no | the CLI's default | Passed to the CLI as written. An alias like `sonnet` follows the CLI's own resolution; a full model ID pins it. Dropped if `on_unavailable` moves the member to another vendor's agent. See [`fallback`](#fallback). |
| `effort` | no | the CLI's default | Reasoning effort, passed to the CLI as written. See [Effort](#effort). Dropped with `model`. |
| `fallback` | no | | `{ "model": ..., "effort": ... }` used in place of `model` and `effort` when `on_unavailable` swaps the agent. See [`fallback`](#fallback). |
| `advisor` | no | local claude inherits the user's `advisorModel` | Claude model to consult. See [Advisor](#advisor). |
| `permission_mode` | no | `auto` | Claude only, and only on `workspace` members. See [Permission mode](#permission_mode). |
| `allowed_tools` | no | none | Claude only. Permission rules added for this member, such as `"Bash(npm test:*)"`. See [Permission mode](#permission_mode). |

A member can instead stand for another project's team. See [Other teams](#other-teams).

The loader checks the type of `model`, `effort`, `advisor`, `permission_mode`,
`fallback.model` and `fallback.effort` (a non-empty string), not whether the value exists. A
bad value fails on the member's first run, not at load, and a bad `fallback` value only on a run
that falls back. `fallback` must be an object, and a key other than `model` or `effort` inside it
is refused.

### Isolation

| Value | What the member gets | Can it write? |
|---|---|---|
| `none` | An empty temporary directory. No repository at all. | Yes, to the scratch directory. |
| `read-only` | A filtered clone of the repository. | No. The adapter runs the CLI in its read-only mode. |
| `workspace` | A filtered clone on its own branch. | Yes. Changes come back as a diff. |

`read-only` and `workspace` build the same filtered clone. The difference is the `read_only`
flag in the brief, which each adapter turns into its CLI's sandbox or permission setting (see
[Adapters](adapters.md)). Nothing is ever written back to your checkout. How the clone is built
is in [How it works](how-it-works.md#workspaces).

`worktree` is not a valid value. It was renamed to `workspace` before this config shape shipped.

### `distinct_from`

`distinct_from` compares agents, not members. A reviewer with `"distinct_from": ["worker"]` is
refused if it would run on the same agent the worker ran on, including when `on_unavailable`
fell the reviewer back to that agent. The check runs after fallback, against members already
resolved earlier in the same dispatch.

That timing is why two members on the same agent in a manager/report pair should not name each
other. The dispatcher records the manager's agent before its reports run, so a report with
`distinct_from: ["<its manager>"]` on the same agent is refused every time it is delegated to.

The value must be an array. `"distinct_from": "worker"` is refused with a suggestion, and a name
that is not a configured member is refused rather than ignored.

### Effort

`effort` levels are the vendor's, not this config's:

| agent | flag | levels |
|---|---|---|
| claude | `--effort` | low, medium, high, xhigh, max |
| grok | `--reasoning-effort` | none, minimal, low, medium, high, xhigh, max, or a per-model menu id |
| codex | `-c model_reasoning_effort=<level>` | unverified against a real codex run |
| agy | `--effort` | low, medium, high, xhigh, with `model` set to `gemini-4-hydrogen`. Each id `agy models` lists already ends in a level, so leave `effort` unset with one; see [agy](adapters.md#agy) |

A model may accept only part of its vendor's range.

### Advisor

On the local `claude` adapter, `advisor` sets Claude Code's `advisorModel` for this member's run, through
`--settings '{"advisorModel":"<value>"}'`. Without it, a claude member inherits whatever the
user's `~/.claude/settings.json` sets. `fable`, `opus` and `sonnet` are values Claude Code
accepts. A claude member with `advisor` set also gets an `# Advisor` section in its brief,
just before the task, telling it to call the advisor before its first edit and again before its
final answer.

Claude Code skips the advisor, without failing the run, when it is less capable than the
member's model, when the account does not have the feature, or on a third-party provider. It
also skips it for a model missing from the installed CLI's model catalog: Claude Code 2.1.285
skips it for `claude-haiku-5-5`, and 2.1.294 runs it.

For a non-Claude member, setting `advisor` asks the dispatcher to run `claude --model <advisor>`
before the member starts and after it returns an answer. The first call reads the brief and
adds advice under `# Advisor`. The second reads the member's brief and answer. With Codex it
also sees the last 16,000 characters of the JSON event stream. With agy and other adapters it
has only the brief and answer. Both calls are text-only, with tools disabled.

If the advisor flags blocking problems, the dispatcher appends them to the brief and runs
the member once more in the same workspace. That run counts toward `max_delegations`. The
second answer is final. If a consultation fails, the member's run continues
and `usage.advisor_skipped` records the stage and reason. Omitting `advisor` skips both calls.

### `fallback`

A member's `model` and `effort` are written for its own agent. When `on_unavailable` swaps it
for another vendor's agent, both are dropped: claude run with a codex model such as
`gpt-6.1-terra` fails as an unknown model. The fallback agent runs its own default model and
effort unless the member sets `fallback`:

```json
"explorer": {
  "agent": "codex", "model": "gpt-6.1-terra", "effort": "low",
  "fallback": { "model": "sonnet", "effort": "medium" }
}
```

Both keys are optional, and a key left out gets the fallback agent's default. Between claude's
own adapters (`claude`, `claude-cloud`, `claude-session`), which take the same model names,
`model` and `effort` carry over, and `fallback` replaces only the keys it sets. `fallback` is only
read after a swap, and its values go to whichever agent `on_unavailable` names. `advisor` is not
part of it. The member keeps its advisor and the resolved agent determines how it is consulted.

The run's `warning` names the model that ran:
`agent "codex" unavailable; fell back to "claude" with model "sonnet"`, or
`with its default model` when `fallback.model` is unset.

### `permission_mode`

Sets `--permission-mode` for a claude member with `isolation: "workspace"`. It defaults to
`auto`, because headless `claude -p` refuses every tool call that would prompt, and a member with
no mode cannot edit its clone. `acceptEdits` allows file edits but no shell commands.

The loader refuses `permission_mode` on `read-only` and `none` members, which always run in
`dontAsk` without the Edit, Write and NotebookEdit tools, so a Bash command that would change
something is refused unless your own allowlist names it. They do not run in `plan`: plan mode let
Bash writes through, and read-only managers took it as a reason to wait for approval instead of
delegating.

That also refuses a read-only reviewer's `npm test` or `node` in its clone. To allow one, list
its permission rule in the member's `allowed_tools`, which the claude adapter passes as
`--allowedTools`:

```json
"reviewer": { "agent": "claude", "isolation": "read-only", "allowed_tools": ["Bash(npm test:*)"] }
```

The rules add to your own allowlist and do not change the mode. The loader refuses an editing
tool (`Edit`, `Write`, `NotebookEdit`) in a read-only member's list, and `allowed_tools` on a
`none` member, which has no clone to run in. It also refuses a rule that allows every Bash
command (`Bash`, `Bash(*)`) on a read-only member. Codex, grok and agy members ignore it.

Another team's config is trusted the same way as its `permission_mode`: a team you delegate to
can widen its own read-only members' commands, and those commands run on this machine. Delegate
only to teams whose config you would run yourself.

If claude refuses any of a workspace member's tool calls, the run reports
`status: "failed"` with the refused tools in `permission_denials`, and the workspace is kept.

### Other teams

A member with `team` in place of `agent` stands for another project's agent-team. Delegating
to it dispatches that project's entry member, with the task the manager wrote:

```json
{
  "members": {
    "orchestrator": {
      "agent": "claude", "model": "claude-opus-5-5",
      "isolation": "read-only", "deliverable": "decision"
    },
    "ios": {
      "team": "code-ios-app", "reports_to": "orchestrator",
      "charter": "Owns the iOS app."
    },
    "android": {
      "team": "code-android-app", "member": "orchestrator", "reports_to": "orchestrator",
      "charter": "Owns the Android app."
    }
  },
  "deny_paths": ["**/.env*"]
}
```

| Field | Required | What it does |
|---|---|---|
| `team` | yes | The other project's directory: absolute, under `~/`, or relative to this project. Or a GitHub repository, `github:owner/repo` or its URL, for a team with no checkout here; see [Cloud members](#cloud-members). |
| `ref` | no | The branch the team starts from, without the remote, e.g. `main`. A GitHub team runs it; it defaults to the repository's default branch. A local team entered under `agent-team serve` snapshots its members from that branch's head on `origin`, fetched once per run, instead of from whatever the checkout has. If the fetch fails, it uses the checkout. |
| `member` | no | The member to enter that team through. Defaults to that team's only top-level member; a team with more than one is refused until you set it. |
| `reports_to` | no | As for any member. |
| `charter`, `title` | no | Shown to this member's manager. The manager's brief lists each report's charter and says which reports are other teams. |

Everything about how the other team runs comes from its own `.agent-team.json`: its
members, its `deny_paths`, and its `max_depth`. Fields such as `agent` or `isolation` on a
`team` member are refused. A `team` member cannot have reports of its own; add them to the
other team instead. `distinct_from` cannot name a `team` member, since it compares agents and
a `team` member runs none here.

From a linked worktree, a relative `team` path that does not lead to a config is retried from
the main checkout, since sibling repositories usually sit next to the main checkout and not
next to its worktrees. The other team's config is read when the member is first delegated to,
so a missing one fails that dispatch, not `agent-team org`. How the runs nest and what they
spend is under [Other teams](how-it-works.md#other-teams).

### Cloud members

A member with `"agent": "claude-cloud"` runs as a [Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview) session
on Anthropic's infrastructure instead of a local CLI. The session clones this project's GitHub
`origin` at the current branch. Nothing local is sent: uncommitted changes and unpushed
commits are invisible to it.

```json
"scout": { "agent": "claude-cloud", "model": "sonnet", "reports_to": "orchestrator" }
```

It needs two environment variables. Without either, the probe fails and `on_unavailable`
applies, so the member runs locally instead, on the same `model` and `effort`.

| Variable | What it is |
|---|---|
| `ANTHROPIC_API_KEY` | An API key with Managed Agents access. Sessions are billed to it, separately from a Claude subscription. |
| `ANTHROPIC_WORKSPACE_ID` | The workspace to use, sent as `anthropic-workspace-id`. Required when the key isn't scoped to a single workspace; the API rejects every request without it. |
| `AGENT_TEAM_GITHUB_TOKEN` | A fine-grained GitHub token scoped to the repositories cloud members run on, with Contents read access for `read-only` members and read and write for `workspace` ones. The session uses it to clone and push. Your `gh` login is never sent. |

The dispatcher refuses a cloud run when:

- the current branch is not on `origin`, or `origin` has a different commit than local `HEAD`,
  since the session would work on code the manager has not seen;
- `deny_paths` matches any file in `origin`'s copy of the branch. A local member never sees a
  denied file because it is removed from the workspace; a cloud clone cannot be filtered.
  Setting `"cloud_allow_denied": true` on the member sends the clone anyway and prints a
  warning naming the files on every run.

`isolation` maps as follows:

| `isolation` | In the session |
|---|---|
| `read-only` | Read, glob and grep tools only. |
| `workspace` | Shell and file-editing tools. The session pushes its work to a new branch, `agent-team/<member>-<id>`, which the result reports as `artifacts.branch` with an empty `artifacts.diff`. |
| `none` | Refused at load. |

No session has web tools. Every session is created with a spend cap of
`defaults.cloud_max_cost_usd`. The adapter stops polling before the dispatch timeout, interrupts
the session and archives it, so a timed-out run does not keep billing.

A `team` member that names a GitHub repository has no checkout here. Its config is read
through `gh` at `ref`, its entry member runs as one `claude-cloud` session whatever agent that
config gives it, and the deny check runs against that repository's own `deny_paths`. The
session cannot delegate: each further hop would be another clone and another billed session.
Its cost cap is the lower of the two configs' `cloud_max_cost_usd`. A project cannot reach
itself through its own GitHub name; the cycle check compares `origin` as well as the path.

### Live session members (experimental)

A member with `"agent": "claude-session"` hands its task to a Claude Code session that is
already running on this machine, through a [channel](https://code.claude.com/docs/en/channels).
The task appears in that session's conversation; the session answers through the channel's
`reply` tool, and that answer is the member's result.

```json
"pair": { "agent": "claude-session", "reports_to": "orchestrator" }
```

Setup, once per project and again after updating the plugin:

```bash
agent-team channel enable
```

This registers the channel server with Claude Code in this project's local scope, which is
private to you and not written to the repo's `.mcp.json`. Then start the session members
should use, from the project directory:

```bash
claude --dangerously-load-development-channels server:agent-team
```

The flag and its confirmation prompt are required while channels are a research preview.
`agent-team channel disable` removes the registration.

If Claude Code restarts the channel server while a task is running (an MCP reconnect, or
`claude --resume` of the same session), the task is not lost: the caller reconnects to the session's
socket and the session's reply, even one sent to the restarted server first, is delivered. The task
text is sent only once. The caller gives up early if the session's registry entry stays gone for about 30 seconds.

Without `session_id`, the member uses the only session in this project running the channel,
and fails if there are none or several. Set `"session_id"` to pin one; `agent-team channel list`
prints the running sessions and their directories.

What this does not do:

- **Nothing is enforced.** The task runs in the owner's interactive session with that
  session's permissions, tools and context. For a `read-only` member and for `deny_paths`, the
  task opens with a "Limits for this task" section asking the session to respect them; the
  session can ignore it. No workspace is created and no diff is reported.
- **No delivery check.** A session started without the flag, or still showing its startup
  prompts, is listed but drops tasks. The run then ends as `timeout`.
- **A timeout does not stop the task.** The session keeps working on it, and a late reply is
  discarded.
- **Only this project's team can use it.** A delegation from another project's team (a
  `team` member elsewhere pointing here) is refused before anything is sent.

The server listens on a Unix socket in `~/.cache/agent-team/channels/`, a directory with mode
0700. Any process running as your user can send it a task.

## `deny_paths`

Required, and must be a non-empty array. The loader refuses an empty list rather than
defaulting one, because a rival CLI runs in the member's tree and ships context to a third
party.

Entries use gitignore syntax and are matched against tracked files by `git check-ignore`, so a
bare name matches at any depth, `dir/` matches a directory, and globs work. Matching follows the
clone's `core.ignorecase`, and each path is also tried in its NFC-normalised form.

Three forms are refused at load because they would not do what they look like:

| Entry | Why it is refused | Write instead |
|---|---|---|
| `./secrets` or `../secrets` | A leading `./` or `../` never matches under gitignore rules. | `secrets` |
| `#notes` | A leading `#` makes the line a comment. | `\#notes` |
| `!keep.pem` | Negation is not supported. The entry would be booked as a deny hit and delete the path, not exempt it. | Narrow the other entries instead. |

An entry that matches no tracked file is not an error, since one config is often reused across
projects. Each run lists it in `unmatchedDenyPaths` and prints a warning. An entry can also land
there when it matches files but a more specific entry wins every one of them, because
`check-ignore` reports only the winning pattern per path.

Tracked symlinks are always removed from the clone, whatever `deny_paths` says. A name-based
denylist cannot see where a symlink points.

## `defaults`

Optional.

| Field | Default | What it does |
|---|---|---|
| `on_unavailable` | `claude` | The agent to use when a member's agent fails its probe. On another vendor's agent, the member's `model` and `effort` are dropped, and it runs on its [`fallback`](#fallback) values or the agent's defaults. The run carries a `warning` naming the agent and model. If the fallback also fails its probe, the run is refused. |
| `max_depth` | `3` | How many levels below the dispatched member can be delegated to. `0` turns delegation off. |
| `cloud_max_cost_usd` | `5` | The spend cap, in US dollars, set on every [cloud](#cloud-members) session. |
| `max_delegations` | `20` | Total adapter runs allowed across one dispatch, counting the dispatched member and every call back to a manager. Minimum `1`. |
| `config_source` | `auto` | Set to `working_tree` to always use the checkout. |
| `feedback` | `true` | Whether the `report_issue` tool sends redacted reports upstream from this project. `false` keeps them in the local log. See [Harness issues](harness-issues.md#sending-reports-upstream). |

`/agent-team-init` writes `max_depth: 1` and `max_delegations: 12`, which lets the orchestrator
delegate and stops its reports from delegating further.
