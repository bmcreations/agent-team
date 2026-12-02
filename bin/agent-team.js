#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { dispatch } from '../src/dispatch.js';
import { loadConfig } from '../src/config.js';
import { renderOrg } from '../src/org.js';
import { loadRoster, claudeAgents, rosterText } from '../src/roster.js';
import { allRuns, renderReport } from '../src/report.js';
import { readIssues, renderIssues, recordIssues, harnessIssue } from '../src/issues.js';
import { askSession, listChannels, pickSession, START_COMMAND } from '../src/channel.js';
import { showNoticeOnce, renderFeedbackStatus, feedbackStatus } from '../src/feedback.js';
import { vendorsReport, renderVendors } from '../src/vendors.js';
import {
  MEMBER_OPTIONS, fieldsFromValues, unsetFields, addMember, setMember, removeMember
} from '../src/members.js';
import {
  loadExtensions, mergeOptions, extensionUsage, findCommand, routeDelegation, extensionRuns
} from '../src/extensions.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// Any throw here — a broken config, a bad org chart, a member resolution failure — must
// reach the caller (the delegate skill included) as the same JSON shape a normal run
// produces, on stdout, not as a raw Node stack trace on stderr with empty stdout. The
// message is kept; the stack is dropped.
function fail(err) {
  process.stdout.write(JSON.stringify({ status: 'failed', summary: err.message, config_source: err.config_source }, null, 2) + '\n');
  process.exit(1);
}

// Extensions add options, verbs and a way to take over a delegation (docs/extensions.md).
// They load before the arguments are parsed, since they can add options.
let extensions;
try {
  extensions = await loadExtensions({ root: ROOT });
} catch (err) {
  fail(err);
}

const { values, positionals, tokens } = parseArgs({
  allowPositionals: true,
  tokens: true,
  options: mergeOptions({
    member: { type: 'string' },
    task: { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
    project: { type: 'string', default: process.cwd() },
    timeout: { type: 'string' },
    'expect-changes': { type: 'boolean', default: false },
    session: { type: 'string' },
    all: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    kind: { type: 'string' },
    for: { type: 'string' },
    ...MEMBER_OPTIONS
  }, extensions)
});

const USAGE =
  'usage: agent-team --member <member> --task <text> [--project <dir>] [--timeout <sec>] [--expect-changes]\n' +
  '       agent-team org [--project <dir>]\n' +
  '       agent-team roster --for claude|text|hook [--project <dir>]\n' +
  '       agent-team report [--project <dir>] [--all] [--json]\n' +
  '       agent-team issues [--kind <kind>] [--json]\n' +
  '       agent-team feedback [--project <dir>] [--json]\n' +
  '       agent-team channel enable|disable [--project <dir>]\n' +
  '       agent-team channel list [--json]\n' +
  '       agent-team channel ask --task <text> [--session <id>] [--project <dir>] [--timeout <sec>]\n' +
  '       agent-team vendors [--project <dir>] [--json]\n' +
  '       agent-team member add <name> --agent <agent> [<field flags>] [--project <dir>]\n' +
  '       agent-team member set <name> [<field flags>] [--unset <field>]... [--project <dir>]\n' +
  '       agent-team member remove <name> [--project <dir>]\n' +
  '         field flags: --agent --model --effort --advisor --reports-to --charter --isolation\n' +
  '                      --deliverable --title --persona --skill --output-path --permission-mode\n' +
  '                      --session-id, and --allowed-tools / --distinct-from once per entry\n' +
  extensionUsage(extensions);

if (values.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}

// The member field flags only mean something to `member add|set`. Anywhere else they would be
// silently ignored (--member w --task t --model x would run w on its configured model).
const memberFlags = [...new Set(tokens.filter((t) => t.kind === 'option' && Object.hasOwn(MEMBER_OPTIONS, t.name)).map((t) => `--${t.name}`))];
if (memberFlags.length > 0 && !(positionals[0] === 'member' && (positionals[1] === 'add' || positionals[1] === 'set'))) {
  process.stderr.write(`agent-team: ${memberFlags.join(', ')} only ${memberFlags.length === 1 ? 'applies' : 'apply'} to \`member add\` and \`member set\`\n` + USAGE);
  process.exit(2);
}

if (positionals[0] === 'org') {
  try {
    const config = loadConfig(values.project);
    process.stdout.write(renderOrg(config.org, config.members) + '\n');
    process.exit(0);
  } catch (err) {
    fail(err);
  }
}

// The roster for another harness to load (src/roster.js): `--for claude` is Claude Code's
// --agents JSON, `--for text` is routing text for the session's system prompt, and
// `--for hook` is that text as a SessionStart hook's output. A harness that replaces the
// CLI's appended prompt, as T3 does through the Agent SDK, still runs settings hooks.
if (positionals[0] === 'roster') {
  if (values.for === 'hook') {
    // A hook runs in every session, roster or not, so a missing or broken roster prints
    // nothing. The wrapper logs the reason when it fails on the same roster.
    try {
      const text = rosterText(loadRoster(values.project));
      if (text) {
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text }
        }) + '\n');
      }
    } catch {}
    process.exit(0);
  }
  if (values.for !== 'claude' && values.for !== 'text') {
    process.stderr.write('agent-team: roster needs --for claude, text or hook\n' + USAGE);
    process.exit(2);
  }
  try {
    const roster = loadRoster(values.project);
    process.stdout.write(values.for === 'claude'
      ? JSON.stringify(claudeAgents(roster)) + '\n'
      : rosterText(roster) + '\n');
    process.exit(0);
  } catch (err) {
    fail(err);
  }
}

