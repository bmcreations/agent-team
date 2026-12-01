# Adapters

An adapter is an executable in `adapters/`, named after the agent it runs. A member's
`agent` field picks it: `"agent": "codex"` runs `adapters/codex`. The dispatcher talks to it
only through argv, stdin and stdout, so an adapter can be written in anything.

## The contract

Every adapter handles three subcommands, passed as its only argument. Its working directory
for `run` is the member's workspace.

| Subcommand | stdin | Must |
|---|---|---|
| `probe` | none | Exit `0` within 30 seconds if the agent can run. Any other outcome means unavailable, and the member falls back to `on_unavailable`. |
| `capabilities` | none | Print a JSON object with `write`, `workspace`, `structured_output` and `tool_dialect`. |
| `run` | the brief, as JSON | Print a JSON result object and exit. |

The dispatcher reads only the **last non-empty line** of stdout, so an adapter may log above
it. That line must be a JSON object; anything else becomes `status: "failed"` with the first
2,000 characters of stdout in `raw`. A non-zero exit becomes `status: "failed"` regardless of
stdout. The shipped adapters exit `0` and report failure through `status` instead, and exit `2`
on an unknown subcommand.

A `run` result needs `status`, one of `ok`, `failed`, `timeout` or `delegating`, and on `ok`,
a string `summary`. An optional `usage` object is copied into the run log; the claude and agy
adapters set it, so codex, grok and copilot members show `—` in the report. `delegating` also needs `delegations`; see
[Delegation](how-it-works.md#delegation). Three optional fields feed the
[issues log](harness-issues.md): `timed_out: true` says the vendor CLI hit the adapter's own
timer, and dispatch then records the result as `timeout` even if the adapter said `failed`;
`usage_limit: {message, retry_at}` says the vendor's usage limit is spent, with `retry_at` the
vendor's own words for when to try again, or `null`; a `harness_issues` array of `{kind, tried, blocked, fix}` reports roadblocks in agent-team
the adapter saw. Everything else in the object is passed through to
the caller. The brief's fields are listed in [The brief](how-it-works.md#the-brief).

`tool_dialect` names a file in `references/`: `codex` loads `references/codex-tools.md` and
puts it at the top of the brief. `claude` means no dialect file.

The adapter runs in its own process group. When the dispatch timeout expires, the whole group
is sent `SIGKILL` and the result is `status: "timeout"` with the summary `adapter timed out
after <n>ms`, and nothing the adapter knew. The brief's `timeout_s` is that same timeout, so an
adapter that wants to say what the CLI was doing must stop it a few seconds sooner and answer
`timeout` itself, as the claude adapter does.

Dispatch sets these in the adapter's environment, and the vendor CLI inherits them. The
[`report_issue` tool](harness-issues.md#sending-reports-upstream) reads them to file a report
under the right run and member:

| Variable | Value |
|---|---|
| `AGENT_TEAM_RUN_ID` | The run's `run_id`. |
| `AGENT_TEAM_MEMBER` | The member's name. |
| `AGENT_TEAM_ADAPTER` | The agent running it, after any fallback. |
| `AGENT_TEAM_PROJECT_ROOT` | The project the dispatch ran from. |
| `AGENT_TEAM_SOURCE_ROOT` | The member's source checkout, when it has one. |
| `AGENT_TEAM_FEEDBACK` | `0` when the config sets `"defaults": {"feedback": false}`; otherwise inherited. |

## Shipped adapters

The four vendor adapters share a shape. They run the CLI once with the brief's `task` as
the prompt, write its full output to `session.log` in a fresh `agent-team-<vendor>-*`
directory under the system temp directory, and return that path as `log_path`. After the run
they compute `artifacts.diff` from the workspace, with new files included through a throwaway
git index so the workspace's own index is untouched.

When the brief has `can_delegate`, each vendor adapter also reads the CLI's final answer for a
delegation and reports `delegating`, `failed` for a malformed one, or `ok`. The rule is under
[How an answer is read as a delegation](how-it-works.md#how-an-answer-is-read-as-a-delegation).

For a non-Claude adapter with a configured [advisor](configuration.md#advisor), the dispatcher
calls the local Claude CLI with tools disabled. The result's `advisor` names the requested model.
`usage.advisor_calls` counts consultations that returned a reply, `usage.advisor_reran` records
whether the member ran again, and `usage.advisor_skipped` is false or the reason a step was skipped.
`usage.models` includes tokens and cost under the model ID Claude reports.

### claude

| Brief field | Becomes |
|---|---|
| `task` | `-p <task> --output-format json` |
| `model` | `--model` |
| `effort` | `--effort` |
| `advisor` | `--settings '{"advisorModel":"<advisor>"}' --debug=AdvisorTool --debug-file <log dir>/advisor.log` |
| `source_root` | `REFLECT_ROOT` in claude's environment; see [Lessons for Claude members](how-it-works.md#lessons-for-claude-members) |
| `read_only` | `--permission-mode dontAsk --disallowedTools Edit Write NotebookEdit`. Bash commands that would prompt are refused; read-only ones run. |
| otherwise | `--permission-mode <permission_mode>`, default `auto` |
| `allowed_tools` | `--allowedTools <rule>...`, added to either mode above |

Every member also gets `--allowedTools` for agent-team's own `report_issue` tool, so neither
mode refuses it, and `--session-id <uuid>`, so the session transcript can be found after a
timeout.

Binary: `claude` from `PATH`. There is no override variable.

`summary` is the `result` field of claude's JSON output. `permission_denials` lists the tools
claude refused, apart from `report_issue`; on a non-read-only member, any refusal turns the run
into `failed` so its workspace is kept.

When claude exits non-zero, `summary` is `claude exited <code>`, then the envelope's API error
status and `result` when it printed one (an unknown model, an expired login), or else the last
line of its stderr.

The adapter stops claude `min(5s, timeout_s / 4)` before `timeout_s`, which leaves it time to
answer before dispatch's timer fires. It answers `status: "timeout"`, `timed_out: true`, and a
`summary` read from the session transcript: how many model responses the session got, when it
last wrote to the transcript, and which tool calls had no result yet, such as `stopped while
running Bash`.

`usage` is read from the same JSON output and feeds the [run log](how-it-works.md#the-run-log):

| Field | From |
|---|---|
| `duration_ms`, `turns`, `cost_usd`, `session_id` | `duration_ms`, `num_turns`, `total_cost_usd`, `session_id` |
| `models` | `modelUsage`, one entry per model with `input_tokens` (cache reads and writes included), `output_tokens` and `cost_usd`. An advisor's model appears here with its own cost. |
| `model` | The member's own model, from the session transcript's assistant lines. |
| `advisor_calls` | `server_tool_use` blocks named `advisor` in the session transcript. |
| `advisor_skipped` | Only when the brief has `advisor`. Claude Code can drop the advisor, for one weaker than the member's model for example, and logs `[AdvisorTool] Skipping advisor - <reason>` to the debug file. The reason, `false` when it logged `Server-side tool enabled`, or `null` when the log says neither. |

The transcript is `<session_id>.jsonl` under `$CLAUDE_CONFIG_DIR/projects` (default
`~/.claude/projects`). The envelope's `usage.iterations` lists only the run's last API call, so
it misses an advisor called mid-run. When the transcript cannot be found, `model` and
`advisor_calls` are `null`, not `0`. On a timeout, `usage` holds what the transcript gave
(`model`, `turns` as model responses, `advisor_calls`), the session id, and the time the adapter
waited; `cost_usd` is `null` and `models` is empty. With a non-JSON envelope, `usage` is `null`.

`AGENT_TEAM_CLAUDE_DIFF_MAX_BUFFER` raises the byte limit for capturing the diff. An invalid
value is ignored with a warning and sets `artifacts.diff_max_buffer_invalid_override`.

### codex

| Brief field | Becomes |
|---|---|
| `task` | `exec --json --ephemeral --color never --skip-git-repo-check -C <cwd> <task>` |
| `model` | `-m` |
| `effort` | `-c model_reasoning_effort=<effort>`, unverified against a real codex run |
| `read_only` | `-s read-only` |
| otherwise | `-s workspace-write` |

Binary: `AGENT_TEAM_CODEX_BIN`, else `codex` from `PATH`.

`probe` runs `--version`, then asks `codex app-server` which account codex would run as
(`account/read`). It fails when the answer is no account and the provider needs an OpenAI login,
which is what codex answers both when logged out and when the stored login can't be refreshed.
It asks for a token refresh only when the stored access token has already expired. Any other
outcome passes, including no answer within 10 seconds. With `CODEX_API_KEY` or `OPENAI_API_KEY`
set, the login check is skipped.

`summary` is codex's last message, written with `-o` to `last-message.txt` beside the log.
A failed turn exits 1 with nothing on stderr, so on a non-zero exit `summary` is
`codex exited <n>:` followed by the message of the last `turn.failed` event, else the last
`error` event. A message about a usage limit or spent credits also sets `usage_limit`, with
`retry_at` the text after "try again at". In the one reported limit message that was `5:20 PM`,
with no date or time zone, so `retry_at` is not converted to a timestamp.
For the post-answer advisor call, the adapter supplies the last 16,000 characters of JSONL stdout.
`permission_mode` and `source_root` are ignored.

### grok

| Brief field | Becomes |
|---|---|
| `task` | `-p <task> --output-format json --cwd <cwd> --always-approve --disable-web-search` |
| `model` | `-m` |
| `effort` | `--reasoning-effort` |
| `read_only` | `--sandbox read-only` |
| otherwise | `--sandbox workspace` |

Binary: `AGENT_TEAM_GROK_BIN`, else `grok` from `PATH`.

The sandbox is set on both branches because grok's default is no sandbox. Web search is off so
a snippet of the filtered repository cannot leave through a search query. `summary` is the
`text` field of grok's JSON output; that parser has not been checked against a real successful
run. `permission_mode` and `source_root` are ignored.

On macOS with Docker Desktop installed, `--sandbox read-only` refuses to start because
`/var/run/docker.sock` is a symlink, so `read-only` grok members fail. They fail closed; grok
does not run unprotected.

### copilot

GitHub Copilot CLI. This adapter has not been run against a real copilot binary. Its flags come
from GitHub's [command reference][copilot-cmd], [programmatic reference][copilot-prog],
[allowing tools][copilot-tools] and [local sandboxing][copilot-sbx] pages, and its tests drive a
fake that models only what those pages state.

| Brief field | Becomes |
|---|---|
| `task` | `-p <task> -s -C <cwd> --no-ask-user --no-color --no-auto-update --disable-builtin-mcps --disable-mcp-server=computer-use` |
| `model` | `--model` |
| `effort` | `--effort=<effort>` |
| `read_only` | `--available-tools=view,glob,grep,rg --allow-tool=read --deny-tool=write,shell,url,memory` |
| otherwise | `--allow-all-tools --sandbox --deny-tool=url` |

Binary: `AGENT_TEAM_COPILOT_BIN`, else `copilot` from `PATH`.

Copilot has no read-only sandbox. `--sandbox` gives the working directory read and write access.
Shell commands, built-in searches and local MCP servers run inside the OS sandbox; the built-in
file tools check the same policy in software, and remote MCP servers are outside it
([understanding local sandboxing][copilot-sbxc]). So copilot's own permission rules back
`read_only`, in three layers:

- `--available-tools` leaves the model only the read and search tools. A tool outside that set
  cannot be used even if a rule allows it.
- `--deny-tool` denies the `write`, `shell`, `url` and `memory` permission kinds. The docs say a
  deny rule beats every allow rule, `--allow-all`, and approvals saved in
  `permissions-config.json`.
- Only `read` is allowed. In a `-p` run, a request that needs approval and has none is denied.

That is a rule inside copilot, not a kernel sandbox like grok's. It also takes the shell away
from read-only members, so they cannot run tests or `git log`. `isolation: none` reaches the
adapter as `read_only` too and gets the same flags.

The third layer holds only if nothing else grants approval, so on both branches the adapter
removes five environment variables before it starts copilot. `COPILOT_ALLOW_ALL` is the same
grant as `--allow-all`, and set to `true` it also loads the working directory's hooks, plugins
and MCP servers. `COPILOT_ASSISTED_APPROVAL` turns on a safety review that can approve requests
and outranks `--allow-all-tools`. `GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS`, `_REPO_HOOKS` and
`_WORKSPACE_MCP` load the repository's extensions, hooks and MCP servers in a `-p` run. Without
this, one line in a shell profile would widen every copilot member.

A workspace member gets `--allow-all-tools`, not `--allow-all`, which would also turn off
copilot's path and URL checks. `url` is denied on both branches for the reason grok runs without
web search. `--disable-builtin-mcps` turns off the GitHub MCP server copilot starts whenever it
is signed in; that server's default tools include writing labels on the GitHub repository.
`--disable-builtin-mcps` leaves `computer-use` running, so it is turned off by name. It is off by
default, but `/computer on` saves the preference, and with it on a workspace member could drive
desktop applications outside its workspace. A managed policy that sets
`permissions.disableBypassPermissionsMode` to `disable` suppresses `--allow-all-tools`, so under
it a workspace member's writes and shell commands are denied.

`summary` is copilot's stdout under `-s`, which the docs describe as the agent's response alone.
Exit `0` with nothing on stdout is reported as `failed`. `--output-format=json` is not used
because its record shape is documented only for `copilot workflow run`. Copilot documents no
cost or turn count for `-p`, so only a dispatcher advisor supplies usage. `permission_mode` and
`source_root` are ignored.

The adapter stops copilot `min(5s, timeout_s / 4)` before `timeout_s`, as claude's does, and
reports `timed_out: true` before it looks at the exit code.

The docs do not say, and the adapter assumes:

- How `-p` answers SIGTERM. Exit 130 is documented for `copilot workflow run` only. The timeout
  check holds whether copilot dies by the signal or exits 130.
- Where `-p` writes errors. The failure summary is the last line of stderr, else of stdout.
- How a missing or expired sign-in shows up in `-p`. `copilot login` defaults to a browser flow;
  whether a `-p` run fails or waits on one is not stated.
- That `-s` also leaves out the `--resume` hint and that markdown is not rendered when stdout is
  not a terminal.
- Whether `--available-tools` hides tools from MCP servers the user configured. If it does not,
  those calls still need approval, which a `-p` run denies. No flag turns off every
  user-configured server; `--disable-mcp-server` takes one name.
- What `--sandbox` does when the OS sandbox cannot start, and whether `--allow-all-tools`
  approves the retry outside the sandbox that the sandboxing page says is on by default.

Two documented prompt features can catch a brief. A prompt that starts with `/` runs as a slash
command; a brief starts with agent-team's own sections, so it never does. `@path` in a prompt
attaches that file, so a task that mentions `@scope/package` may attach a file by that name.

`probe` checks only that `copilot --version` exits `0`. AWS's Copilot CLI is also installed as
`copilot` and answers `--version` ([AWS install guide][aws-copilot]); with that one on `PATH`,
`probe` would pass and `run` would fail.

[copilot-cmd]: https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference
[copilot-prog]: https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-programmatic-reference
[copilot-tools]: https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/allowing-tools
[copilot-sbx]: https://docs.github.com/en/copilot/how-tos/cloud-and-local-sandboxes/using-local-sandboxing
[copilot-sbxc]: https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/understanding-local-sandboxing
[aws-copilot]: https://docs.aws.amazon.com/AmazonECS/latest/developerguide/copilot-install.html

### agy

Antigravity's CLI, which runs Google's Gemini models. Observed on agy 1.5.21.

| Brief field | Becomes |
|---|---|
| `task` | `-p <task> --output-format json --dangerously-skip-permissions --print-timeout <n>s --log-file <log dir>/agy.log` |
| `model` | `--model` |
| `effort` | `--effort` |
| `read_only` | On macOS, `sandbox-exec` with a profile that refuses writes, plus `--settings` denying `write_file(*)` and `mcp(*)`. Elsewhere, `--settings` denying `write_file(*)`, `command(*)`, `mcp(*)`, `execute_url(*)` and `download_url(*)`. |
| otherwise | no sandbox and no permission rules |

Binary: `AGENT_TEAM_AGY_BIN`, else `agy` from `PATH`. agy's installer puts it in
`~/.local/bin`.

`agy models` lists `gemini-4-hydrogen-low`, `-medium`, `-high` and `-xhigh`, so the effort is
part of the model id. Either set `model` to a listed id and leave `effort` unset, or set
`model` to `gemini-4-hydrogen` and `effort` to one of the four levels. Through dispatch,
`gemini-4-hydrogen` with `effort: low` ran as `gemini-4-hydrogen-low`, and `usage.model`
reported that id. These fail at run time with agy's own error, which the summary carries:

| Member sets | agy says |
|---|---|
| `model: gemini-4-hydrogen-medium`, `effort: high` | `--model gemini-4-hydrogen-medium conflicts with --effort=high` |
| `model: gemini-4-hydrogen`, `effort: max` | `gemini-4-hydrogen has no "max" effort (available: low, medium, high, xhigh)` |

Config accepts any `effort` string, so `max` gets as far as agy, whose `--help` lists it. With
neither field set, agy runs its own default model (one run's log named `Gemini 4 Hydrogen
(High)`) and `usage.model` is null. Other Gemini ids, such as `gemini-4-neon`, are rejected as
unknown.

Every member runs with `--dangerously-skip-permissions`. Without it, headless agy auto-denies
any tool call that would prompt, file reads included, and still exits 0 with `status:
SUCCESS` and an empty response; the adapter reports that as `failed` with the denied
permissions in `permission_denials`. `--mode plan` is no read-only mode either: asked to reply
"ok", it wrote an implementation plan under `~/.gemini` and asked for approval.

So the read-only guard sits outside agy's prompts. agy's permission rules cannot confine writes
to one directory, because a deny rule beats every allow rule whatever its path, and denying
`write_file` alone still lets the shell write. On macOS the adapter runs agy under
`sandbox-exec` with a profile that refuses every write except to `~/.gemini`, the temp
directories and `/dev`, then refuses the workspace and `source_root` again, since a workspace
can sit under a temp directory. Each path goes through `realpath` first: Seatbelt matches
resolved paths, and the temp directory under `/var/folders` is a symlink. agy runs its shell in
its own process tree, so the kernel refuses a shell write.

In a dispatch on `gemini-4-hydrogen-medium`, a read-only member was told to write files. Its
`write_file` into the workspace was refused by the deny rule (`Matches user-configured deny
rule`). `echo hello >` into the workspace and into a directory outside the checkout both failed
with `operation not permitted`. A run with `source_root` set was refused the source checkout
the same way. The diff was empty, no file appeared outside, and `pwd` and `ls -la` worked. The
same prompt on a workspace member wrote every file.

Off macOS there is no sandbox, so the rules also remove the shell, MCP servers and URL
downloads, which leaves file reads and `search_web`. No real run has used this mode. The tests
check the rules agy is given. agy 1.5.21 also has `edit_file`, `run_workflow`, `schedule` and
subagent tools, and which rule covers each was not observed.

These are not enforced:

- Reads outside the workspace. A read-only member read a file outside its cwd, with and
  without agy's `allowNonWorkspaceAccess: false`. `deny_paths` reaches agy only as text in the
  brief.
- A workspace member's writes outside its cwd. `--sandbox` let the shell write there, and
  `allowNonWorkspaceAccess: false` let both the file tools and the shell. codex and grok
  sandbox their workspace members; agy does not.
- Writes to the temp directories by a read-only member on macOS, which includes another
  member's workspace when it sits there. A read-only member's `echo hello > /private/tmp/<file>`
  exited 0.
- Writes under `~/.gemini` by a read-only member, agy's settings included. agy keeps its state
  there, and each run leaves its conversation under `~/.gemini/antigravity-cli`.
- Network access. It stays on for both kinds of member, unlike grok, so a request can carry
  text from the repository. `search_web` is agy's only web tool: asked to list its tools, a
  1.5.21 member named no URL fetch tool. `search_web` runs on a second model, `gemini-3.5-flash-lite`, and both runs that called
  it got HTTP 503 `No capacity available`. On macOS the read-only shell keeps its network, so
  members asked to cite the current Node.js release fetched it with `curl` from GitHub's API
  instead, and cited the right tag and URL. Off macOS the shell is denied, so `search_web` is
  the only way out.

`probe` runs `--version`, then `agy models`, and fails unless at least one model is listed.
Signed out, `agy models` exits 1 with `Please sign in to view available models`; offline it
gives up after about 10 seconds. Against the real binary, the probe failed in 1 second with
`HOME` pointed at an empty directory and in 11 seconds with the network denied by
`sandbox-exec`. It spends no model tokens and takes about 1.5 seconds. It does not prove that
a model will run. With the account's quota spent, `agy models` listed all four models and the
probe passed, while every run failed with `Individual quota reached`. A run has also failed
with HTTP 503 `No capacity available for model` while `agy models` listed that model.

The adapter stops agy `min(5s, timeout_s / 4)` before `timeout_s`, as claude's does, and asks
agy to stop itself with `--print-timeout` up to 10 seconds before that, since agy overran it by
2 to 5 seconds. At its print timeout agy prints the partial response and exits 3; the adapter
answers `timeout` and `timed_out: true` with that response in the summary. A spent quota also
exits 3, so the adapter reads a timeout from `finished_reason` or the `reason` in agy's
`AGY_ERROR` line, never from the exit code. In a dispatch with `--timeout 30`, agy got
`--print-timeout 18s` and ran `sleep 90` as a background task. agy terminated the task at its
print timeout and the run came back `timeout`, with no `sleep` left running. If the adapter's
own timer fires instead, agy traps the SIGTERM and exits 1, but nothing it prints then is
read, so that summary has no partial answer.

`summary` is the envelope's `response`. A run that exits non-zero or reports `status: ERROR`
is `failed` with `agy exited <code>: <error>`, taken from the envelope's `error` or else the last
line of stderr. An agy advisor sees the brief and answer without a tool trace.
`permission_mode` is ignored, and `source_root` only feeds the sandbox profile. `AGENT_TEAM_AGY_READ_ONLY=seatbelt` or `rules` forces one read-only guard, for
tests.

`usage` is read from the envelope:

| Field | From |
|---|---|
| `duration_ms`, `turns`, `session_id` | `duration_seconds`, `num_turns`, `conversation_id` (null when agy rejected its arguments and printed `""`) |
| `tokens` | `usage.total_tokens`, which is input plus output without cache reads |
| `models` | One entry for `model`, with `input_tokens` (input plus cache reads), `output_tokens`, and `cost_usd: null` |
| `model` | The id agy resolved, from its log, else the brief's `model`; null when neither names one |
| `cost_usd` | `null`; agy reports tokens, not cost |

### mock

For tests. `run` reads a JSON script from `AGENT_TEAM_MOCK_SCRIPT` and prints it back with the
brief it received under `received`. A script with `by_member` answers per member, an array is
consumed one entry per call, and `{"hang": true}` never exits. It returns whatever `status` the
script gives it, so it can return `delegating` without the text parsing the vendor adapters do.

## Conformance

`test/conformance.js` exercises an adapter against the contract:

- `probe` exits `0` within 30 seconds.
- `capabilities` returns all four keys.
- `run` on a read-only brief leaves the git status, `HEAD` and refs of a git working directory
  unchanged. It cannot see a write that was reverted before the run ended.
- `run` returns a known `status`, a string `summary` on `ok`, and never `delegating` when
  `can_delegate` is false.
- A `delegating` result carries a non-empty `delegations` array whose entries each have a
  non-empty `to` and `task`.

A graceful `failed` passes, so a conformant adapter honours the contract; it has not
necessarily reached a model. To require a successful run against the real CLIs:

```bash
AGENT_TEAM_CONFORMANCE=codex,grok,copilot,agy npm test
```

`test/copilot-adapter.test.js` also runs the suite against copilot through
`test/fixtures/copilot-fake`, a stand-in built from GitHub's docs rather than captured from a
real run.

## Adding an adapter

1. Add an executable `adapters/<name>` that handles `probe`, `capabilities` and `run` as above.
2. Map `read_only` to the CLI's strongest read-only mode, and set the write mode explicitly
   rather than relying on the CLI's default.
3. If the CLI's tool names differ from Claude Code's, add `references/<name>-tools.md` and
   return `"tool_dialect": "<name>"` from `capabilities`.
4. Run the conformance suite against it.
