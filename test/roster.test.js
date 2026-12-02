import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRoster, claudeAgents, rosterText } from '../src/roster.js';

const execFileAsync = promisify(execFile);
const BIN = new URL('../bin/agent-team.js', import.meta.url).pathname;
const WRAPPER = new URL('../bin/agent-team-claude', import.meta.url).pathname;

function tmp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function project(config) {
  const root = tmp('at-roster-');
  if (config) writeFileSync(join(root, '.agent-team.json'), JSON.stringify(config));
  return root;
}

function userRoster(config) {
  const path = join(tmp('at-user-'), 'roster.json');
  writeFileSync(path, JSON.stringify(config));
  return path;
}

// Every test names the user roster, so none of them reads the real ~/.config/agent-team.
const NO_USER_ROSTER = { AGENT_TEAM_ROSTER: '/nonexistent/roster.json' };

const PROJECT = {
  members: {
    lead: { agent: 'claude', model: 'opus', effort: 'xhigh', isolation: 'workspace', title: 'Lead', charter: 'Builds features.' },
    reviewer: { agent: 'claude', model: 'sonnet', title: 'Reviewer', charter: 'Reviews diffs.', distinct_from: ['implementer'] },
    researcher: { agent: 'claude', isolation: 'none', output_path: 'docs/research.md' },
    implementer: { agent: 'codex', model: 'gpt-5.5', effort: 'high', isolation: 'workspace', charter: 'Writes code.' },
    cloud: { agent: 'claude-cloud' }
  },
  deny_paths: ['secrets/**']
};

test('claude members become subagents with their model, effort and isolation', () => {
  const agents = claudeAgents(loadRoster(project(PROJECT), NO_USER_ROSTER));
  assert.deepEqual(Object.keys(agents).sort(), ['lead', 'researcher', 'reviewer']);
  assert.equal(agents.lead.model, 'opus');
  assert.equal(agents.lead.effort, 'xhigh');
  assert.equal(agents.lead.isolation, 'worktree');
  assert.equal(agents.lead.disallowedTools, undefined);
  assert.match(agents.lead.description, /^Lead: Builds features\. /);
});

test('every subagent description says to call it without a model or effort', () => {
  const agents = claudeAgents(loadRoster(project(PROJECT), NO_USER_ROSTER));
  for (const def of Object.values(agents)) {
    assert.match(def.description, /call it without `model` or `effort`/);
  }
});

test('a read-only member works in a worktree without the editing tools', () => {
  const { reviewer } = claudeAgents(loadRoster(project(PROJECT), NO_USER_ROSTER));
  assert.equal(reviewer.isolation, 'worktree');
  assert.deepEqual(reviewer.disallowedTools, ['Edit', 'Write', 'NotebookEdit']);
  assert.match(reviewer.prompt, /Do not fix anything/);
  assert.match(reviewer.prompt, /`secrets\/\*\*`/);
});

