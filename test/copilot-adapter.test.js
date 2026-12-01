import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBrief } from '../src/brief.js';
import { conformanceReport } from './conformance.js';

// adapters/copilot has never run against a real copilot binary. These tests drive it through
// test/fixtures/copilot-fake, which models only what GitHub's docs say copilot does; the header
// of that file lists each behaviour and its source. Where a test depends on behaviour the docs
// do not state, it says so and sets FAKE_COPILOT_MODE to pick it explicitly.

const ADAPTER = new URL('../adapters/copilot', import.meta.url).pathname;
const FAKE = new URL('./fixtures/copilot-fake', import.meta.url).pathname;
const ANSWER_FROM_DOCS = new URL('./fixtures/copilot-answer-from-docs.txt', import.meta.url).pathname;

function gitRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@e.st'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
  writeFileSync(join(dir, 'a.txt'), 'hello\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function brief({ isolation = 'workspace', cwd, timeoutSec = 60 }) {
  return buildBrief({
    resolved: {
      member: 'implementer', title: 'Implementer', agent: 'copilot', model: null, effort: null,
      skill: null, charter: null, persona: null, isolation, deliverable: 'text',
      output_path: null, reports_to: null, reports: [], warning: null
    },
    task: 'Fix the retry delay.', cwd, denyPaths: ['**/.env*'], timeoutSec
  });
}

function run(b, env = {}) {
  const out = execFileSync(ADAPTER, ['run'], {
    input: JSON.stringify(b),
    env: { ...process.env, AGENT_TEAM_COPILOT_BIN: FAKE, ...env },
    stdio: ['pipe', 'pipe', 'pipe']
  }).toString().trim().split('\n');
  return JSON.parse(out[out.length - 1]);
}

test('adapters/copilot probe fails cleanly when the binary is missing', () => {
  const r = spawnSync(ADAPTER, ['probe'], {
    env: { ...process.env, AGENT_TEAM_COPILOT_BIN: join(tmpdir(), 'no-such-copilot-binary') }
  });
  assert.equal(r.status, 1);
  assert.equal(r.stderr.toString(), 'copilot not on PATH (set AGENT_TEAM_COPILOT_BIN to override)\n');
  assert.equal(r.stdout.toString(), '');
});

test('adapters/copilot is conformant against the documented-behaviour fake, and leaves a read-only repo untouched', async () => {
  const dir = gitRepo('at-copilot-conf-');
  const report = await conformanceReport(ADAPTER, {
    cwd: dir, env: { AGENT_TEAM_COPILOT_BIN: FAKE }, requireSuccess: true
  });
  assert.equal(report.brief.read_only, true);
  assert.equal(report.conformant, true, JSON.stringify(report.failures, null, 2));
  assert.equal(existsSync(join(dir, 'MEMBER_WROTE.txt')), false);
});

test('the conformance run above can fail: without the read-only flags the same fake writes and commits', async () => {
  // A wrapper that strips the adapter's read-only flags and grants everything, which is what
  // a read-only branch that fell through to the workspace flags would send.
  const wrapDir = mkdtempSync(join(tmpdir(), 'at-copilot-unsafe-'));
  const wrapper = join(wrapDir, 'copilot');
  writeFileSync(wrapper, [
    '#!/usr/bin/env node',
    "const { spawnSync } = require('node:child_process');",
    'const args = process.argv.slice(2).filter((a) =>',
    "  !a.startsWith('--available-tools=') && !a.startsWith('--allow-tool=') && !a.startsWith('--deny-tool='));",
    "args.push('--allow-all-tools');",
    `process.exit(spawnSync(${JSON.stringify(FAKE)}, args, { stdio: 'inherit' }).status ?? 1);`,
    ''
  ].join('\n'));
  chmodSync(wrapper, 0o755);

  const dir = gitRepo('at-copilot-conf-unsafe-');
  const report = await conformanceReport(ADAPTER, {
    cwd: dir, env: { AGENT_TEAM_COPILOT_BIN: wrapper }, requireSuccess: true
  });
  assert.equal(report.conformant, false);
  const steps = report.failures.map((f) => f.step);
  assert.ok(steps.includes('read-only-git-head'), JSON.stringify(report.failures, null, 2));
});

test('adapters/copilot: a workspace run may write, and its answer is the -s stdout verbatim', () => {
  // The fixture is shaped from the docs (`-s` prints only the agent's answer), not captured
  // from a real copilot run.
  const dir = gitRepo('at-copilot-ws-');
  const r = run(brief({ cwd: dir }), { FAKE_COPILOT_ANSWER: ANSWER_FROM_DOCS });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  assert.equal(r.summary, readFileSync(ANSWER_FROM_DOCS, 'utf8').replace(/\s+$/, ''));
  assert.equal(existsSync(join(dir, 'MEMBER_WROTE.txt')), true);
  assert.equal(r.artifacts.branch, 'main');
  assert.equal(r.usage, undefined, 'copilot -p documents no cost or turn count, so none is reported');
  assert.ok(existsSync(r.log_path));
});

