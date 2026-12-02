---
name: delegate
description: Use when a task should be handled by a specific team member rather than inline — implementation, review, research, red-teaming, or QA. Routes the task to whichever agent the project's config assigns to that member.
user-invocable: true
argument-hint: "<member> <task description>"
allowed-tools: [Bash, Read]
---

# Delegate to a member

Run the task through the project's member configuration rather than picking an agent yourself.

Commands below write the plugin's install directory as `<plugin-root>`: two levels above this
skill's directory (`skills/delegate/` in the plugin), the directory that holds
`bin/agent-team.js`. Claude Code fills in this skill's directory here: `${CLAUDE_SKILL_DIR}`.
Copilot CLI and Codex show the skill's path when they load it. Replace `<plugin-root>` with the
absolute path before you run a command; it is a placeholder, not a shell variable.

## Step 1 — check the project is configured

```bash
node "<plugin-root>/bin/agent-team.js" org
```

This finds the config the way a run does: `.agent-team.json`, or `.claude/agent-team.json` in a
project set up before 0.7. If it fails with `no agent-team config`, stop and tell the user to run
`/agent-team-init`. Any other error is a broken config: show it to the user and stop.

## Step 2 — write the task as the whole job

Send the user's whole request as one task, through to its end: for a change people will see, that
is design options, the user's pick, the build, the user's sign-off on devices, and a pull request.
Do not split the job into a "plan only" run and a later "round 2" run, and do not add "no PRs",
"do not implement" or "stop at a plan" unless the user said so. Include what the user already decided, such
as rejected options and the reasons, so the team does not ask again.

## Step 3 — dispatch

```bash
node "<plugin-root>/bin/agent-team.js" --member <member> --task "<task>" [--expect-changes]
```

Add `--expect-changes` when the task asks for code to be written or changed (a fix, a feature,
a PR). The run is then reported `failed` if no member in it produced a diff, instead of `ok` from
a team that only planned. Leave it off for reviews, research and questions, and for a run that should stop to ask the
user to choose between options.

## Step 4 — report

The command returns one JSON object. Report to the user:

- `summary`, and `findings` if present
- `checked_sound` if present — a red-team run reporting only problems gives no coverage signal
- `warning` if the member fell back to another agent, stated plainly
- `agent`, so the user knows who did the work
- `artifacts.diff` — a `workspace` member's change, **not applied** to the user's checkout. On an
  `ok` run the workspace is deleted, so this diff is the only copy; `artifacts.branch` names a
  branch in that deleted clone. On `failed` or `timeout`, `workspace.dir` still holds the clone.
- `unmatchedDenyPaths`, if present and non-empty — these deny_paths entries did not win
  arbitration for any file in this repo (either matched nothing, or lost to a more specific
  overlapping entry) — confirm you meant them. Expected when a config is reused across projects.
- `droppedSymlinks`, if present and non-empty — these tracked symlinks were removed from the
  workspace; if the member's task needed one, that is why it failed.
- `harness_issues`, if present and non-empty — roadblocks in agent-team itself, not in the
  user's repo: one line each with its `kind` and `suggested_fix`. They are already logged;
  `agent-team issues` lists them across runs.

If the command printed `agent-team: harness feedback is on.` on stderr, show the user that
notice word for word. It is printed once, the first time, and says what agent-team sends
upstream and how to turn it off.

If the user asks how long it took, what it cost, or whether members used the advisor, point them
to `/delegation`. Do not add those numbers up from the JSON yourself.

Read `log_path` only if `status` is not `ok`, and grep it rather than reading it whole. It holds the
agent's full session output and will swamp your context.

## Do not

- Apply the diff. The user reviews it.
- Re-run a member that failed a `distinct_from` check by editing the config to get past it. The
  constraint exists so an agent does not review its own work.
- Name a member that is not in the config. Run `node "<plugin-root>/bin/agent-team.js" org` to see who exists.
