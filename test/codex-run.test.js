import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectRoundIssues } from '../src/issues.js';

const ADAPTER = new URL('../adapters/codex', import.meta.url).pathname;

// A codex stand-in for `exec --json`: prints STUB_EVENTS (a JSON array) one per line, as codex
// prints its JSONL events, and exits STUB_EXIT without writing to stderr.
const STUB = `#!/usr/bin/env node
for (const e of JSON.parse(process.env.STUB_EVENTS)) process.stdout.write(JSON.stringify(e) + '\\n');
process.exit(Number(process.env.STUB_EXIT));
`;

function run(events, exit = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-team-codex-run-'));
  const bin = join(dir, 'codex');
  writeFileSync(bin, STUB);
  chmodSync(bin, 0o755);
  const r = spawnSync(ADAPTER, ['run'], {
    encoding: 'utf8', timeout: 30_000,
    input: JSON.stringify({ task: 'x', cwd: dir }),
    env: { ...process.env, AGENT_TEAM_CODEX_BIN: bin, STUB_EVENTS: JSON.stringify(events), STUB_EXIT: String(exit) }
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').at(-1));
}

const failedTurn = (message) => [
  { type: 'thread.started', thread_id: 't' },
  { type: 'turn.started' },
  { type: 'error', message },
  { type: 'turn.failed', error: { message } }
];

const LIMIT = "You've hit your usage limit. Visit your usage settings to purchase more credits or try again at 5:20 PM.";

test('codex run: a usage limit names the message and the retry time, and is logged as usage_limit', () => {
  const result = run(failedTurn(LIMIT));
  assert.equal(result.status, 'failed');
  assert.equal(result.summary, `codex exited 1: ${LIMIT}`);
  assert.deepEqual(result.usage_limit, { message: LIMIT, retry_at: '5:20 PM' });

  const issues = detectRoundIssues(result);
  assert.deepEqual(issues.map((i) => i.kind), ['usage_limit']);
  assert.equal(issues[0].message, LIMIT);
  assert.deepEqual(issues[0].details, { retry_at: '5:20 PM' });
});

test('codex run: spent credits with no retry time is a usage limit with retry_at null', () => {
  const message = "You're out of credits. Your workspace is out of credits. Add credits to continue using Codex.";
  const result = run(failedTurn(message));
  assert.deepEqual(result.usage_limit, { message, retry_at: null });
  const [issue] = detectRoundIssues(result);
  assert.equal(issue.kind, 'usage_limit');
  assert.equal(issue.details, undefined);
});

test('codex run: any other failed turn puts its message in the summary, with no usage_limit', () => {
  // What codex-cli 0.172.0 printed with a login it could not refresh.
  const message = 'Your access token could not be refreshed. Please log out and sign in again.';
  const result = run(failedTurn(message));
  assert.equal(result.summary, `codex exited 1: ${message}`);
  assert.equal(result.usage_limit, undefined);
  assert.deepEqual(detectRoundIssues(result), []);
});

test('codex run: the turn.failed message wins over earlier error events, and an error event is used without one', () => {
  const withTurn = run([
    { type: 'error', message: 'Reconnecting... 1/5' },
    { type: 'turn.failed', error: { message: 'stream disconnected before completion' } },
    { type: 'error', message: 'Reconnecting... 2/5' }
  ]);
  assert.equal(withTurn.summary, 'codex exited 1: stream disconnected before completion');

  const errorOnly = run([{ type: 'error', message: 'unexpected status 400 Bad Request' }]);
  assert.equal(errorOnly.summary, 'codex exited 1: unexpected status 400 Bad Request');
});

test('codex run: a non-zero exit with no events keeps the bare exit code', () => {
  const result = run([], 2);
  assert.equal(result.summary, 'codex exited 2');
  assert.equal(result.usage_limit, undefined);
});