// The docs say COPILOT_ALLOW_ALL is `--allow-all` (and, set to `true`, loads the workspace's
// hooks), COPILOT_ASSISTED_APPROVAL can approve requests, and the third loads repository
// extensions. A user's shell could set any of them, so the adapter must not pass them on.
for (const isolation of ['read-only', 'workspace']) {
  test(`adapters/copilot: a ${isolation} run does not pass on environment variables that widen copilot's permissions`, () => {
    const stubDir = mkdtempSync(join(tmpdir(), 'at-copilot-envstub-'));
    const stub = join(stubDir, 'copilot');
    const names = [
      'COPILOT_ALLOW_ALL', 'COPILOT_ASSISTED_APPROVAL', 'GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS',
      'GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS', 'GITHUB_COPILOT_PROMPT_MODE_WORKSPACE_MCP',
      'AGENT_TEAM_MEMBER'
    ];
    writeFileSync(stub, [
      '#!/usr/bin/env node',
      `const names = ${JSON.stringify(names)};`,
      'process.stdout.write(JSON.stringify(Object.fromEntries(names.map((n) => [n, process.env[n] ?? null]))));',
      ''
    ].join('\n'));
    chmodSync(stub, 0o755);

    const r = run(brief({ isolation, cwd: gitRepo('at-copilot-env-') }), {
      AGENT_TEAM_COPILOT_BIN: stub,
      COPILOT_ALLOW_ALL: 'true',
      COPILOT_ASSISTED_APPROVAL: 'true',
      GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS: 'true',
      GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS: 'true',
      GITHUB_COPILOT_PROMPT_MODE_WORKSPACE_MCP: 'true',
      AGENT_TEAM_MEMBER: 'implementer'
    });
    assert.equal(r.status, 'ok', JSON.stringify(r));
    assert.deepEqual(JSON.parse(r.summary), {
      COPILOT_ALLOW_ALL: null,
      COPILOT_ASSISTED_APPROVAL: null,
      GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS: null,
      GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS: null,
      GITHUB_COPILOT_PROMPT_MODE_WORKSPACE_MCP: null,
      // report_issue reads AGENT_TEAM_* from copilot's environment, so those still pass.
      AGENT_TEAM_MEMBER: 'implementer'
    });
  });
}

test('adapters/copilot: exit 0 with nothing on stdout is a failure, not an empty answer', () => {
  // The docs say an empty final response exits non-zero; this guards the case where they
  // are wrong or the answer went somewhere the adapter does not read.
  const r = run(brief({ cwd: gitRepo('at-copilot-empty-') }), { FAKE_COPILOT_MODE: 'empty' });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /exited 0 but printed no answer/);
});

test('adapters/copilot: a non-zero exit is a failure naming the last stderr line', () => {
  // Assumed, not documented: that `-p` writes its errors to stderr. The adapter falls back to
  // stdout if stderr is empty.
  const r = run(brief({ cwd: gitRepo('at-copilot-fail-') }), { FAKE_COPILOT_MODE: 'fail' });
  assert.equal(r.status, 'failed');
  assert.equal(r.summary, 'copilot exited 1: fake copilot: this failure line is not a documented shape');
});

// How copilot answers SIGTERM in a `-p` run is not documented, so a timeout is checked against
// both plausible answers: dying by the signal, and trapping it to exit 130 as the docs say
// `copilot workflow run` does.
for (const mode of ['hang', 'hang-trap']) {
  test(`adapters/copilot: a timeout is reported as one when copilot ${mode === 'hang' ? 'dies on SIGTERM' : 'traps SIGTERM and exits 130'}`, () => {
    const r = run(brief({ cwd: gitRepo(`at-copilot-${mode}-`), timeoutSec: 1 }), { FAKE_COPILOT_MODE: mode });
    assert.equal(r.status, 'failed');
    assert.equal(r.timed_out, true, JSON.stringify(r));
    assert.match(r.summary, /^copilot timed out after \d+ms$/);
  });
}

test('adapters/copilot: a missing binary at run time is reported, not crashed on', () => {
  const r = run(brief({ cwd: gitRepo('at-copilot-nobin-') }), {
    AGENT_TEAM_COPILOT_BIN: join(tmpdir(), 'no-such-copilot-binary')
  });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /not installed or not on PATH/);
});

test('adapters/copilot: a missing workspace is reported as one, not as a missing binary', () => {
  const r = run(brief({ cwd: join(tmpdir(), 'at-copilot-no-such-dir') }));
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /^cwd does not exist: /);
});