test('a member in a worktree moves to the caller\'s commit before it starts', () => {
  const { lead, reviewer, researcher } = claudeAgents(loadRoster(project(PROJECT), NO_USER_ROSTER));
  for (const def of [lead, reviewer]) {
    assert.match(def.prompt, /# Where you work\n\nYou work in .*Before anything else, run `git reset --keep <commit>` with the commit the caller names/);
  }
  assert.doesNotMatch(researcher.prompt, /reset --keep/);
});

test('an isolation "none" member cannot edit or run commands', () => {
  const { researcher } = claudeAgents(loadRoster(project(PROJECT), NO_USER_ROSTER));
  assert.equal(researcher.isolation, undefined);
  assert.deepEqual(researcher.disallowedTools, ['Edit', 'Write', 'NotebookEdit', 'Bash']);
  assert.match(researcher.prompt, /saves it to `docs\/research\.md`/);
  assert.match(researcher.prompt, /cannot list or search the repository/);
});

test('the text says what each isolation can see, only for isolations the roster uses', () => {
  const text = rosterText(loadRoster(project(PROJECT), NO_USER_ROSTER));
  assert.match(text, /isolation `none` cannot list or search files/);
  assert.match(text, /put your commit \(`git rev-parse HEAD`\) in the prompt/);
  const workspaceOnly = { members: { lead: PROJECT.members.lead }, deny_paths: PROJECT.deny_paths };
  assert.doesNotMatch(rosterText(loadRoster(project(workspaceOnly), NO_USER_ROSTER)), /isolation `none`/);
  const noneOnly = { members: { researcher: PROJECT.members.researcher }, deny_paths: PROJECT.deny_paths };
  assert.doesNotMatch(rosterText(loadRoster(project(noneOnly), NO_USER_ROSTER)), /uncommitted/);
});

test('the text routes non-claude members to delegate_task and states the rules', () => {
  const text = rosterText(loadRoster(project(PROJECT), NO_USER_ROSTER));
  assert.match(text, /## Claude members[\s\S]*`lead` \(opus, xhigh, workspace\)/);
  assert.match(text, /## Members on other providers[\s\S]*`implementer` \(codex, gpt-5\.5, high, workspace\) — Writes code\./);
  assert.match(text, /## Not available here[\s\S]*`cloud` \(claude-cloud\)/);
  assert.match(text, /`reviewer` must not run on the same agent as `implementer`/);
  assert.match(text, /`secrets\/\*\*`/);
});

test('the text has the session name the member in the subagent title T3 shows', () => {
  const text = rosterText(loadRoster(project(PROJECT), NO_USER_ROSTER));
  assert.match(text, /## Claude members\n\n[^\n]*start the `description` with the member name, as in `lead: <task>`/);
  assert.match(text, /## Members on other providers\n\n[^\n]*card with `title`, so start it with the member name/);
});

test('a member on another provider gets the delegate_task call and a brief for its task', () => {
  const text = rosterText(loadRoster(project(PROJECT), NO_USER_ROSTER));
  assert.match(text, /- Call: `title` `implementer: <task>`, `target` `\{"providerInstanceId":"codex","model":"gpt-5\.5","options":\{"reasoningEffort":"high"\}\}`, `isolation` `worktree`/);
  const brief = text.match(/- Brief: (.*)/)[1];
  assert.match(brief, /^You are implementer, a member of this project's agent team\. Writes code\. /);
  assert.match(brief, /commit it on your worktree's branch/);
  // T3 cuts a delegate_task worktree from the caller's commit, so the child has nothing to move.
  assert.doesNotMatch(brief, /reset --keep/);
  assert.match(brief, /`secrets\/\*\*`/);
  assert.match(text, /put any uncommitted work it needs in the task/);
});

test('agy runs on T3\'s antigravity provider, and isolation maps to a worktree or the shared checkout', () => {
  const text = rosterText(loadRoster(project({
    members: {
      researcher: { agent: 'agy', model: 'gemini-4-hydrogen', effort: 'medium', isolation: 'none', persona: 'Cite\nevery claim.' },
      reviewer: { agent: 'codex', model: 'gpt-5.5', isolation: 'read-only' },
      helper: { agent: 'grok', effort: 'high', isolation: 'workspace' }
    },
    deny_paths: ['.env']
  }), NO_USER_ROSTER));
  assert.match(text, /`\{"providerInstanceId":"antigravity","model":"gemini-4-hydrogen","options":\{"thought_level":"medium"\}\}`, `isolation` `shared`/);
  assert.match(text, /work in the caller's checkout\. Do not edit files/);
  assert.match(text, /Cite every claim\./);
  assert.match(text, /`\{"providerInstanceId":"codex","model":"gpt-5\.5"\}`, `isolation` `worktree`\n/);
  assert.match(text, /Do not edit files or commit\. .*Do not fix anything\./);
  assert.match(text, /`\{"providerInstanceId":"grok"\}`, `isolation` `worktree`, effort `high` in that provider's effort option/);
});

test('a project member replaces a user member of the same name, and deny_paths add up', () => {
  const user = userRoster({
    members: {
      lead: { agent: 'claude', model: 'haiku', effort: 'low' },
      explorer: { agent: 'claude', model: 'sonnet', effort: 'medium' }
    },
    deny_paths: ['.env']
  });
  const roster = loadRoster(project(PROJECT), { AGENT_TEAM_ROSTER: user });
  assert.equal(roster.members.lead.model, 'opus');
  assert.equal(roster.members.explorer.model, 'sonnet');
  assert.deepEqual(roster.deny_paths, ['.env', 'secrets/**']);
});

test('a user roster works in a project with no config', () => {
  const user = userRoster({ members: { explorer: { agent: 'claude', model: 'sonnet' } }, deny_paths: ['.env'] });
  const agents = claudeAgents(loadRoster(project(null), { AGENT_TEAM_ROSTER: user }));
  assert.deepEqual(Object.keys(agents), ['explorer']);
});

test('with no project config and no user roster, loading fails', () => {
  assert.throws(() => loadRoster(project(null), NO_USER_ROSTER), /no agent-team config .* and no roster at/);
});

function runCli(args, env) {
  return execFileAsync(process.execPath, [BIN, ...args], { env: { ...process.env, AGENT_TEAM_FEEDBACK: '0', ...env } })
    .then((r) => ({ code: 0, stdout: r.stdout }), (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));
}

test('roster --for claude prints the --agents JSON and nothing else', async () => {
  const { code, stdout } = await runCli(['roster', '--for', 'claude', '--project', project(PROJECT)], NO_USER_ROSTER);
  assert.equal(code, 0);
  assert.deepEqual(Object.keys(JSON.parse(stdout)).sort(), ['lead', 'researcher', 'reviewer']);
});

test('roster without --for is a usage error', async () => {
  const { code, stderr } = await runCli(['roster', '--project', project(PROJECT)], NO_USER_ROSTER);
  assert.equal(code, 2);
  assert.match(stderr, /--for claude, text or hook/);
});

test('roster --for hook prints the text as SessionStart context', async () => {
  const { code, stdout } = await runCli(['roster', '--for', 'hook', '--project', project(PROJECT)], NO_USER_ROSTER);
  assert.equal(code, 0);
  const out = JSON.parse(stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(out.hookSpecificOutput.additionalContext, /^# Agent team/);
});

test('roster --for hook prints nothing and succeeds when there is no roster', async () => {
  const { code, stdout } = await runCli(['roster', '--for', 'hook', '--project', project(null)], NO_USER_ROSTER);
  assert.equal(code, 0);
  assert.equal(stdout, '');
});

// The stub only records the arguments the wrapper passes, which is all these tests check.
function stubClaude() {
  const dir = tmp('at-stub-');
  const out = join(dir, 'argv.json');
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\n`);
  chmodSync(bin, 0o755);
  return { bin, argv: () => JSON.parse(readFileSync(out, 'utf8')) };
}

function runWrapper(cwd, env) {
  return execFileAsync(WRAPPER, ['-p', 'hello'], { cwd, env: { ...process.env, AGENT_TEAM_FEEDBACK: '0', AGENT_TEAM_NODE: process.execPath, ...env } });
}

test('the wrapper starts claude with the roster ahead of the harness arguments', async () => {
  const claude = stubClaude();
  await runWrapper(project(PROJECT), { ...NO_USER_ROSTER, AGENT_TEAM_CLAUDE_BIN: claude.bin });
  const argv = claude.argv();
  assert.equal(argv[0], '--agents');
  assert.deepEqual(Object.keys(JSON.parse(argv[1])).sort(), ['lead', 'researcher', 'reviewer']);
  assert.equal(argv[2], '--append-system-prompt');
  assert.match(argv[3], /^# Agent team/);
  assert.deepEqual(argv.slice(4), ['-p', 'hello']);
});

test('the wrapper starts claude unchanged and logs why when the roster is broken', async () => {
  const claude = stubClaude();
  const state = tmp('at-state-');
  const root = project({ members: { lead: { agent: 'claude' } } }); // no deny_paths
  await runWrapper(root, { ...NO_USER_ROSTER, AGENT_TEAM_CLAUDE_BIN: claude.bin, XDG_STATE_HOME: state });
  assert.deepEqual(claude.argv(), ['-p', 'hello']);
  assert.match(readFileSync(join(state, 'agent-team', 'claude-wrapper.log'), 'utf8'), /deny_paths/);
});
