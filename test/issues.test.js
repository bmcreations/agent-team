import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, chmodSync, symlinkSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatch } from '../src/dispatch.js';
import { buildBrief } from '../src/brief.js';
import { readRuns, renderRun } from '../src/report.js';
import {
  takeMemberIssues, detectRoundIssues, readIssues, renderIssues, issuesPath, collectTreeIssues
} from '../src/issues.js';
import { version } from '../src/version.js';
import { answerOutcome } from '../src/delegation.js';

const execFileAsync = promisify(execFile);
const BIN = new URL('../bin/agent-team.js', import.meta.url).pathname;
const MOCK = new URL('../adapters/mock', import.meta.url).pathname;
const { seeds } = JSON.parse(readFileSync(new URL('./fixtures/harness-issues/seeds.json', import.meta.url), 'utf8'));

// Every test gets its own cache root, so the issues log it reads holds only its own lines.
function freshCache() {
  const root = mkdtempSync(join(tmpdir(), 'at-iss-cache-'));
  process.env.AGENT_TEAM_WORKSPACE_ROOT = root;
  return root;
}

// An adapters dir holding the mock and one adapter that exits 2 on `run` without printing
// anything, the way a client calling a removed command does.
function adapters() {
  const dir = mkdtempSync(join(tmpdir(), 'at-iss-adapters-'));
  copyFileSync(MOCK, join(dir, 'mock'));
  writeFileSync(join(dir, 'broken'), [
    '#!/usr/bin/env node',
    "const s = process.argv[2];",
    "if (s === 'probe') process.exit(0);",
    "if (s === 'capabilities') { process.stdout.write('{}\\n'); process.exit(0); }",
    "process.stderr.write('error: unknown command\\n'); process.exit(2);"
  ].join('\n'));
  chmodSync(join(dir, 'mock'), 0o755);
  chmodSync(join(dir, 'broken'), 0o755);
  return dir;
}

function project(scripted, { members, defaults = {}, denyPaths = ['credentials/**'] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'at-iss-'));
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { stdio: 'pipe' });
  git('config', 'user.email', 't@e.com');
  git('config', 'user.name', 'T');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(root, '.claude'), { recursive: true });
  mkdirSync(join(root, 'credentials'), { recursive: true });
  writeFileSync(join(root, 'app.js'), 'ok\n');
  writeFileSync(join(root, 'credentials', 'key.p8'), 'SECRET\n');
  writeFileSync(join(root, '.claude', 'agent-team.json'), JSON.stringify({
    members, deny_paths: denyPaths, defaults: { on_unavailable: 'mock', ...defaults }
  }));
  const script = join(root, 'script.json');
  writeFileSync(script, JSON.stringify(scripted));
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return { root, script };
}

const run = (root, script, member, extra = {}) => dispatch({
  projectRoot: root, member, task: 'go', adapterDir: extra.adapterDir ?? adapters(),
  env: { AGENT_TEAM_MOCK_SCRIPT: script }, ...extra
});

const block = (entries) => '```harness_issues\n' + JSON.stringify(entries, null, 2) + '\n```';
const quiet = async (fn) => {
  const warn = console.warn;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
};

test('a trailing harness_issues block is read off the summary and removed from it', () => {
  const { summary, issues } = takeMemberIssues({
    summary: `Reviewed the change.\n\n${block([seeds[7].report])}\n`
  });
  assert.equal(summary, 'Reviewed the change.');
  assert.equal(issues.length, 1);
  assert.equal(issues[0].kind, 'branch_naming');
  assert.equal(issues[0].source, 'member');
  assert.match(issues[0].message, /^Tried: Opened a PR.*Blocked: Worker branches/);
  assert.equal(issues[0].suggested_fix, 'Let the config set a branch name template.');
});

test('every seed roadblock parses as a member report with its kind', () => {
  const { issues } = takeMemberIssues({ summary: `done\n${block(seeds.map((s) => s.report))}` });
  assert.deepEqual(issues.map((i) => i.kind), seeds.map((s) => s.report.kind));
});

test('a block that does not end the answer is left in it and not read', () => {
  const text = `Here is the format:\n${block([seeds[0].report])}\nand that is all.`;
  const { summary, issues } = takeMemberIssues({ summary: text });
  assert.equal(summary, text);
  assert.deepEqual(issues, []);
});

test('a block that is not a JSON array is reported as unparsed, not dropped', () => {
  const { summary, issues } = takeMemberIssues({ summary: 'ok\n```harness_issues\n{"tried": oops}\n```' });
  assert.equal(summary, 'ok');
  assert.equal(issues.length, 1);
  assert.equal(issues[0].kind, 'member_report_unparsed');
  assert.equal(issues[0].source, 'harness');
});

