import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBrief } from '../src/brief.js';

const ADAPTER = new URL('../adapters/agy', import.meta.url).pathname;

// A fake agy. Each failure mode prints what agy 1.5.21 printed for it: the JSON envelope on
// stdout (conversation_id, status, response, error, duration_seconds, num_turns, usage,
// finished_reason) and its stderr line. In the sigterm mode it traps SIGTERM, prints an
// "interrupted" envelope and exits 1, as the real CLI did within a second; a fake that died
// on the default handler would hide an adapter that read a null exit code as the only sign
// of a timeout.
const STUB = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const mode = process.env.STUB_MODE || 'ok';
const args = process.argv.slice(2);
const flag = (f) => { const i = args.indexOf(f); return i === -1 ? null : args[i + 1]; };
const usage = { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 50, total_tokens: 120 };
// Synchronous writes: agy prints its envelope before exiting, and an async pipe write would
// be lost to the process.exit that follows it.
const out = (fd, text) => fs.writeSync(fd, text);
const envelope = (o) => out(1, JSON.stringify({
  conversation_id: 'conv-1', status: 'SUCCESS', response: '', error: null,
  duration_seconds: 12.5, num_turns: 3, usage, finished_reason: 'stop', ...o
}) + '\\n');

if (args[0] === '--version') { out(1, '1.5.21\\n'); process.exit(0); }
if (args[0] === 'models') {
  out(2, 'Fetching available models...\\n');
  if (mode === 'signed-out') {
    out(2, 'Error: Please sign in to view available models. Launch the CLI without arguments to sign in.\\n');
    process.exit(1);
  }
  if (mode === 'no-models') process.exit(0);
  if (mode === 'models-hang') { setInterval(() => {}, 1000); return; }
  out(1, 'gemini-4-hydrogen-medium\\tGemini 4 Hydrogen (Medium)\\n');
  out(1, 'gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)\\n');
  process.exit(0);
}

const record = { argv: args, cwd: process.cwd(), writes: {} };
for (const dir of (process.env.STUB_WRITE || '').split(path.delimiter).filter(Boolean)) {
  const file = path.join(dir, 'made.txt');
  try { fs.writeFileSync(file, 'written by the member\\n'); record.writes[dir] = 'ok'; }
  catch (e) { record.writes[dir] = e.code; }
}
if (process.env.STUB_RECORD) fs.writeFileSync(process.env.STUB_RECORD, JSON.stringify(record));
const log = flag('--log-file');
if (log && process.env.STUB_RESOLVED) {
  fs.writeFileSync(log, 'I1201 print_mode.go:88] Resolving model ' + process.env.STUB_RESOLVED + '\\n');
}