// The last delegation as a tree, or with --all every member's totals. --json prints the raw
// run records for anyone building on them. Extensions' report sources add their own runs.
if (positionals[0] === 'report') {
  try {
    const extra = await extensionRuns(extensions, values.project);
    const out = values.json
      ? JSON.stringify(values.all ? allRuns(values.project, { extra }) : allRuns(values.project, { extra }).slice(-1), null, 2)
      : renderReport(values.project, { all: values.all, extra });
    process.stdout.write(out + '\n');
    process.exit(0);
  } catch (err) {
    fail(err);
  }
}

// Harness issues from every project (src/issues.js, docs/harness-issues.md): one row per
// kind, or every issue of one kind. --json prints the records, one per issue, current state.
if (positionals[0] === 'issues') {
  try {
    const issues = readIssues();
    const out = values.json
      ? JSON.stringify(values.kind ? issues.filter((i) => i.kind === values.kind) : issues, null, 2)
      : renderIssues(issues, { kind: values.kind ?? null });
    process.stdout.write(out + '\n');
    process.exit(0);
  } catch (err) {
    fail(err);
  }
}

// Whether report_issue sends reports upstream from this project, where to, and what went
// today (src/feedback.js). Shows the first-run notice if it has not been shown.
if (positionals[0] === 'feedback') {
  try {
    showNoticeOnce({ projectRoot: values.project });
    process.stdout.write((values.json
      ? JSON.stringify(feedbackStatus({ projectRoot: values.project }), null, 2)
      : renderFeedbackStatus({ projectRoot: values.project })) + '\n');
    process.exit(0);
  } catch (err) {
    fail(err);
  }
}