test('a bad kind becomes member_report; empty entries are skipped; at most ten are kept', () => {
  const entries = [
    { kind: '../../etc', tried: 'a' }, {}, null, 'text',
    ...Array.from({ length: 20 }, (_, i) => ({ tried: `t${i}` }))
  ];
  const { issues } = takeMemberIssues({ summary: block(entries) });
  assert.equal(issues.length, 10);
  assert.equal(issues[0].kind, 'member_report');
});

test('a manager that adds the block to a delegation answer still delegates', () => {
  const brief = { can_delegate: true };
  const answer = '```json\n{"status":"delegating","delegations":[{"to":"ios","task":"a"}]}\n```\n\n' +
    block([seeds[0].report]);
  const out = answerOutcome(answer, brief);
  assert.equal(out.status, 'delegating');
  assert.deepEqual(out.delegations, [{ to: 'ios', task: 'a' }]);
  assert.deepEqual(takeMemberIssues(out).issues.map((i) => i.kind), ['delegation_budget_exhausted']);
  // A deliverable that quotes a delegation and ends with the block is still a malformed delegation.
  assert.equal(answerOutcome(`see {"status":"delegating"}\n${block([])}`, brief).status, 'failed');
});

test('an adapter may report structured harness_issues instead of a block', () => {
  const { issues } = takeMemberIssues({ summary: 'fine', harness_issues: [{ kind: 'x_y', blocked: 'b' }] });
  assert.deepEqual(issues.map((i) => i.kind), ['x_y']);
});

test('dispatch detects timeouts, adapter failures and refused tool calls on a round', () => {
  assert.equal(detectRoundIssues({ status: 'timeout', summary: 'adapter timed out after 900000ms' })[0].kind, 'member_timeout');
  assert.equal(detectRoundIssues({ status: 'failed', timed_out: true, summary: 'claude timed out after 900000ms' })[0].kind, 'member_timeout');
  assert.equal(detectRoundIssues({ status: 'failed', adapter_failure: 'exit', summary: 'adapter exited 2' })[0].kind, 'adapter_exit');
  const denied = detectRoundIssues({ status: 'ok', permission_denials: ['Bash', 'Bash', 'Edit'] });
  assert.equal(denied[0].kind, 'permission_denied');
  assert.match(denied[0].message, /3 tool call\(s\) refused: Bash, Edit/);
  assert.deepEqual(detectRoundIssues({ status: 'ok', summary: 'fine' }), []);
});

