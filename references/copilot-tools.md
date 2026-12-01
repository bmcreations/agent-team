# Copilot Tool Mapping

Skills in this library are written against Claude Code's tool names. Use your
native equivalent for each.

| Skill references | What to use |
|---|---|
| `Read` | `view` |
| `Write` | `create` |
| `Edit` | `edit`, or `apply_patch` if that is the edit tool you have |
| `Bash` | `bash` (or `powershell` on Windows) |
| `Grep` | `grep` (or `rg`) |
| `Glob` | `glob` |
| `WebFetch` | none: URL access is denied in agent-team runs, so work from the repository |
| `TodoWrite` | your native plan or task-tracking tool, if you have one |
| `Skill` (invoke a skill) | the skill text is already inlined below; just follow it |
| `Task` / subagent dispatch | `task`, if you have it; otherwise do the work inline and say so |

A read-only run has only `view`, `glob` and `grep`: no shell, no file writes.

If a skill instructs you to use a tool you do not have, do the equivalent work
with what you do have and record the substitution in your result summary. Do not
silently skip the step.
