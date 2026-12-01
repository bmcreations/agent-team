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
| `agent_fallback` | The configured agent was unavailable and the member ran on another (`warning`, which names the model it ran). |
| `adapter_exit` | The adapter could not be spawned, exited non-zero, or printed no JSON object. |
| `usage_limit` | The vendor's usage limit is spent (the result's `usage_limit`; only the codex adapter sets it). `details.retry_at` holds the vendor's time to try again, when it gave one. |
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

Issues filed with the [`report_issue` tool](#sending-reports-upstream) also have:

| Field | Meaning |
|---|---|
| `via` | `report_issue`. |
| `tried` | What the agent says it ran. Never sent. |
| `feedback.status` | `off` (sending is off), `skipped` (held back: no notice yet, already sent today, no gh login, or the `local` sink), `sending` (the payload was written and the sink was called), `sent`, or `failed`. |
| `feedback.payload` | The exact object that was sent, or would have been. |
| `feedback.sink`, `feedback.url`, `feedback.reason` | Which sink ran, the issue URL it returned, and why it did not send. |
| `feedback.duplicate` | `true` when the relay added the report as a comment on that day's issue. |
| `feedback.at`, `feedback.done_at` | When the report was filed, and when the sink answered. |

A send appends two lines: the issue with `feedback.status: "sending"` and its payload before the
sink runs, then a line with only `v`, `id` and `feedback` holding the outcome.

The log itself stays on this machine. It can hold project paths, symlink paths and stderr, so
read it before you paste it anywhere. What leaves is the `feedback.payload` of a sent report.

## Sending reports upstream

The plugin runs an MCP server, `feedback` (`channel/feedback.js`), in every Claude Code session
it is enabled in, members' sessions included. Its one tool, `report_issue`, takes what came
back (`got`), the change the agent would make (`change`), and optionally a `kind` and what it
ran (`tried`). It writes the issue to the log, then sends a redacted copy upstream unless one
of the rules below holds it back. The tool's answer shows the payload and whether it went.

Sending is on by default. It is off when:

- `AGENT_TEAM_FEEDBACK` is set to anything other than `1`, `true`, `on` or `yes`. `0` turns
  it off.
- `.agent-team.json` has `"defaults": {"feedback": false}`. Dispatch passes this on to
  every member as `AGENT_TEAM_FEEDBACK=0`.
- The project's `.agent-team.json` exists but does not parse.

Nothing is sent until agent-team has shown its first-run notice. `agent-team` prints it on
stderr, once, before the first delegation it runs with sending on, or on `agent-team feedback`.
The notice says what is sent, where, and how to turn it off. A file named
`feedback-notice-shown` next to the log records that it was shown.

A report of a given `kind` is sent at most once per plugin version per UTC day. A send that
failed or was skipped does not count.

### What is sent

| Field | Value |
|---|---|
| `v` | `1`. |
| `plugin_version` | agent-team's version. |
| `adapter` | An adapter agent-team ships (`claude`, `codex`, ...), `other`, or `none`. |
| `kind` | A harness kind from the table above, or `member_report` for a kind the agent named itself. |
| `error` | `got`, redacted. |
| `suggested_fix` | `change`, redacted. |

`tried`, the task, the member and run, and the project are not sent. `src/redact.js` rewrites
the two texts in this order:

1. Secrets (PEM blocks, JWTs, GitHub, GitLab, OpenAI, Anthropic, Stripe, Slack, AWS, Google and
   npm tokens, `Bearer` values, and the value of any `password=`, `token:`, `"api_key": ...`
   style assignment) become `<secret>`.
2. URLs, `git@host:owner/repo` remotes, emails and `@handles` become `<url>`, `<email>`,
   `<handle>`.
3. Names this machine knows become placeholders: the home directory (`<home>`), user name
   (`<user>`), host name (`<host>`), project and source checkout paths and their names
   (`<path>`, `<repo>`), each git remote's owner and repo (`<owner>`, `<repo>`), and the
   project's member and team names (`<name>`).
4. Any remaining path, owner/repo slug or file name becomes `<path>` or `<file>`, except
   agent-team's own files (`bin/agent-team.js:142` stays). Domains, IP addresses, UUIDs and
   long hex or mixed-case runs become `<domain>`, `<ip>`, `<id>` or `<secret>`.
5. The text is made one line, backticks become `'`, and it is cut at 500 characters.

The redactor cannot replace a name it has no way to know: a product name typed into the error
that is not the repo, a remote, or a member name would go through.

### Sinks

`AGENT_TEAM_FEEDBACK_SINK` picks where a report goes. An unknown value means `local`.

| Sink | Sends to |
|---|---|
| `http` (default) | A `POST` of the payload as JSON to agent-team's feedback relay, `https://agent-team-feedback-relay.brandon-92b.workers.dev/v1/feedback`, or to `AGENT_TEAM_FEEDBACK_URL`. The relay files the issue as its own GitHub App, `agent-team-feedback[bot]`, so the user needs no GitHub login and nothing is filed under their account. |
| `github` | A public issue on `bmcreations/agent-team` (`AGENT_TEAM_FEEDBACK_REPO` to change it), filed with `gh issue create` under the user's own gh login, labeled `harness-feedback` when the user can label there. Without gh or a login, the report stays local. |
| `local` | Nowhere. |

### The relay

The relay is a Cloudflare Worker run by agent-team's maintainer. For each report it:

1. Refuses a body that is not exactly the fields under [What is sent](#what-is-sent), with `v`
   other than `1`, with a malformed `plugin_version`, `adapter` or `kind`, or with either text
   over 1000 characters (`400`). An adapter or kind it does not know is filed as `other` or
   `member_report`, so a release that adds a kind gets through before the relay learns it.
2. Refuses text that still looks like a token or a private key (`422`), in case a caller
   skipped the redactor.
3. Takes 3 reports a minute per address and 30 a day in all (`429`). The address is the rate
   limit's key and is not stored or filed.
4. Files a public issue on `bmcreations/agent-team` labeled `harness-feedback`, titled from the
   checked fields, with both texts in code fences. Later reports of the same `kind` and
   `plugin_version` that UTC day are comments on that issue.

It answers `{"issue": "<url>"}`, `{"issue": "<url>", "duplicate": true}` for a comment, or
`{"error": "..."}` with the status above, `502` when GitHub refused, or `503` when it has no
token. The `http` sink logs the issue URL as `feedback.url` and an error as `feedback.reason`.
A relay at `AGENT_TEAM_FEEDBACK_URL` should answer the same way.

### Checking the setting

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/agent-team.js" feedback [--project <dir>] [--json]
```

Prints whether sending is on for the project and why not, the sink, whether the notice has
been shown, and how many reports were sent in all and today.