test('the brief asks for the block, and tells a manager to keep it out of a delegation answer', () => {
  const base = {
    task: 'T', cwd: '/w', denyPaths: ['**/.env*'],
    resolved: { member: 'm', agent: 'mock', reports: [], isolation: 'workspace', deliverable: 'diff' }
  };
  const worker = buildBrief(base).task;
  assert.match(worker, /# Harness issues/);
  assert.match(worker, /```harness_issues/);
  assert.ok(worker.indexOf('# Harness issues') < worker.indexOf('# Task'), 'before the task');
  assert.doesNotMatch(worker, /delegation answer/);
  const lead = buildBrief({ ...base, resolved: { ...base.resolved, reports: ['w'] } }).task;
  assert.match(lead, /Never add it to a delegation answer/);
});

test('a member report reaches the result, the issues log and the run log, keyed by run id', async () => {
  freshCache();
  const { root, script } = project(
    { status: 'ok', summary: `Did the work.\n${block([seeds[7].report])}` },
    { members: { worker: { agent: 'mock', isolation: 'none' } } }
  );
  const r = await run(root, script, 'worker');
  assert.equal(r.status, 'ok');
  assert.equal(r.summary, 'Did the work.');
  assert.match(r.run_id, /^[0-9a-f]{8}$/);
  assert.equal(r.harness_issues.length, 1);
  const [line] = readIssues();
  assert.equal(line.v, 1);
  assert.equal(line.run_id, r.run_id);
  assert.equal(line.member, 'worker');
  assert.equal(line.adapter, 'mock');
  assert.equal(line.plugin_version, version);
  assert.equal(line.source, 'member');
  assert.equal(line.kind, 'branch_naming');
  assert.equal(line.id, r.harness_issues[0].id);
  assert.equal(r.harness_issues[0].project, undefined, 'the project path stays in the log, not the result');
  const [logged] = readRuns(root);
  assert.equal(logged.run_id, r.run_id);
  assert.match(renderRun(logged), /harness issues \(1\), run [0-9a-f]{8}/);
  assert.match(renderRun(logged), /- worker branch_naming \(member\): Tried: Opened a PR/);
});

test('seed 1: a team that spends the budget is recorded as delegation_budget_exhausted', async () => {
  freshCache();
  const { root, script } = project({
    by_member: {
      lead: [
        { status: 'delegating', delegations: [{ to: 'ios', task: 'a' }, { to: 'android', task: 'b' }] },
        { status: 'ok', summary: 'synthesized' }
      ],
      ios: { status: 'ok', summary: 'ios done' },
      android: { status: 'ok', summary: 'android done' }
    }
  }, {
    members: {
      lead: { agent: 'mock', isolation: 'none' },
      ios: { agent: 'mock', isolation: 'none', reports_to: 'lead' },
      android: { agent: 'mock', isolation: 'none', reports_to: 'lead' }
    },
    defaults: { max_delegations: 2 }
  });
  const r = await run(root, script, 'lead');
  const spent = r.harness_issues.filter((i) => i.kind === 'delegation_budget_exhausted');
  // The tree is walked from the root: lead lost its synthesis round, android never ran.
  assert.deepEqual(spent.map((i) => i.member), ['lead', 'android']);
  assert.match(spent[0].message, /ran out before this member's next round, at depth 0/);
  assert.match(spent[1].message, /max_delegations \(2\) ran out before this member's first round, at depth 1/);
  assert.match(spent[1].suggested_fix, /min\(parent remaining, team cap\)/);
});

test('seed 2: a member killed at the timeout is recorded as member_timeout', async () => {
  freshCache();
  const { root, script } = project({ hang: true }, { members: { explorer: { agent: 'mock', isolation: 'none' } } });
  const r = await run(root, script, 'explorer', { timeoutMs: 1500 });
  assert.equal(r.status, 'timeout');
  assert.deepEqual(r.harness_issues.map((i) => i.kind), ['member_timeout']);
  assert.match(r.harness_issues[0].message, /timed out after 1500ms/);
});

test('seeds 3 and 4: dropped symlinks and unmatched deny_paths, the latter once per run', async () => {
  freshCache();
  const { root, script } = project({
    by_member: {
      lead: [
        { status: 'delegating', delegations: [{ to: 'a', task: 'x' }, { to: 'b', task: 'y' }] },
        { status: 'ok', summary: 'done' }
      ],
      a: { status: 'ok', summary: 'a' },
      b: { status: 'ok', summary: 'b' }
    }
  }, {
    members: {
      lead: { agent: 'mock', isolation: 'read-only', deliverable: 'decision' },
      a: { agent: 'mock', isolation: 'read-only', reports_to: 'lead' },
      b: { agent: 'mock', isolation: 'read-only', reports_to: 'lead' }
    },
    denyPaths: ['credentials/**', 'ios/Secrets/**']
  });
  mkdirSync(join(root, 'skills'));
  symlinkSync('../app.js', join(root, 'skills', 'linked'));
  execFileSync('git', ['-C', root, 'add', '-A']);
  execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'link']);
  const r = await quiet(() => run(root, script, 'lead'));
  const kinds = r.harness_issues.map((i) => i.kind);
  assert.equal(kinds.filter((k) => k === 'unmatched_deny_paths').length, 1, 'one per run, not one per member');
  assert.equal(kinds.filter((k) => k === 'dropped_symlinks').length, 1);
  const unmatched = readIssues().find((i) => i.kind === 'unmatched_deny_paths');
  assert.deepEqual(unmatched.details, { entries: ['ios/Secrets/**'] });
});

test('seed 5: an adapter that exits before printing a result is recorded as adapter_exit', async () => {
  freshCache();
  const { root, script } = project({}, { members: { t3: { agent: 'broken', isolation: 'none' } } });
  const r = await run(root, script, 't3');
  assert.equal(r.status, 'failed');
  const [issue] = r.harness_issues;
  assert.equal(issue.kind, 'adapter_exit');
  assert.equal(issue.adapter, 'broken');
  assert.match(issue.message, /adapter exited 2/);
  assert.match(issue.details.stderr_tail, /unknown command/);
});

test('seed 5 through the CLI: a removed command is recorded as unknown_command', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'at-iss-cli-'));
  const env = { ...process.env, AGENT_TEAM_WORKSPACE_ROOT: cache };
  const r = await execFileAsync(process.execPath, [BIN, 'acp'], { env }).catch((e) => e);
  assert.equal(r.code, 2);
  const prev = process.env.AGENT_TEAM_WORKSPACE_ROOT;
  process.env.AGENT_TEAM_WORKSPACE_ROOT = cache;
  try {
    const [issue] = readIssues();
    assert.equal(issue.kind, 'unknown_command');
    assert.match(issue.message, /agent-team acp: no such command/);
  } finally {
    process.env.AGENT_TEAM_WORKSPACE_ROOT = prev;
  }
});

test('seeds 6 and 7: a throw before the member runs is recorded as dispatch_error', async () => {
  freshCache();
  const skill = project({ status: 'ok' }, { members: { w: { agent: 'mock', isolation: 'none', skill: 'project-skill' } } });
  await assert.rejects(run(skill.root, skill.script, 'w', { skillsDir: mkdtempSync(join(tmpdir(), 'at-iss-skills-')) }));
  const distinct = project({
    by_member: { lead: { status: 'delegating', delegations: [{ to: 'a', task: 'x' }] } }
  }, {
    members: {
      lead: { agent: 'mock', isolation: 'none' },
      a: { agent: 'mock', isolation: 'none', reports_to: 'lead', distinct_from: ['lead'] }
    }
  });
  await assert.rejects(run(distinct.root, distinct.script, 'lead'));
  const errors = readIssues().filter((i) => i.kind === 'dispatch_error');
  assert.equal(errors.length, 2);
  assert.match(errors[0].message, /binds skill "project-skill" but .* is missing/);
  assert.match(errors[1].message, /distinct_from/);
  assert.equal(readRuns(distinct.root)[0].run_id, errors[1].run_id);
});

test('a fallback to another agent is recorded as agent_fallback', async () => {
  freshCache();
  const { root, script } = project({ status: 'ok', summary: 'done' }, { members: { w: { agent: 'nosuch', isolation: 'none' } } });
  const r = await run(root, script, 'w');
  assert.deepEqual(r.harness_issues.map((i) => i.kind), ['agent_fallback']);
  assert.match(r.harness_issues[0].message, /agent "nosuch" unavailable; fell back to "mock"/);
});

test('readIssues keeps the last line per id, merged over the first, and skips torn lines', () => {
  freshCache();
  mkdirSync(join(issuesPath(), '..'), { recursive: true });
  appendFileSync(issuesPath(), [
    JSON.stringify({ v: 1, id: 'a', at: '2026-11-28T10:00:00.000Z', kind: 'member_timeout', message: 'm', source: 'harness' }),
    '{"torn": ',
    JSON.stringify({ v: 1, id: 'a', sent: { at: '2026-11-28T10:01:00.000Z', sink: 'local' } }),
    ''
  ].join('\n'));
  const [a] = readIssues();
  assert.equal(a.kind, 'member_timeout');
  assert.equal(a.sent.sink, 'local');
});

test('`agent-team issues` groups by kind with a count and the last time seen', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'at-iss-cli-'));
  mkdirSync(join(cache, 'agent-team'), { recursive: true });
  const line = (id, at, kind, message) => JSON.stringify({ v: 1, id, at, run_id: 'r', member: 'm', plugin_version: version, adapter: 'claude', kind, message, suggested_fix: 'f', source: 'harness' });
  writeFileSync(join(cache, 'agent-team', 'issues.jsonl'), [
    line('1', '2026-11-28T09:00:00.000Z', 'member_timeout', 'first timeout'),
    line('2', '2026-11-28T11:00:00.000Z', 'member_timeout', 'second timeout'),
    line('3', '2026-11-28T10:00:00.000Z', 'dropped_symlinks', '7 tracked symlink(s) dropped')
  ].join('\n') + '\n');
  const env = { ...process.env, AGENT_TEAM_WORKSPACE_ROOT: cache };
  const { stdout } = await execFileAsync(process.execPath, [BIN, 'issues'], { env });
  const rows = stdout.split('\n');
  const timeout = rows.find((r) => r.startsWith('member_timeout'));
  assert.match(timeout, /member_timeout\s+2\s+2026-11-28 11:00\s+harness\s+second timeout/);
  assert.ok(rows.indexOf(timeout) < rows.findIndex((r) => r.startsWith('dropped_symlinks')), 'most recent first');
  const one = await execFileAsync(process.execPath, [BIN, 'issues', '--kind', 'dropped_symlinks'], { env });
  assert.match(one.stdout, /7 tracked symlink\(s\) dropped/);
  assert.doesNotMatch(one.stdout, /timeout/);
  const json = JSON.parse((await execFileAsync(process.execPath, [BIN, 'issues', '--json'], { env })).stdout);
  assert.equal(json.length, 3);
});

test('renderIssues says where the log is when it is empty', () => {
  freshCache();
  assert.match(renderIssues([]), /No harness issues logged yet/);
});

test('collectTreeIssues tags each issue with its member and adapter', () => {
  const tree = {
    member: 'lead', agent: 'claude', harness_issues: [{ kind: 'a', source: 'member', message: 'x' }],
    delegated: [{ member: 'team', delegated: [{ member: 'w', agent: 'codex', harness_issues: [{ kind: 'b', source: 'harness', message: 'y' }], delegated: [] }] }]
  };
  assert.deepEqual(collectTreeIssues(tree).map((i) => [i.member, i.adapter, i.kind]), [['lead', 'claude', 'a'], ['w', 'codex', 'b']]);
});
