# How it works

`/delegate <member> <task>` runs `bin/agent-team.js --member <member> --task <task>` in the
project. One dispatch does the following for the named member:

1. Load and validate `.agent-team.json`.
2. Resolve which agent runs the member, falling back if its CLI is missing.
3. Build a workspace for the member.
4. Build a brief and hand it to that agent's adapter.
5. If the member answers with delegations, run each one against its direct reports, then
   call the member again with their results.
6. Return one JSON result, and delete the workspace if the run succeeded.

## Resolving the agent

The dispatcher runs `adapters/<agent> probe`. A zero exit within 30 seconds means the agent is
available. The claude and grok probes run `<cli> --version`, so they prove the binary starts,
not that it is logged in. The codex probe also fails when codex has no login it can use (see
[codex](adapters.md#codex)), but passes when it can't tell. The agy probe fails unless `agy
models` lists a model, which takes a login and a connection but not quota (see
[agy](adapters.md#agy)). The first real run is what proves credentials.

If the probe fails, the member runs on `defaults.on_unavailable` instead. If that is another
vendor's agent, the member's `model` and `effort` are dropped, since they name the first vendor's
models and levels, and it runs on its [`fallback`](configuration.md#fallback) values or the
fallback agent's defaults. The result
carries a `warning` like `agent "codex" unavailable; fell back to "claude" with model "sonnet"`.
If the fallback also fails its probe, the dispatch is refused.

`distinct_from` is checked after fallback. See
[Configuration](configuration.md#distinct_from).

## Workspaces

A rival CLI sends whatever it reads to its vendor, so no member runs in your checkout.

A [`claude-cloud`](configuration.md#cloud-members) member is the exception: it gets no local
workspace, and the dispatcher checks `deny_paths` against what the session will clone instead.

**`none`** gets an empty temporary directory and no repository.

**`read-only`** and **`workspace`** get a filtered clone, built like this:

1. `git clone --depth 1 --single-branch --no-hardlinks file://<repo>`. This copies the
   last commit on your checked-out branch. Uncommitted changes are not in it, and a
   repository with no commits is refused.
2. Every tracked file matching `deny_paths` is deleted, along with any directory left empty.
   If every tracked file is denied, the dispatch is refused.
3. Submodules, `.gitmodules`, and every tracked symlink are removed.
4. What is left becomes a single orphan commit on branch `agent-team/<member>-<id>`. Other
   branches, the `origin` remote, remote refs and reflogs are deleted and the clone is
   garbage-collected. A denied file cannot be recovered from `HEAD~1` or the object store.

If any step fails, the partial clone is removed before the error is reported, since a
half-built clone is an unfiltered copy of the repository.

Clones live outside the repository, at:

```
${AGENT_TEAM_WORKSPACE_ROOT:-${XDG_CACHE_HOME:-~/.cache}}/agent-team/workspaces/<repo-hash>/<member>-<id>
```

#### Shared snapshots

Every clone of the same commit with the same `deny_paths` holds the same files. Where the
filesystem can clone files (APFS on macOS, btrfs or XFS on Linux), steps 1–4 run once, into
`workspaces/.snapshots/<commit>-<deny-hash>/`, and each member gets a copy-on-write copy of
that snapshot with its own branch and orphan commit. Files a member doesn't change share disk
blocks with the snapshot: on a 1.3 GB Android repository, the second and later workspaces used
about 3 MB each instead of 1.3 GB. A copy-on-write copy is an independent file, not a link, so
a workspace still shares nothing with your repository, only with a snapshot filtered the same
way.

A snapshot holds no work. One that hasn't been copied for a day is deleted the next time a
workspace is built. `AGENT_TEAM_WORKSPACE_SNAPSHOTS=off` builds every clone from scratch;
`=on` uses snapshots even where the filesystem can't clone, which makes each copy a full copy.

`<repo-hash>` is the first 12 hex characters of the SHA-256 of the repository's absolute path.
Keeping clones out of the repository means a member cannot reach the real repository through a
relative path, and a `git add -A` in your checkout cannot pick one up. It does not stop a CLI
that already knows your repository's path from reading it directly, and a claude member is told
that path; see the next section.

### Lessons for Claude members

The reflect plugin's SessionStart hook loads a project's lessons from the repository's
`.claude/reflections/index.md`, or from a hub index in a parent directory that lists the
repository's `owner/name`. It looks from the session's working directory: the repository root,
the GitHub repository its `origin` remote names, parent directories, and the main checkout of a
worktree. A clone keeps a tracked index that `deny_paths` does not match, but it loses every
hub: it sits in the cache rather than under the hub's directory, and has no `origin` to name the
repository by.

The brief's `source_root` is the absolute path of the checkout the clone was built from, which
for a member of [another team](#other-teams) is that team's repository. The claude adapter sets
`REFLECT_ROOT` to it, and a reflect hook that supports the variable reads lessons from there
instead. `none`, cloud and live-session members have no clone, so they get no `source_root`.

A cloned member's task has that checkout's path, and its manager's clone path, rewritten to its
own clone wherever either stands as a whole path (`/repo` or `/repo/...`, not `/repo-other`).
A task written from the real checkout or from a manager's clone would otherwise send a
`workspace` member's edits there instead of into the clone whose diff is reported. The rewrite
also applies to read-only members. A path to a file that is untracked or uncommitted in the
checkout then points into a clone that lacks it, so commit what a member needs first.

No other adapter sets it. agent-team treats anything a non-Claude member can read as sent to that
member's vendor, which is why `deny_paths` exists, and reflection entries often hold internal
detail, so the lessons stay with Claude members. The variable also tells a claude member where
your checkout is, and nothing stops it from reading files there that `deny_paths` kept out of its
clone.

### What happens to the workspace afterwards

| Outcome | Workspace |
|---|---|
| `status: "ok"` | Deleted, including for `workspace` members. The change survives only as `artifacts.diff` in the result. |
| `failed` or `timeout` | Kept, and its path returned in `workspace.dir` for you to inspect. |
| `ok` from the adapter, but nothing to show for it | Reported `failed` and kept. That covers a local `workspace` member whose `artifacts.diff` came back readable and empty, and a manager whose last round of reports held one that did not finish `ok`. The member's own summary follows the reason. |
| `ok` for the whole run under `--expect-changes`, but no member in the tree produced a diff | Reported `failed`. An `ok` session member, or an `ok` cloud member that pushes a branch, counts as a change, since its work lands where this process cannot diff it. Without the flag, a manager that answers without delegating stays `ok`. A run that ends `ok` only to ask the user to pick between options also fails under the flag. |
| The dispatcher throws, such as a delegation outside the reporting line | Deleted, then the error is reported. |

## The brief

The adapter receives the brief as JSON on stdin. Its `task` field is the text the CLI is
prompted with, built from these sections in order, each present only when it applies:

1. The tool dialect, from `references/<dialect>-tools.md`. It maps Claude Code tool names to the
   vendor's own, so a skill written for Claude still reads correctly to Codex or Grok.
2. `# Your charter`, from `charter`.
3. `# How you work`, from `persona`.
4. The bound skill's `SKILL.md`, from `skill`.
5. `# Delegating`, for a member with reports.
6. `# Results from your reports`, when the member is called back after delegating.
7. `# Advisor`, with native instructions for a local claude member or advice from a dispatcher consultation.
8. `# Harness issues`, always. It asks the member to end its final answer with a
   `harness_issues` block when agent-team got in its way. See [Harness issues](harness-issues.md).
9. `# Task`.

The brief also carries `cwd`, `read_only`, `deliverable`, `output_path`, `model`, `effort`,
`advisor`, `permission_mode`, `timeout_s`, `deny_paths`, `reports`, `can_delegate`, `depth`,
`max_depth` and, when a clone was built, [`source_root`](#lessons-for-claude-members) for the
adapter to act on.

## Delegation

A member whose `reports_to` names another member is that member's direct report. When a manager
is below `max_depth`, its brief lists its reports and tells it to answer with this instead of a
deliverable when the work belongs to them:

```json
{"status":"delegating","delegations":[{"to":"<report>","task":"<their whole brief>"}]}
```

The dispatcher then:

- refuses a delegation to anyone who is not a direct report, and fails the whole dispatch;
- fails the manager's run if it delegates with an empty list, or at `max_depth`;
- runs each report in turn, each in its own fresh workspace, at one level deeper;
- calls the manager again with each report's `member`, `status` and `summary`;
- repeats until the manager returns something other than `delegating`.

Every adapter run, including each call back to a manager, spends one unit of
`max_delegations`. When the budget runs out, the current run fails with
`delegation budget exhausted`.

### Other teams

A report that is a [`team` member](configuration.md#other-teams) runs another project's team.
The dispatcher loads that project's config and runs its entry member at depth 0 of that
team, so the other team's `max_depth` bounds the tree below it. Each of its members works in
a filtered clone of its own repository, built with its own `deny_paths`.

Its runs still spend this dispatch's `max_delegations`. The other team starts with whichever
is smaller, its own `max_delegations` or what this dispatch has left, and what it uses comes
off this dispatch's budget.

The manager gets the entry member's `status` and `summary` back, like any report. The full
tree, including a worker's `artifacts.diff` in the other repository, is in the result under
the team member's `delegated`. Nothing is written to either checkout.

A delegation that reaches a project already in its chain, such as an iOS team delegating
back to the orchestrator that called it, is refused and fails the dispatch.

A team named by GitHub repository runs differently: no workspace is built, and its entry
member runs as one [cloud session](configuration.md#cloud-members) that cannot delegate. It
counts as one run against `max_delegations`.

### How an answer is read as a delegation

A vendor CLI returns plain text, so each vendor adapter reads the manager's final answer for
a delegation, and only when the brief allows delegating (`src/delegation.js`). After
trimming, the whole answer has to be the object above, either bare or as the only content of
one fenced block. Every entry needs a non-empty `to` and `task`.

Anything else is a deliverable, with one exception: an answer that contains
`"status":"delegating"` but does not meet that shape is reported as `failed` with a
`malformed delegation:` summary. A manager that wraps its delegation in prose is reported
rather than handed back as finished work. The cost is that a deliverable quoting that exact
string also fails.

The adapter only checks the shape. Whether each `to` names a direct report is checked by the
dispatcher, which refuses the whole dispatch when it does not.

## The result

`bin/agent-team.js` prints one JSON object and exits `0` if `status` is `ok`, `1` otherwise.
Config errors and dispatcher refusals come back in the same shape,
`{"status":"failed","summary":"<reason>"}`, rather than as a stack trace.

| Field | From | Meaning |
|---|---|---|
| `config_source` | dispatcher | Which local project config supplied the members. See [Configuration](configuration.md#which-config-a-worktree-uses). |
| `status` | adapter | `ok`, `failed`, or `timeout`. The dispatcher turns every `delegating` answer into more runs or a failure. |
| `summary` | adapter | The member's answer, or why the run failed. |
| `member`, `agent` | dispatcher | Who was asked and which agent actually ran it. |
| `warning` | dispatcher | Set when the member fell back to another agent. Otherwise `null`. |
| `artifacts.diff` | vendor adapter | `git diff HEAD` of the workspace after the run, including new files. Capped at 200,000 characters. |
| `artifacts.diff_truncated`, `diff_full_length` | vendor adapter | Whether the cap was hit, and the untruncated length. |
| `artifacts.diff_unreadable` | vendor adapter | The diff was too large for git's output buffer to capture at all. |
| `artifacts.branch` | vendor adapter | The workspace's branch. On an `ok` run the clone holding it has already been deleted. |
| `permission_denials` | claude and agy adapters | Tools claude refused, or permissions agy auto-denied in a run that returned no answer. On a `workspace` member any entry makes the run `failed`. |
| `findings`, `checked_sound` | vendor adapter | Always empty arrays from the shipped adapters. |
| `log_path` | vendor adapter | The CLI's full output, under a `agent-team-<vendor>-*` directory in the system temp directory. Large; search it rather than reading it whole. |
| `stderr` | runtime | The adapter's stderr. |
| `workspace` | dispatcher | `dir`, `branch`, `id`, `kind`. `dir` no longer exists after an `ok` run. |
| `unmatchedDenyPaths` | dispatcher | `deny_paths` entries that won no file. See [Configuration](configuration.md#deny_paths). |
| `droppedSymlinks` | dispatcher | Tracked symlinks removed from the workspace. If the task needed one, this is why it failed. |
| `depth` | dispatcher | `0` for the member you dispatched. |
| `model`, `advisor` | dispatcher | The member's configured `model` and `advisor`, or `null`. After a fallback, the model the fallback agent ran with. See [`fallback`](configuration.md#fallback). |
| `usage` | dispatcher and adapters | Duration, turns and per-model tokens; cost and advisor calls from claude, a `tokens` total from agy. Dispatcher advisor consultations add per-model usage, a call count, a skip reason and whether the member ran again. A manager's rounds are summed. See [claude](adapters.md#claude) and [agy](adapters.md#agy). |
| `elapsed_ms` | dispatcher | Wall time for the member, including the reports it waited on. |
| `delegated` | dispatcher | Full results of every report that ran, in order. |
| `harness_issues` | dispatcher | Problems with agent-team itself that the run hit, from the members and from dispatch. On the top-level result, the whole tree's; on a report's result, its own. See [Harness issues](harness-issues.md). |
| `run_id` | dispatcher | Top-level result only. Joins the run log line to its lines in the issues log. |

The adapter is killed, with its whole process group, when `--timeout` expires (900 seconds by
default), and the result is `status: "timeout"`.

## The run log

Each top-level dispatch appends one line to
`~/.cache/agent-team/runs/<repo-key>.jsonl` (under `$XDG_CACHE_HOME` or
`$AGENT_TEAM_WORKSPACE_ROOT` when set). The key is a hash of the repository's shared git
directory, so every worktree and subdirectory of a repo writes to the same log, and a report
run from the main checkout includes delegations started in a desktop-app worktree.

Another team's runs are logged in the dispatching project's log, nested under the `team`
member, whose row shows `team` in the model column. They are not also written to the other
project's log.

A line holds `v`, `at` (when the dispatch started), `run_id`, `project`, `task` (first 200
characters) and `tree`. Each node of `tree` keeps `member`, `agent`, `model`, `effort`, `advisor`,
`status`, `summary` (first 300 characters), `depth`, `elapsed_ms`, `usage` and `delegated`,
plus `harness_issues` (`kind`, `source`, the first 200 characters of `message`) when the
member hit any. The full issues are in the [issues log](harness-issues.md).
Diffs, stderr and workspace paths are left out. A dispatch that throws, for example on a
config error, is logged as a `failed` node. If the log cannot be written, the run still
returns its result and a warning goes to stderr.

`agent-team report` reads the log:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/agent-team.js" report [--project <dir>] [--all] [--json]
```

With no flags it prints the last delegation as a tree. Turns, cost and advisor calls on each
row are that member's own; `elapsed` includes the reports it waited on. An `effort` column
appears when any member in the run has one set. Under the table, each member that did not
finish `ok` is listed with the first line of its summary, which says why. `--all` prints
per-member totals: runs, failures (any status other than `ok` or `timeout`), timeouts,
median elapsed, total cost, and runs that called the advisor out of runs whose transcript
could be read. A manager whose rounds mixed a readable and an unreadable transcript counts as
readable, so the advisor rate is approximate. Under the totals, the latest ten members that did
not finish `ok` are listed with their model, effort and reason. `--json` prints the raw
records. A run that hit harness issues lists them under its table, apart from one that only
repeats a member's reason; `agent-team issues` groups them across every run and project.

Only delegations started through agent-team are logged. A member played by your own
interactive session, usually the orchestrator, never appears.

`/delegation` runs `report` from a hooks module (`hooks/register.ts`) and prints the output
without a model turn. `/agent-team:report` runs it from a skill.