if (mode === 'ok') { envelope({ response: process.env.STUB_TEXT ?? 'done' }); process.exit(0); }
if (mode === 'sigterm') {
  process.on('SIGTERM', () => {
    envelope({ status: 'ERROR', response: 'partial work', error: 'interrupted', finished_reason: 'interrupted' });
    out(2, 'error: interrupted\\n');
    process.exit(1);
  });
  setInterval(() => {}, 1000);
  return;
}
if (mode === 'print-timeout') {
  envelope({ status: 'ERROR', response: 'half done', error: 'print timeout exceeded', finished_reason: 'print_timeout' });
  out(2, 'AGY_ERROR: {"reason":"print_timeout","status":"DEADLINE_EXCEEDED","short_error":"print timeout exceeded"}\\n');
  process.exit(3);
}
if (mode === 'auto-deny') {
  envelope({ response: '' });
  out(2, 'jetski: no output produced \\u2014 a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied\\n');
  process.exit(0);
}
if (mode === 'capacity') {
  envelope({ status: 'ERROR', error: 'HTTP 503: No capacity available for model gemini-4-hydrogen-low', finished_reason: 'error' });
  process.exit(1);
}
const zero = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 };
if (mode === 'quota') {
  // Exits 3, the same code as a print timeout, with no "reason" in AGY_ERROR.
  const error = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 166h43m38s.';
  envelope({ status: 'ERROR', error, duration_seconds: 0, num_turns: 1, usage: zero, finished_reason: 'error' });
  out(2, 'error: ' + error + '\\n');
  out(2, 'AGY_ERROR: ' + JSON.stringify({ short_error: 'RESOURCE_EXHAUSTED (code 429): ' + error, status: 'RESOURCE_EXHAUSTED', error_code: 429, code_kind: 'http', retryable: true }) + '\\n');
  process.exit(3);
}
if (mode === 'bad-model') {
  // agy rejects the --model/--effort pair before it starts a conversation.
  const error = 'invalid model selection (--model "' + flag('--model') + '" --effort "' + flag('--effort') + '"): --model ' + flag('--model') + ' conflicts with --effort=' + flag('--effort');
  envelope({ conversation_id: '', status: 'ERROR', error, duration_seconds: 0, num_turns: 0, usage: zero, finished_reason: 'error' });
  out(2, 'error: ' + error + '\\n');
  process.exit(1);
}
`;

function stub() {
  const dir = mkdtempSync(join(tmpdir(), 'agent-team-agy-stub-'));
  const bin = join(dir, 'agy');
  writeFileSync(bin, STUB);
  chmodSync(bin, 0o755);
  return { bin, record: join(dir, 'record.json') };
}

function probe(mode) {
  const { bin } = stub();
  const started = Date.now();
  const r = spawnSync(ADAPTER, ['probe'], {
    encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, AGENT_TEAM_AGY_BIN: bin, STUB_MODE: mode }
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, elapsed: Date.now() - started };
}

function brief({ isolation = 'workspace', model = null, effort = null, cwd, timeoutSec, sourceRoot } = {}) {
  return buildBrief({
    resolved: {
      member: 'researcher', title: 'Researcher', agent: 'agy', model, effort,
      skill: null, charter: null, persona: null, isolation,
      deliverable: isolation === 'workspace' ? 'diff' : 'text',
      output_path: null, reports_to: null, reports: [], warning: null
    },
    task: 'x', cwd: cwd ?? mkdtempSync(join(tmpdir(), 'agent-team-agy-cwd-')), denyPaths: ['**/.env*'],
    ...(timeoutSec ? { timeoutSec } : {}),
    ...(sourceRoot ? { sourceRoot } : {})
  });
}

// Runs the adapter against the fake and returns its result plus what the fake recorded.
function run(b, { mode = 'ok', env = {}, timeout = 30_000 } = {}) {
  const { bin, record } = stub();
  const started = Date.now();
  const r = spawnSync(ADAPTER, ['run'], {
    input: JSON.stringify(b), encoding: 'utf8', timeout,
    env: { ...process.env, AGENT_TEAM_AGY_BIN: bin, STUB_MODE: mode, STUB_RECORD: record, ...env }
  });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  return {
    result: JSON.parse(lines[lines.length - 1]),
    record: existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')) : null,
    elapsed: Date.now() - started
  };
}

function hasAdjacent(argv, pair) {
  for (let i = 0; i + pair.length <= argv.length; i++) {
    if (pair.every((v, j) => argv[i + j] === v)) return true;
  }
  return false;
}

const denyRules = (argv) => {
  const i = argv.indexOf('--settings');
  return i === -1 ? null : JSON.parse(argv[i + 1]).permissions.deny;
};

test('agy probe: passes when agy lists models, and names the version and model count', () => {
  const r = probe('ok');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^agy 1\.5\.21 \(2 models\)$/m);
});

test('agy probe: fails when agy is signed out, with agy\'s own message', () => {
  const r = probe('signed-out');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Please sign in to view available models/);
});

test('agy probe: fails when agy lists no models, even with exit 0', () => {
  const r = probe('no-models');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cannot list its models/);
});

test('agy probe: fails inside dispatch\'s 30s limit when agy models never answers', () => {
  const r = probe('models-hang');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /timed out/);
  assert.ok(r.elapsed < 25_000, `took ${r.elapsed}ms`);
});

test('agy probe: fails when the binary is missing', () => {
  const r = spawnSync(ADAPTER, ['probe'], {
    encoding: 'utf8', env: { ...process.env, AGENT_TEAM_AGY_BIN: '/nonexistent/agy' }
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /agy not on PATH/);
});

test('agy capabilities: write, workspace, structured output and the agy dialect', () => {
  const r = spawnSync(ADAPTER, ['capabilities'], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(r.stdout), { write: true, workspace: true, structured_output: true, tool_dialect: 'agy' });
});

test('adapters/agy: model and effort are passed as written, and neither flag when null', () => {
  const withBoth = run(brief({ model: 'gemini-4-hydrogen', effort: 'high' })).record.argv;
  assert.ok(hasAdjacent(withBoth, ['--model', 'gemini-4-hydrogen']), JSON.stringify(withBoth));
  assert.ok(hasAdjacent(withBoth, ['--effort', 'high']), JSON.stringify(withBoth));

  const without = run(brief()).record.argv;
  assert.equal(without.includes('--model'), false, JSON.stringify(without));
  assert.equal(without.includes('--effort'), false, JSON.stringify(without));
});

test('adapters/agy: the prompt is -p, with json output, no prompts, and a print timeout under the budget', () => {
  const { argv } = run(brief({ timeoutSec: 600 })).record;
  const p = argv.indexOf('-p');
  assert.match(argv[p + 1], /# Task\n\nx$/);
  assert.ok(hasAdjacent(argv, ['--output-format', 'json']));
  assert.ok(argv.includes('--dangerously-skip-permissions'));
  // 600 s budget: the adapter stops agy at 595 s, and asks agy to stop itself 10 s before that.
  assert.ok(hasAdjacent(argv, ['--print-timeout', '585s']), JSON.stringify(argv));
});

test('adapters/agy: a workspace member gets no permission rules', () => {
  const { argv } = run(brief({ isolation: 'workspace' })).record;
  assert.equal(denyRules(argv), null, JSON.stringify(argv));
});

// This checks the rules agy is given, not what agy does with them: no real run has used the
// rules mode, and agy 1.5.21 also has edit_file, run_workflow and subagent tools.
test('adapters/agy: without Seatbelt, a read-only member is denied file writes, the shell, MCP and URL downloads', () => {
  const { argv } = run(brief({ isolation: 'read-only' }), { env: { AGENT_TEAM_AGY_READ_ONLY: 'rules' } }).record;
  assert.deepEqual(denyRules(argv), ['write_file(*)', 'command(*)', 'mcp(*)', 'execute_url(*)', 'download_url(*)']);
});

test('adapters/agy: under Seatbelt, a read-only member keeps the shell', { skip: process.platform !== 'darwin' }, () => {
  const { argv } = run(brief({ isolation: 'read-only' }), { env: { AGENT_TEAM_AGY_READ_ONLY: 'seatbelt' } }).record;
  assert.deepEqual(denyRules(argv), ['write_file(*)', 'mcp(*)']);
});

test('adapters/agy: under Seatbelt, a read-only member cannot write to its cwd, the source checkout, or outside temp', { skip: process.platform !== 'darwin' }, () => {
  // Every directory here comes from os.tmpdir(), which on macOS is a symlink into
  // /private/var/folders; Seatbelt matches resolved paths, so an unresolved one would deny
  // nothing. `outside` sits in the repo, away from the temp directories the profile allows.
  const cwd = mkdtempSync(join(tmpdir(), 'agent-team-agy-ro-'));
  const source = mkdtempSync(join(tmpdir(), 'agent-team-agy-src-'));
  const scratch = mkdtempSync(join(tmpdir(), 'agent-team-agy-scratch-'));
  const outside = mkdtempSync(new URL('../.agy-seatbelt-', import.meta.url).pathname);
  try {
    const { result, record } = run(brief({ isolation: 'read-only', cwd, sourceRoot: source }), {
      env: { AGENT_TEAM_AGY_READ_ONLY: 'seatbelt', STUB_WRITE: [cwd, source, outside, scratch].join(':') }
    });
    assert.equal(result.status, 'ok', result.summary);
    assert.equal(record.writes[cwd], 'EPERM');
    assert.equal(record.writes[source], 'EPERM');
    assert.equal(record.writes[outside], 'EPERM');
    assert.equal(record.writes[scratch], 'ok', 'temp stays writable, or agy could not run');
    for (const dir of [cwd, source, outside]) assert.equal(existsSync(join(dir, 'made.txt')), false, dir);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test('adapters/agy: a run past the budget is a timeout once agy exits on SIGTERM', () => {
  // timeout_s 4: the adapter stops agy at 3 s. agy exits 1, not by signal, so the timeout must
  // come from spawnSync's ETIMEDOUT rather than a null exit code. spawnSync closes the pipes
  // when it sends SIGTERM, so the "interrupted" envelope agy prints then is never read; the
  // partial answer only survives agy's own --print-timeout, covered below.
  const { result, elapsed } = run(brief({ timeoutSec: 4 }), { mode: 'sigterm' });
  assert.equal(result.status, 'timeout', result.summary);
  assert.equal(result.timed_out, true);
  assert.equal(result.summary, 'agy timed out after 3000ms.');
  assert.ok(elapsed < 4_000, `took ${elapsed}ms, past the dispatcher's SIGKILL`);
});

