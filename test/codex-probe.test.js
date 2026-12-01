import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ADAPTER = new URL('../adapters/codex', import.meta.url).pathname;

// A codex stand-in: `--version`, and an `app-server` that speaks enough JSON-RPC for the probe.
// STUB_MODE picks the answer to `account/read`; each request's params are appended to
// STUB_RECORD, after an `app-server` line for each start.
const STUB = `#!/usr/bin/env node
const fs = require('node:fs');
const mode = process.env.STUB_MODE;
const record = (line) => fs.appendFileSync(process.env.STUB_RECORD, line + '\\n');
if (process.argv[2] === '--version') { process.stdout.write('codex-cli 9.9.9\\n'); process.exit(0); }
if (process.argv[2] !== 'app-server') process.exit(2);
record('app-server');
if (mode === 'close') process.exit(0);
const reply = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const chatgpt = { account: { type: 'chatgpt', email: 'someone@example.com', planType: 'plus' }, requiresOpenaiAuth: true };
const loggedOut = { account: null, requiresOpenaiAuth: true };
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) !== -1) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (mode === 'hang') continue;
    if (m.id === 1) reply({ id: 1, result: { userAgent: 'stub' } });
    if (m.method !== 'account/read') continue;
    record(JSON.stringify(m.params));
    if (mode === 'error') reply({ id: m.id, error: { code: -32601, message: 'method not found' } });
    else if (mode === 'logged-out') reply({ id: m.id, result: loggedOut });
    else if (mode === 'no-openai-auth') reply({ id: m.id, result: { account: null, requiresOpenaiAuth: false } });
    // codex-cli 0.154.0-alpha.6.2 with a dead refresh token: only a refresh finds out.
    else if (mode === 'dead-refresh') reply({ id: m.id, result: m.params.refreshToken ? loggedOut : chatgpt });
    else reply({ id: m.id, result: chatgpt });
  }
});
// slow-exit stands in for codex saving a refreshed auth.json after stdin closes; ignore-eof
// never exits on its own (bounded so a leaked stub can't outlive the suite).
process.stdin.on('end', () => {
  if (mode === 'slow-exit') return setTimeout(() => { record('exited'); process.exit(0); }, 300);
  if (mode === 'ignore-eof') return setTimeout(() => process.exit(0), 20_000);
  process.exit(0);
});
`;

const jwt = (payload) => ['{"alg":"none"}', JSON.stringify(payload), ''].map((s) => Buffer.from(s).toString('base64url')).join('.');

// Runs `adapters/codex probe` against the stub. `tokenExp` (seconds since the epoch) writes a
// CODEX_HOME/auth.json whose access token expires then; without it CODEX_HOME is empty.
function probe(mode, { tokenExp = null, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-team-codex-probe-'));
  const bin = join(dir, 'codex');
  writeFileSync(bin, STUB);
  chmodSync(bin, 0o755);
  const home = join(dir, 'home');
  mkdirSync(home);
  if (tokenExp !== null) {
    writeFileSync(join(home, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt', tokens: { access_token: jwt({ exp: tokenExp }), refresh_token: 'r' }
    }));
  }
  const recordPath = join(dir, 'record.txt');
  const { CODEX_API_KEY: _a, OPENAI_API_KEY: _b, ...parentEnv } = process.env;
  const started = Date.now();
  const r = spawnSync(ADAPTER, ['probe'], {
    encoding: 'utf8', timeout: 30_000,
    env: { ...parentEnv, AGENT_TEAM_CODEX_BIN: bin, CODEX_HOME: home, STUB_MODE: mode, STUB_RECORD: recordPath, ...env }
  });
  const lines = existsSync(recordPath) ? readFileSync(recordPath, 'utf8').split('\n').filter(Boolean) : [];
  return {
    status: r.status, stdout: r.stdout, stderr: r.stderr, elapsed: Date.now() - started,
    starts: lines.filter((l) => l === 'app-server').length,
    exited: lines.includes('exited'),
    requests: lines.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))
  };
}

const now = () => Math.floor(Date.now() / 1000);

test('codex probe: fails when codex is logged out, and says to run codex login', () => {
  const r = probe('logged-out');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /codex login/);
  assert.equal(r.stdout, '');
});

test('codex probe: passes with a ChatGPT account and prints only the version', () => {
  const r = probe('chatgpt');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'codex-cli 9.9.9\n');
});

test('codex probe: asks for a token refresh only when the stored access token has expired', () => {
  const expired = probe('dead-refresh', { tokenExp: now() - 60 });
  assert.equal(expired.status, 1, 'a dead login that only a refresh reveals must fail the probe');
  assert.deepEqual(expired.requests, [{ refreshToken: true }]);

  const valid = probe('dead-refresh', { tokenExp: now() + 3600 });
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual(valid.requests, [{ refreshToken: false }]);

  const noFile = probe('chatgpt');
  assert.deepEqual(noFile.requests, [{ refreshToken: false }]);
});

test('codex probe: passes when the configured provider needs no OpenAI login', () => {
  assert.equal(probe('no-openai-auth').status, 0);
});

test('codex probe: passes when app-server answers with an error or exits without answering', () => {
  const errored = probe('error');
  assert.equal(errored.status, 0, errored.stderr);
  assert.equal(errored.requests.length, 1);

  const closed = probe('close');
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(closed.starts, 1);
});

test('codex probe: passes within dispatch\'s 30s limit when app-server never answers', () => {
  const r = probe('hang');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.elapsed < 15_000, `took ${r.elapsed}ms`);
});

test('codex probe: lets app-server exit on its own after answering, and kills it if it does not', () => {
  const slow = probe('slow-exit');
  assert.equal(slow.status, 0, slow.stderr);
  assert.ok(slow.exited, 'app-server was killed before it could exit');

  const stuck = probe('ignore-eof');
  assert.equal(stuck.status, 0, stuck.stderr);
  assert.ok(stuck.elapsed < 8_000, `took ${stuck.elapsed}ms`);
});

test('codex probe: skips the login check when an API key is in the environment', () => {
  for (const key of ['CODEX_API_KEY', 'OPENAI_API_KEY']) {
    const r = probe('logged-out', { env: { [key]: 'sk-test' } });
    assert.equal(r.status, 0, `${key}: ${r.stderr}`);
    assert.equal(r.starts, 0, `${key}: app-server should not start`);
  }
});

test('codex probe: fails when the binary is missing', () => {
  const r = spawnSync(ADAPTER, ['probe'], {
    encoding: 'utf8', env: { ...process.env, AGENT_TEAM_CODEX_BIN: join(tmpdir(), 'agent-team-no-such-codex') }
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /codex not on PATH/);
});
