# Harness issues

When agent-team itself gets in a member's way, the problem is written to one log, shared by
every project on the machine:

```
~/.cache/agent-team/issues.jsonl
```

The root follows the run log's: `$AGENT_TEAM_WORKSPACE_ROOT`, then `$XDG_CACHE_HOME`, then
`~/.cache`. The log holds problems with the harness only (a timeout too short for the task, a
budget that ran out, a tool the member could not call). Problems in the code a member works
on are not logged here.

## Where issues come from

Two sources write to the log, marked by the `source` field.

**`member`.** Each member's brief asks it to end its final answer with a fenced
`harness_issues` block when the harness blocked it:

````
```harness_issues
[{"kind": "member_timeout", "tried": "Ran three explorers over the repo.",
  "blocked": "All three hit the 900s timeout.", "fix": "Add a per-member timeout key."}]
```
````

Only a block that ends the answer is read, and it is removed from the `summary` the caller
gets. A manager is told not to add one to a delegation answer, which must be the JSON object
alone; one that does still delegates, and its block is read. A block that is not a JSON array is logged as `member_report_unparsed`. A member's
`kind` must be short snake case (`^[a-z][a-z0-9_]{0,39}$`); anything else is logged as
`member_report`. At most ten entries are kept per round, and each field is cut at 1,000
characters.

**`harness`.** Dispatch logs what it can see without asking the member:

| `kind` | When |
|---|---|
| `member_timeout` | The adapter was killed at `--timeout`, or the vendor CLI hit the adapter's own timer. |
| `delegation_budget_exhausted` | `max_delegations` ran out before a member's first or next round. |
| `permission_denied` | The claude adapter reported refused tool calls (`permission_denials`). |
| `dropped_symlinks` | Tracked symlinks were removed from the member's workspace. |
| `unmatched_deny_paths` | A `deny_paths` entry won no file. Logged once per run, not once per member. |
| `agent_fallback` | The configured agent was unavailable and the member ran on another (`warning`). |
| `adapter_exit` | The adapter could not be spawned, exited non-zero, or printed no JSON object. |
| `dispatch_error` | Dispatch threw before the member's work began, for example on a config error. |
| `unknown_command` | `agent-team` was run with a command it does not have, and exited `2`. |
| `member_report_unparsed` | A member's `harness_issues` block did not parse. |

Each harness kind carries a fixed `suggested_fix` naming the change to agent-team that would
remove it.

## Reading the log

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/agent-team.js" issues [--kind <kind>] [--json]
```

With no flags it prints one row per kind: how many, when last seen, from which source, and the
newest message, most recent first. `--kind` lists every issue of that kind with its run, member,
adapter and suggested fix. `--json` prints the records in their current state.

A dispatch's result carries the run's issues in `harness_issues` and the run's id in `run_id`.
`agent-team report` lists a run's issues under its table.

## Line format

The file is append-only, one JSON object per line. A line that does not parse (a torn write)
is skipped. Version 1 lines have these fields:

| Field | Meaning |
|---|---|
| `v` | `1`. |
| `id` | 12 hex characters, unique per issue. |
| `at` | ISO 8601 time the dispatch that hit it started, or the time it was logged when there was no dispatch. |
| `run_id` | 8 hex characters, the same `run_id` as the run's line in the [run log](how-it-works.md#the-run-log). `null` outside a dispatch (`unknown_command`). |
| `member` | The member that hit it, or `null`. |
| `adapter` | The agent that ran the member, for example `claude`, or `null` when none ran. |
| `plugin_version` | agent-team's version (`src/version.js`). |
| `kind` | One of the harness kinds above, or the member's own kind. |
| `message` | What happened. For a member report, `Tried: … Blocked: …`. |
| `suggested_fix` | The change to agent-team that would remove it, or `null`. |
| `source` | `member` or `harness`. |
| `tried`, `blocked` | Member reports only: the member's own fields. |
| `details` | Harness kinds only, when there is more to say: `paths` (dropped symlinks), `entries` (unmatched deny_paths), `tools` (refused tools), `stderr_tail` (last 500 characters of an adapter's stderr). |
| `project` | Absolute path of the project the dispatch ran from, or `null`. |

A later line with an `id` already in the file updates that issue: its fields are merged over
the earlier line's, and the later line wins. A reader that keeps the merged record per `id`
sees each issue's current state. Writers only append; nothing rewrites the file.

The log stays on this machine. It can hold project paths, symlink paths and stderr, so read it
before you paste it anywhere.
