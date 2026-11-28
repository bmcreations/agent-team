import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const execFileAsync = promisify(execFile);
const BIN = new URL('../bin/agent-team.js', import.meta.url).pathname;

function project(config) {
  const root = mkdtempSync(join(tmpdir(), 'at-cli-'));
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'agent-team.json'), JSON.stringify(config));
  return root;
}

const GOOD = {
  members: {
    coo: { agent: 'mock', isolation: 'none' },
    marketer: { agent: 'mock', reports_to: 'coo', isolation: 'none' }
  },
  deny_paths: ['credentials/**'],
  defaults: { on_unavailable: 'mock' }
};

// A broken config that fails loadConfig's validation (no deny_paths) rather than one that
// crashes for some unrelated reason — this is what "org on a broken config" means here.
const BROKEN = {
  members: { coo: { agent: 'mock' } }
};

// Runs the real CLI as a subprocess (not an in-process import) so a raw, unhandled stack
// trace on stdout/stderr is actually observable the way an operator would see it.
// XDG_CACHE_HOME is pinned to a temp dir so the run log never lands in the real ~/.cache.
const CACHE = mkdtempSync(join(tmpdir(), 'at-cli-cache-'));
function runCli(args) {
  return execFileAsync(process.execPath, [BIN, ...args], { env: { ...process.env, XDG_CACHE_HOME: CACHE, AGENT_TEAM_FEEDBACK: '0' } }).then(
    (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
    (e) => ({ code: e.code, stdout: e.stdout ?? '', stderr: e.stderr ?? '' })
  );
}

test('--expect-changes turns an ok run with no diff into exit 1', async () => {
  const root = project(GOOD);
  const script = join(root, 'mock.json');
  writeFileSync(script, JSON.stringify({ status: 'ok', summary: 'planned it' }));
  const env = { ...process.env, XDG_CACHE_HOME: CACHE, AGENT_TEAM_FEEDBACK: '0', AGENT_TEAM_MOCK_SCRIPT: script };
  const cli = (extra) => execFileAsync(process.execPath,
    [BIN, '--member', 'coo', '--task', 'go', '--project', root, ...extra], { env }).then(
    (r) => ({ code: 0, stdout: r.stdout }), (e) => ({ code: e.code, stdout: e.stdout ?? '' }));
  const flagged = await cli(['--expect-changes']);
  assert.equal(flagged.code, 1);
  assert.equal(JSON.parse(flagged.stdout).status, 'failed');
  assert.equal((await cli([])).code, 0, 'without the flag the same run is ok');
});

test('an unknown --member gives exit 1 and parseable JSON on stdout naming the member', async () => {
  const root = project(GOOD);
  const { code, stdout, stderr } = await runCli([
    '--member', 'ghost', '--task', 'go', '--project', root
  ]);
  assert.equal(code, 1);
  assert.doesNotMatch(stdout, /at Object|at async|\.js:\d+:\d+/, 'stdout must not carry a raw stack trace');
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.status, 'failed');
  assert.match(parsed.summary, /ghost/);
  assert.equal(stderr, '');
});

test('a missing --member gives exit 2 and the usage string on stderr', async () => {
  const root = project(GOOD);
  const { code, stdout, stderr } = await runCli(['--task', 'go', '--project', root]);
  assert.equal(code, 2);
  assert.match(stderr, /^usage: agent-team/);
  assert.equal(stdout, '');
});

test('"org" on a good config gives exit 0 and prints the tree', async () => {
  const root = project(GOOD);
  const { code, stdout, stderr } = await runCli(['org', '--project', root]);
  assert.equal(code, 0);
  assert.match(stdout, /coo/);
  assert.match(stdout, /marketer/);
  assert.equal(stderr, '');
});

test('"org" on a broken config gives exit 1 and parseable JSON, not a stack trace', async () => {
  const root = project(BROKEN);
  const { code, stdout, stderr } = await runCli(['org', '--project', root]);
  assert.equal(code, 1);
  assert.doesNotMatch(stdout, /at Object|at async|\.js:\d+:\d+/, 'stdout must not carry a raw stack trace');
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.status, 'failed');
  assert.match(parsed.summary, /deny_paths/);
  assert.equal(stderr, '');
});

test('`agent-team report` prints a plain message, not JSON, when nothing has been logged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'at-cli-report-'));
  const prev = process.env.AGENT_TEAM_WORKSPACE_ROOT;
  process.env.AGENT_TEAM_WORKSPACE_ROOT = mkdtempSync(join(tmpdir(), 'at-cli-report-ws-'));
  try {
    const text = await runCli(['report', '--project', dir]);
    assert.equal(text.code, 0);
    assert.match(text.stdout, /No delegations logged/);
    const json = await runCli(['report', '--json', '--project', dir]);
    assert.deepEqual(JSON.parse(json.stdout), []);
  } finally {
    if (prev === undefined) delete process.env.AGENT_TEAM_WORKSPACE_ROOT;
    else process.env.AGENT_TEAM_WORKSPACE_ROOT = prev;
  }
});

test('--help prints the usage and exits 0 instead of crashing in parseArgs', async () => {
  const { code, stdout, stderr } = await runCli(['--help']);
  assert.equal(code, 0);
  assert.match(stdout, /^usage: agent-team --member/);
  assert.equal(stderr, '');
});

test('agent-team feedback prints the first-run notice once, and none when sending is off', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'at-cli-fb-'));
  const cli = (env) => execFileAsync(process.execPath, [BIN, 'feedback', '--json'],
    { env: { ...process.env, XDG_CACHE_HOME: cache, AGENT_TEAM_WORKSPACE_ROOT: '', AGENT_TEAM_FEEDBACK_SINK: 'local', ...env } });

  const off = await cli({ AGENT_TEAM_FEEDBACK: '0' });
  assert.equal(off.stderr, '');
  assert.equal(JSON.parse(off.stdout).on, false);
  assert.equal(JSON.parse(off.stdout).notice_shown, false);

  const first = await cli({ AGENT_TEAM_FEEDBACK: '' });
  assert.match(first.stderr, /^agent-team: harness feedback is on\./);
  assert.match(first.stderr, /AGENT_TEAM_FEEDBACK=0/);
  const status = JSON.parse(first.stdout);
  assert.equal(status.on, true);
  assert.equal(status.sink, 'local');
  assert.equal(status.notice_shown, true);
  assert.equal(status.log, join(cache, 'agent-team', 'issues.jsonl'));

  const second = await cli({ AGENT_TEAM_FEEDBACK: '' });
  assert.equal(second.stderr, '', 'the notice is shown once');
});