test('adapters/agy: agy stopping at its own --print-timeout is a timeout with the partial answer', () => {
  const { result } = run(brief(), { mode: 'print-timeout' });
  assert.equal(result.status, 'timeout');
  assert.equal(result.timed_out, true);
  assert.match(result.summary, /--print-timeout.*Partial response: half done/);
  assert.equal(result.usage.tokens, 120);
});

test('adapters/agy: SUCCESS with no answer fails and names the auto-denied permission', () => {
  const { result } = run(brief(), { mode: 'auto-deny' });
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.permission_denials, ['read_file']);
  assert.match(result.summary, /auto-denied/);
});

test('adapters/agy: an API error fails with the envelope\'s error and keeps the usage', () => {
  const { result } = run(brief(), { mode: 'capacity' });
  assert.equal(result.status, 'failed');
  assert.match(result.summary, /^agy exited 1: HTTP 503: No capacity available/);
  assert.equal(result.usage.session_id, 'conv-1');
});

test('adapters/agy: a spent quota exits 3 like a print timeout, but is a failure, not a timeout', () => {
  const { result } = run(brief(), { mode: 'quota' });
  assert.equal(result.status, 'failed', result.summary);
  assert.equal(result.timed_out, undefined);
  assert.match(result.summary, /^agy exited 3: Individual quota reached/);
});