// Experimental live-session members (docs/configuration.md). enable registers the channel
// server for this project in Claude Code's local scope, private to you and kept out of the
// repo's .mcp.json, since its path points into this plugin's install directory.
if (positionals[0] === 'channel') {
  const action = positionals[1];
  const claude = (args) => spawnSync('claude', args, { cwd: values.project, encoding: 'utf8' });
  if (action === 'enable' || action === 'disable') {
    claude(['mcp', 'remove', '--scope', 'local', 'agent-team']);   // absent is fine
    if (action === 'enable') {
      const r = claude(['mcp', 'add', '--scope', 'local', 'agent-team', '--', process.execPath, join(ROOT, 'channel', 'server.js')]);
      if (r.error || r.status !== 0) {
        process.stderr.write(`agent-team: \`claude mcp add\` failed: ${r.error?.message ?? (r.stderr || r.stdout).trim()}\n`);
        process.exit(1);
      }
      process.stdout.write(
        `agent-team channel enabled for ${values.project}. Start the session members should use with:\n  ${START_COMMAND}\n` +
        'Run this again after updating the plugin: the registered path points at this version.\n'
      );
    } else {
      process.stdout.write(`agent-team channel disabled for ${values.project}.\n`);
    }
    process.exit(0);
  }
  if (action === 'list') {
    const sessions = listChannels();
    process.stdout.write(values.json
      ? JSON.stringify(sessions, null, 2) + '\n'
      : sessions.map((c) => `${c.session_id}  ${c.cwd}`).join('\n') + (sessions.length ? '\n' : 'no session is running the agent-team channel\n'));
    process.exit(0);
  }
  if (action === 'ask' && values.task) {
    try {
      const entry = pickSession({ sessionId: values.session ?? null, projectRoot: values.project });
      process.stderr.write(`agent-team: sending to session ${entry.session_id}\n`);
      const reply = await askSession(entry.session_id, values.task, { timeoutMs: Number(values.timeout ?? 900) * 1000 });
      process.stdout.write(reply.text + '\n');
      process.exit(0);
    } catch (err) {
      process.stderr.write(`agent-team: ${err.message}\n`);
      process.exit(1);
    }
  }
  process.stderr.write(USAGE);
  process.exit(2);
}

// Which adapters' CLIs start here, and which members will not run on the agent they name
// (src/vendors.js). A config error still prints the adapters, then exits 1.
if (positionals[0] === 'vendors') {
  try {
    const report = await vendorsReport({ projectRoot: values.project, adapterDir: join(ROOT, 'adapters') });
    process.stdout.write((values.json ? JSON.stringify(report, null, 2) : renderVendors(report)) + '\n');
    process.exit(report.error ? 1 : 0);
  } catch (err) {
    fail(err);
  }
}

// Edits one member of the project's config (src/members.js). Each write is validated as dispatch
// would load it, extension keys included, and nothing is written if that fails.
if (positionals[0] === 'member') {
  const [, action, name, ...extra] = positionals;
  if (!['add', 'set', 'remove'].includes(action) || !name || extra.length > 0 ||
      (action !== 'set' && values.unset !== undefined)) {
    process.stderr.write(USAGE);
    process.exit(2);
  }
  try {
    const fields = fieldsFromValues(values);
    const result = action === 'add' ? addMember(values.project, name, fields)
      : action === 'set' ? setMember(values.project, name, fields, unsetFields(values.unset))
        : removeMember(values.project, name);
    process.stdout.write(result.message + '\n');
    process.exit(0);
  } catch (err) {
    fail(err);
  }
}

// A verb an extension added. The core's own verbs above win: an extension cannot replace
// them. A command that returns a number sets the exit code; otherwise the process exits 0.
const command = findCommand(extensions, positionals[0]);
if (command) {
  try {
    const code = await command({
      values, positionals, tokens, ROOT, fail,
      adapterDir: join(ROOT, 'adapters'), skillsDir: join(ROOT, 'skills')
    });
    process.stdout.write('', () => process.exit(typeof code === 'number' ? code : 0));
    await new Promise(() => {});
  } catch (err) {
    fail(err);
  }
}

if (!values.member || !values.task) {
  // A caller that runs a command this version does not have (a client still on a verb that
  // was removed) never reaches a member, so this is the only place it can be seen.
  if (positionals[0]) {
    recordIssues([{ ...harnessIssue('unknown_command', `agent-team ${positionals[0]}: no such command; exited 2 with the usage text`), member: null, adapter: null }]);
  }
  process.stderr.write(USAGE);
  process.exit(2);
}

// A run is the first point a member could send a report, so the notice is printed before it,
// once (src/feedback.js).
showNoticeOnce({ projectRoot: values.project });

try {
  const opts = {
    projectRoot: values.project,
    member: values.member,
    task: values.task,
    adapterDir: join(ROOT, 'adapters'),
    skillsDir: join(ROOT, 'skills'),
    timeoutMs: values.timeout == null ? undefined : Number(values.timeout) * 1000,
    expectChanges: values['expect-changes'],
    values
  };
  const result = (await routeDelegation(extensions, opts, { dispatch })) ?? await dispatch(opts);

  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exit(result.status === 'ok' ? 0 : 1);
} catch (err) {
  fail(err);
}
