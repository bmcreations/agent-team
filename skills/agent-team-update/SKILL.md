---
name: agent-team-update
description: Use when agent-team is already set up in a project and the user wants to re-check which vendor CLIs are installed, add or remove a member, or move a member to another vendor, model or effort. Edits .agent-team.json through validated commands instead of by hand.
user-invocable: true
allowed-tools: [Bash, Read]
---

# Update an agent-team config

Every change goes through `agent-team member`, which validates the whole config the way a
delegation loads it and leaves the file untouched when that fails. Do not edit the JSON by hand.

Commands below write the plugin's install directory as `<plugin-root>`: two levels above this
skill's directory (`skills/agent-team-update/` in the plugin), the directory that holds
`bin/agent-team.js`. Claude Code fills in this skill's directory here: `${CLAUDE_SKILL_DIR}`.
Copilot CLI and Codex show the skill's path when they load it. Replace `<plugin-root>` with the
absolute path before you run a command; it is a placeholder, not a shell variable.

## Step 1 — check the vendors and the members

```bash
node "<plugin-root>/bin/agent-team.js" vendors
node "<plugin-root>/bin/agent-team.js" org
```

If `vendors` says there is no config, stop and point the user to `/agent-team-init`. If it
prints a config error, show the error. The `member` commands validate the whole file, so a
change only goes through if it also fixes that error.

Show the user:

- Each vendor CLI as `vendors` reports it. "binary found" means the CLI starts, not that it is
  logged in. The first real `/delegate` run against a member is what proves its credentials.
- Each member under "Members whose agent is unavailable", with what will happen: it runs on the
  `on_unavailable` fallback instead, or it will not run at all.
- Each member under "Members refused in a dispatch where a member in their distinct_from ran
  first". It shares an agent with a member it must differ from, so a delegation that already
  ran that member refuses it.

`claude-cloud` and `claude-session` are not local CLIs. `vendors` only probes them for members
that use them, and the probe checks environment variables or a running session.

## Step 2 — agree the changes

Ask what the user wants to change, then show each command you will run and wait for a yes.
Run nothing that writes until the user agrees.

```bash
node "<plugin-root>/bin/agent-team.js" member set <name> --agent codex --unset model --unset effort
node "<plugin-root>/bin/agent-team.js" member add <name> --agent <agent> --reports-to <manager> \
  --isolation read-only --deliverable review --charter "<what it is for>"
node "<plugin-root>/bin/agent-team.js" member remove <name>
```

The field flags are `--agent --model --effort --advisor --reports-to --charter --isolation
--deliverable --title --persona --skill --output-path --permission-mode --session-id`, plus
`--allowed-tools` and `--distinct-from`, given once per entry. `member set` replaces a list
field whole. `--unset <field>` removes a field.

When moving a member to another agent, check these with the user:

- `model` and `effort` are passed to the new CLI as written. A claude model ID on codex or grok
  fails on the first run, so set the new vendor's model or unset it to get that CLI's default.
- A non-Claude member with `advisor` set gets a dispatcher consultation through the local Claude CLI.
  `permission_mode` and `allowed_tools` only take effect on claude.
- `distinct_from` compares agents. Moving a reviewer onto the agent of a member in its
  `distinct_from` gets it refused in any delegation where that member ran first. `vendors` lists
  these after the change.
- A `claude-session` member runs in the owner's own session, which cannot enforce `deny_paths`
  or read-only. Say so before moving a member there.

`member remove` refuses while another member reports to it or names it in `distinct_from`.
Move or remove those first.

## Step 3 — apply and confirm

Run the agreed commands one at a time. A refusal prints `{"status": "failed", "summary": ...}`
and exits 1 without writing; show the summary and work out the fix with the user. Then confirm:

```bash
node "<plugin-root>/bin/agent-team.js" vendors
node "<plugin-root>/bin/agent-team.js" org
```

The first write re-formats the file as 2-space JSON with one key per line. Mention it if the
user keeps the file compact by hand.

## What this does not change

`deny_paths`, `defaults` and `cloud_allow_denied` have no command. Changing the denylist decides
what a third-party CLI may read, so leave it to the user to edit by hand.

A member that points at another team (`team`, `ref`, `member`) has no flags for those keys, so
adding one or changing where it points is a hand edit. `member set` can still change its
`charter`, `title` or `reports_to`, and `member remove` removes it.