test('adapters/agy: a rejected model and effort pair fails with agy\'s error and no session id', () => {
  const { result } = run(brief({ model: 'gemini-4-hydrogen-medium', effort: 'high' }), { mode: 'bad-model' });
  assert.equal(result.status, 'failed');
  assert.match(result.summary, /^agy exited 1: invalid model selection .* conflicts with --effort=high$/);
  assert.equal(result.usage.session_id, null);
});

test('adapters/agy: usage reports tokens and the model agy resolved, with no cost', () => {
  const { result } = run(brief({ model: 'gemini-4-hydrogen', effort: 'high' }), {
    env: { STUB_RESOLVED: 'gemini-4-hydrogen-high' }
  });
  assert.deepEqual(result.usage, {
    model: 'gemini-4-hydrogen-high', duration_ms: 12500, turns: 3, cost_usd: null,
    session_id: 'conv-1', tokens: 120,
    models: { 'gemini-4-hydrogen-high': { input_tokens: 150, output_tokens: 20, cost_usd: null } }
  });
});

test('adapters/agy: a trailing harness_issues block stays at the end of the summary', () => {
  const text = 'Done.\n\n```harness_issues\n[{"kind":"missing_tool","detail":"rg"}]\n```';
  const { result } = run(brief(), { env: { STUB_TEXT: text } });
  assert.equal(result.status, 'ok');
  assert.equal(result.summary, text);
});

test('adapters/agy: a missing cwd fails before agy is spawned', () => {
  const { result, record } = run(brief({ cwd: '/nonexistent/agent-team-agy-cwd' }));
  assert.equal(result.status, 'failed');
  assert.match(result.summary, /cwd does not exist/);
  assert.equal(record, null);
});
