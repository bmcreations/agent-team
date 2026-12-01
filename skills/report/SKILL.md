---
name: report
description: Use when the user asks how a delegation went — which members ran, on which models, how long, what it cost, and whether they called the advisor. Prints the last delegation as a tree, or per-member totals.
user-invocable: true
argument-hint: "[--all]"
allowed-tools: [Bash]
---

# Delegation report

Run the report for the current project. It also includes runs that an installed extension records. Pass `--all` through if the user asked for totals across runs.

The command below writes the plugin's install directory as `<plugin-root>`: two levels above
this skill's directory (`skills/report/` in the plugin), the directory that holds
`bin/agent-team.js`. Claude Code fills in this skill's directory here: `${CLAUDE_SKILL_DIR}`.
Copilot CLI and Codex show the skill's path when they load it. Replace `<plugin-root>` with the
absolute path before you run the command; it is a placeholder, not a shell variable.

```bash
node "<plugin-root>/bin/agent-team.js" report $ARGUMENTS
```

Show the output to the user in a code block, unchanged. Then add at most two sentences on anything that stands out: a failed or timed-out member (the `not ok` list under the table gives each one's reason), a member far costlier than the rest, advisor calls at zero for a member that has an advisor set, or a harness issue listed under the table (`agent-team issues` groups them across runs).

Do not:
- Recompute or reformat the table.
- Read the run log file directly. The CLI handles torn lines and finds the log for every worktree of the repo.
- Treat a missing row as a member that did nothing. Only delegations run through agent-team are logged; a member played by an interactive session never appears.
