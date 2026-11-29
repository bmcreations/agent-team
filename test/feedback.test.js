import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  feedbackSetting, reportIssue, buildPayload, showNoticeOnce, markNoticeShown, noticeShown,
  noticeText, pickSink, SINKS, FEEDBACK_LABEL, FEEDBACK_RELAY_URL, feedbackStatus
} from '../src/feedback.js';
import { issuesPath, readIssues, recordIssues } from '../src/issues.js';
import { redactionContext } from '../src/redact.js';
import { version } from '../src/version.js';
import { dispatch } from '../src/dispatch.js';

// No test here reaches the network or a real GitHub repo: sinks are fakes, a local HTTP
// server, or the github sink driving a fake `gh` on PATH.
const SERVER = new URL('../channel/feedback.js', import.meta.url).pathname;
const FEEDBACK_JS = new URL('../src/feedback.js', import.meta.url).pathname;

// Every test gets its own cache root, so the log and the notice marker are its own.
function freshCache() {
  const root = mkdtempSync(join(tmpdir(), 'at-fb-cache-'));
  process.env.AGENT_TEAM_WORKSPACE_ROOT = root;
  return root;
}

function projectDir(config = null) {
  const root = mkdtempSync(join(tmpdir(), 'at-fb-proj-'));
  if (config) {
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude', 'agent-team.json'), typeof config === 'string' ? config : JSON.stringify(config));
  }
  return root;
}

// A sink that records what it was handed, and what the log held at that moment.
function fakeSink(outcome = { status: 'sent', url: 'https://example.test/issues/1' }) {
  const calls = [];
  return {
    calls,
    sink: {
      name: 'fake', describe: 'nowhere',
      async send(payload) {
        calls.push({ payload, logged: readFileSync(issuesPath(), 'utf8') });
        return typeof outcome === 'function' ? outcome(calls.length) : outcome;
      }
    }
  };
}

const ctx = redactionContext({ env: {}, cwd: tmpdir(), git: () => [] });
const report = (args, opts) => reportIssue(
  { kind: 'member_timeout', got: 'claude timed out after 900s', change: 'add a per-member timeout key', ...args },
  { env: { AGENT_TEAM_ADAPTER: 'claude' }, cwd: projectDir(), ctx, ...opts }
);

test('sending is on by default; the env and the config turn it off, and anything unclear is off', () => {
  const plain = projectDir();
  assert.equal(feedbackSetting({ env: {}, projectRoot: plain }).on, true);
  assert.equal(feedbackSetting({ env: { AGENT_TEAM_FEEDBACK: '' }, projectRoot: plain }).on, true);
  assert.equal(feedbackSetting({ env: { AGENT_TEAM_FEEDBACK: '1' }, projectRoot: plain }).on, true);
  for (const v of ['0', 'false', 'OFF', 'no', 'nope', '${AGENT_TEAM_FEEDBACK:-}']) {
    const s = feedbackSetting({ env: { AGENT_TEAM_FEEDBACK: v }, projectRoot: plain });
    assert.equal(s.on, false, `AGENT_TEAM_FEEDBACK=${v}`);
    assert.match(s.reason, /AGENT_TEAM_FEEDBACK/);
  }
  const off = feedbackSetting({ env: {}, projectRoot: projectDir({ defaults: { feedback: false } }) });
  assert.equal(off.on, false);
  assert.match(off.reason, /"defaults.feedback": false/);
  assert.equal(feedbackSetting({ env: {}, projectRoot: projectDir({ defaults: { feedback: 'false' } }) }).on, false);
  assert.equal(feedbackSetting({ env: {}, projectRoot: projectDir('{ not json') }).on, false,
    'a config that does not parse keeps sending off');
  assert.equal(feedbackSetting({ env: {}, projectRoot: projectDir({ defaults: { feedback: true } }) }).on, true);
});

test('nothing is sent before the first-run notice has been shown', async () => {
  freshCache();
  const { calls, sink } = fakeSink();
  const r = await report({}, { sink });
  assert.equal(r.status, 'skipped');
  assert.match(r.reason, /first-run notice/);
  assert.equal(calls.length, 0);
  const [line] = readIssues();
  assert.equal(line.via, 'report_issue');
  assert.equal(line.feedback.status, 'skipped');
  assert.deepEqual(line.feedback.payload, r.payload, 'the log keeps what would have been sent');
});

test('the notice prints once, says what is sent and how to turn it off, and not at all when off', () => {
  freshCache();
  const out = [];
  const write = (s) => out.push(s);
  assert.equal(showNoticeOnce({ env: { AGENT_TEAM_FEEDBACK: '0' }, projectRoot: projectDir(), write }), false);
  assert.equal(noticeShown(), false, 'off: no notice, and no marker that would let sends through later');
  assert.equal(showNoticeOnce({ env: {}, projectRoot: projectDir(), write }), true);
  assert.equal(showNoticeOnce({ env: {}, projectRoot: projectDir(), write }), false);
  assert.equal(out.length, 1);
  assert.match(out[0], /^agent-team: harness feedback is on\./);
  assert.match(out[0], /AGENT_TEAM_FEEDBACK=0/);
  assert.match(out[0], /"defaults": \{"feedback": false\}/);
  const prose = out[0].replace(/\s+/g, ' ');
  assert.match(prose, /agent-team's feedback relay \(agent-team-feedback-relay\.brandon-92b\.workers\.dev\)/,
    'the notice names where reports go');
  assert.match(prose, /public GitHub issue on bmcreations\/agent-team/);
  assert.match(prose, /IP address only as a rate-limit key/);
  assert.ok(out[0].split('\n').filter((l) => !l.includes(issuesPath())).every((l) => l.length <= 94),
    'the notice wraps, apart from the log path');
  assert.match(out[0], /never sends repo\s+contents, the task, file names/);
  assert.ok(out[0].includes(issuesPath()));
  assert.match(noticeText(SINKS.local()), /keeps reports in the local log only/);
});

test('a report is logged as sending before the sink runs, then as sent', async () => {
  freshCache();
  markNoticeShown();
  const { calls, sink } = fakeSink();
  const r = await report({}, { sink });
  assert.equal(r.status, 'sent');
  assert.equal(r.url, 'https://example.test/issues/1');
  assert.equal(calls.length, 1);
  const before = calls[0].logged.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(before.length, 1);
  assert.equal(before[0].feedback.status, 'sending');
  assert.deepEqual(before[0].feedback.payload, calls[0].payload, 'the exact payload is on disk before it leaves');
  const raw = readFileSync(issuesPath(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(raw.length, 2, 'append-only: the outcome is a second line');
  assert.equal(raw[1].id, raw[0].id);
  const [merged] = readIssues();
  assert.equal(merged.feedback.status, 'sent');
  assert.equal(merged.feedback.url, 'https://example.test/issues/1');
  assert.equal(merged.kind, 'member_timeout', 'the outcome line does not erase the issue');
});

test('the payload is an allowlist: version, adapter, kind, and the two redacted texts', async () => {
  freshCache();
  markNoticeShown();
  const { calls, sink } = fakeSink();
  const token = ['ghp', '1a2B3c4D5e6F7g8H9i0JkLmNoPqRsTuVwX'].join('_');
  await report({
    kind: 'widget_ios_build',
    tried: 'ran the Widget payments task on /Users/alice/dev/widget-ios',
    got: `failed reading /Users/alice/dev/widget-ios/.env with GH_TOKEN=${token}`,
    change: 'see https://internal.example.com/runbook'
  }, { sink, env: { AGENT_TEAM_ADAPTER: 'claude' } });
  const { payload } = calls[0];
  assert.deepEqual(Object.keys(payload).sort(), ['adapter', 'error', 'kind', 'plugin_version', 'suggested_fix', 'v']);
  assert.equal(payload.plugin_version, version);
  assert.equal(payload.adapter, 'claude');
  assert.equal(payload.kind, 'member_report', 'a kind the member made up stays local');
  const sent = JSON.stringify(payload);
  for (const leak of ['alice', 'widget', 'Widget', token, '.env', 'internal.example.com', 'payments']) {
    assert.ok(!sent.includes(leak), `"${leak}" was sent: ${sent}`);
  }
  const [line] = readIssues();
  assert.equal(line.kind, 'widget_ios_build', 'the local log keeps the member\'s own kind');
  assert.match(line.tried, /Widget/, 'and what it tried, which is never sent');

  assert.equal(buildPayload({ kind: 'member_timeout', adapter: '../../evil', error: 'x', fix: 'y' }, ctx).adapter, 'other');
  assert.equal(buildPayload({ kind: 'member_timeout', adapter: null, error: 'x', fix: 'y' }, ctx).adapter, 'none');
});

test('one send per kind and plugin version per UTC day; a failed send does not use it up', async () => {
  freshCache();
  markNoticeShown();
  const day = new Date('2026-11-28T10:00:00Z');
  const { calls, sink } = fakeSink((n) => (n === 1 ? { status: 'failed', reason: 'offline' } : { status: 'sent' }));
  assert.equal((await report({}, { sink, now: day })).status, 'failed');
  assert.equal((await report({}, { sink, now: day })).status, 'sent', 'the failed send did not count');
  const third = await report({}, { sink, now: new Date('2026-11-28T23:59:00Z') });
  assert.equal(third.status, 'skipped');
  assert.match(third.reason, /already sent today/);
  assert.equal((await report({ kind: 'dropped_symlinks' }, { sink, now: day })).status, 'sent', 'another kind is its own');
  assert.equal((await report({}, { sink, now: new Date('2026-11-29T00:01:00Z') })).status, 'sent', 'the next UTC day');
  assert.equal(calls.length, 4);
  assert.equal(readIssues().length, 5, 'every report is logged, sent or not');
});

test('with sending off, the report stays in the local log and the sink is never called', async () => {
  freshCache();
  markNoticeShown();
  const { calls, sink } = fakeSink();
  const viaEnv = await report({}, { sink, env: { AGENT_TEAM_FEEDBACK: '0' } });
  assert.equal(viaEnv.status, 'off');
  const viaConfig = await report({}, { sink, cwd: projectDir({ defaults: { feedback: false } }) });
  assert.equal(viaConfig.status, 'off');
  assert.equal(calls.length, 0);
  assert.deepEqual(readIssues().map((i) => i.feedback.status), ['off', 'off']);
  assert.equal(feedbackStatus({ env: { AGENT_TEAM_FEEDBACK: '0' } }).on, false);
});

test('report_issue refuses a report without what came back and the change to make', async () => {
  freshCache();
  await assert.rejects(report({ got: '  ' }, { sink: fakeSink().sink }), /needs "got"/);
  await assert.rejects(report({ change: null }, { sink: fakeSink().sink }), /needs "got"/);
});

test('the sink is picked by AGENT_TEAM_FEEDBACK_SINK, the relay by default, local for anything unknown', () => {
  assert.equal(pickSink({}).name, 'http');
  assert.equal(pickSink({ AGENT_TEAM_FEEDBACK_SINK: 'github' }).name, 'github');
  assert.equal(pickSink({ AGENT_TEAM_FEEDBACK_SINK: 'local' }).name, 'local');
  assert.equal(pickSink({ AGENT_TEAM_FEEDBACK_SINK: 'pastebin' }).name, 'local');
  assert.match(pickSink({}).describe, /feedback relay \(agent-team-feedback-relay\.brandon-92b\.workers\.dev\)/);
  assert.equal(FEEDBACK_RELAY_URL, 'https://agent-team-feedback-relay.brandon-92b.workers.dev/v1/feedback',
    'the relay Worker is deployed under this name; changing it strands every installed plugin');
  assert.match(pickSink({ AGENT_TEAM_FEEDBACK_URL: 'http://127.0.0.1:9/x' }).describe, /^a short report to http:\/\/127\.0\.0\.1:9\/x$/);
  assert.match(pickSink({ AGENT_TEAM_FEEDBACK_SINK: 'github' }).describe, /bmcreations\/agent-team, filed with your own gh login/);
});

// A gh that logs its argv and plays one of three parts: logged in, logged in but unable to
// label, or not logged in.
function fakeGh() {
  const dir = mkdtempSync(join(tmpdir(), 'at-fb-gh-'));
  const log = join(dir, 'calls.jsonl');
  writeFileSync(join(dir, 'gh'), [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\\n');",
    "const mode = process.env.FAKE_GH_MODE || 'ok';",
    "if (args[0] === 'auth') process.exit(mode === 'nologin' ? 1 : 0);",
    "if (args.includes('--label') && mode === 'nolabel') { process.stderr.write(\"could not add label: 'harness-feedback' not found\\n\"); process.exit(1); }",
    "process.stdout.write('Creating issue\\nhttps://github.com/example/agent-team-test/issues/7\\n');"
  ].join('\n'));
  chmodSync(join(dir, 'gh'), 0o755);
  const sink = (mode) => SINKS.github({
    PATH: `${dir}:${process.env.PATH}`, FAKE_GH_LOG: log, FAKE_GH_MODE: mode,
    AGENT_TEAM_FEEDBACK_REPO: 'example/agent-team-test'
  });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { sink, calls };
}

test('the github sink files an issue with gh, labeled, under the repo it names', async () => {
  const gh = fakeGh();
  const payload = buildPayload({ kind: 'member_timeout', adapter: 'claude', error: 'timed out after 900s', fix: 'per-member timeout' }, ctx);
  const r = await gh.sink('ok').send(payload);
  assert.deepEqual(r, { status: 'sent', url: 'https://github.com/example/agent-team-test/issues/7' });
  const [auth, create] = gh.calls();
  assert.deepEqual(auth.slice(0, 2), ['auth', 'status']);
  assert.equal(create[create.indexOf('--repo') + 1], 'example/agent-team-test');
  assert.equal(create[create.indexOf('--label') + 1], FEEDBACK_LABEL);
  assert.match(create[create.indexOf('--title') + 1], /member_timeout/);
  assert.ok(create[create.indexOf('--body') + 1].includes(JSON.stringify(payload, null, 2)), 'the body is the payload, nothing more');
});

test('the github sink retries without the label, and keeps the report local without a gh login', async () => {
  const gh = fakeGh();
  const payload = buildPayload({ kind: 'member_timeout', adapter: 'claude', error: 'x', fix: 'y' }, ctx);
  assert.equal((await gh.sink('nolabel').send(payload)).status, 'sent');
  const creates = gh.calls().filter((a) => a[0] === 'issue');
  assert.equal(creates.length, 2);
  assert.ok(!creates[1].includes('--label'));

  const r = await gh.sink('nologin').send(payload);
  assert.equal(r.status, 'skipped');
  assert.match(r.reason, /not logged in/);
  assert.equal(gh.calls().filter((a) => a[0] === 'issue').length, 2, 'no issue create without a login');
});

// The relay's answers, as docs/harness-issues.md gives them: {issue}, {issue, duplicate},
// and {error} with a 4xx or 5xx.
test('the http sink posts the payload as JSON and reports the relay\'s answer', async () => {
  const got = [];
  const answers = [
    [200, { issue: 'https://github.com/example/agent-team-test/issues/1' }],
    [200, { issue: 'https://github.com/example/agent-team-test/issues/1', duplicate: true }],
    [422, { error: 'error looks like it holds a secret, so nothing was filed' }],
    [429, { error: 'the relay has taken its reports for today' }],
    [502, 'not json']
  ];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      got.push({ method: req.method, type: req.headers['content-type'], body: JSON.parse(body) });
      const [status, answer] = answers[got.length - 1];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(typeof answer === 'string' ? answer : JSON.stringify(answer));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const sink = SINKS.http({ AGENT_TEAM_FEEDBACK_URL: `http://127.0.0.1:${server.address().port}/v1/feedback` });
    const payload = buildPayload({ kind: 'dropped_symlinks', adapter: 'codex', error: '7 dropped', fix: 'keep them' }, ctx);
    assert.deepEqual(await sink.send(payload), { status: 'sent', url: 'https://github.com/example/agent-team-test/issues/1' });
    assert.deepEqual(got[0], { method: 'POST', type: 'application/json', body: payload });
    assert.deepEqual(await sink.send(payload),
      { status: 'sent', url: 'https://github.com/example/agent-team-test/issues/1', duplicate: true });
    assert.deepEqual(await sink.send(payload),
      { status: 'failed', reason: 'the relay answered HTTP 422: error looks like it holds a secret, so nothing was filed' });
    assert.match((await sink.send(payload)).reason, /HTTP 429: the relay has taken its reports for today/);
    assert.deepEqual(await sink.send(payload), { status: 'failed', reason: 'the relay answered HTTP 502' });
  } finally {
    server.close();
  }
});

// Drives channel/feedback.js the way Claude Code does: JSON-RPC lines over stdio.
function startServer(env) {
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
  });
  let next = 1;
  const call = (method, params) => new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { call, stop: () => child.stdin.end() };
}

test('the report_issue MCP server lists its tool and files a report under the run and member', async () => {
  const cache = freshCache();
  const server = startServer({
    ...process.env, AGENT_TEAM_WORKSPACE_ROOT: cache, AGENT_TEAM_FEEDBACK: '', AGENT_TEAM_FEEDBACK_SINK: 'local',
    AGENT_TEAM_RUN_ID: 'r0123456', AGENT_TEAM_MEMBER: 'lead', AGENT_TEAM_ADAPTER: 'claude',
    AGENT_TEAM_PROJECT_ROOT: projectDir(), XDG_CACHE_HOME: '${XDG_CACHE_HOME:-}'
  });
  try {
    const init = await server.call('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.result.serverInfo.name, 'agent-team-feedback');
    assert.match(init.result.instructions, /report it once with report_issue/);
    const list = await server.call('tools/list', {});
    assert.deepEqual(list.result.tools.map((t) => t.name), ['report_issue']);
    assert.deepEqual(list.result.tools[0].inputSchema.required, ['got', 'change']);

    const r = await server.call('tools/call', { name: 'report_issue', arguments: {
      kind: 'delegation_budget_exhausted', tried: 'delegated to ios and android',
      got: 'delegation budget exhausted (max_delegations)', change: 'give each team its own budget'
    } });
    const text = r.result.content[0].text;
    assert.match(text, /^Recorded as [0-9a-f]+ in /);
    assert.match(text, /Not sent \(skipped\): nothing is sent until the first-run notice/);
    assert.match(text, /What would be sent:/);
    const [line] = readIssues();
    assert.equal(line.run_id, 'r0123456');
    assert.equal(line.member, 'lead');
    assert.equal(line.adapter, 'claude');
    assert.equal(line.kind, 'delegation_budget_exhausted');
    assert.equal(line.via, 'report_issue');

    const bad = await server.call('tools/call', { name: 'report_issue', arguments: { got: 'x' } });
    assert.equal(bad.result.isError, true);
    const unknown = await server.call('tools/call', { name: 'nope', arguments: {} });
    assert.equal(unknown.error.code, -32602);
  } finally {
    server.stop();
  }
});

test('the MCP server reads an AGENT_TEAM_FEEDBACK that Claude Code left unexpanded as off', async () => {
  const cache = freshCache();
  markNoticeShown();
  const server = startServer({
    ...process.env, AGENT_TEAM_WORKSPACE_ROOT: cache, AGENT_TEAM_FEEDBACK: '${AGENT_TEAM_FEEDBACK:-}',
    AGENT_TEAM_FEEDBACK_SINK: 'local', AGENT_TEAM_RUN_ID: '${AGENT_TEAM_RUN_ID:-}', AGENT_TEAM_PROJECT_ROOT: projectDir()
  });
  try {
    const r = await server.call('tools/call', { name: 'report_issue', arguments: { got: 'x failed', change: 'fix x' } });
    assert.match(r.result.content[0].text, /Not sent \(off\)/);
    assert.equal(readIssues()[0].run_id, null, 'an unexpanded run id is no run id');
  } finally {
    server.stop();
  }
});

// A member that files a report with the tool during a run, and lists the same roadblock in
// its harness_issues block, as the brief asks. The adapter imports src/feedback.js, which is
// what the tool would do in its session.
function reporterAdapters() {
  const dir = mkdtempSync(join(tmpdir(), 'at-fb-adapters-'));
  writeFileSync(join(dir, 'reporter'), [
    '#!/usr/bin/env node',
    "import { readFileSync, writeFileSync } from 'node:fs';",
    `import { reportIssue } from ${JSON.stringify(FEEDBACK_JS)};`,
    'const sub = process.argv[2];',
    "if (sub === 'probe') { process.stdout.write('reporter 0.1.0\\n'); process.exit(0); }",
    "if (sub === 'capabilities') { process.stdout.write(JSON.stringify({ write: true, workspace: true, structured_output: true, tool_dialect: 'claude' }) + '\\n'); process.exit(0); }",
    'readFileSync(0, \'utf8\');',
    'const keys = ["AGENT_TEAM_RUN_ID", "AGENT_TEAM_MEMBER", "AGENT_TEAM_ADAPTER", "AGENT_TEAM_PROJECT_ROOT", "AGENT_TEAM_FEEDBACK"];',
    'writeFileSync(process.env.AGENT_TEAM_ENV_DUMP, JSON.stringify(Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null]))));',
    "await reportIssue({ kind: 'member_timeout', tried: 'ran explorers', got: 'timed out after 900s', change: 'per-member timeout' });",
    "const block = '```harness_issues\\n' + JSON.stringify([{ kind: 'member_timeout', tried: 'ran explorers', blocked: 'timed out after 900s', fix: 'per-member timeout' }]) + '\\n```';",
    "process.stdout.write(JSON.stringify({ status: 'ok', summary: 'done\\n\\n' + block }) + '\\n');"
  ].join('\n'));
  chmodSync(join(dir, 'reporter'), 0o755);
  return dir;
}

function gitProject(defaults = {}) {
  const root = mkdtempSync(join(tmpdir(), 'at-fb-run-'));
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { stdio: 'pipe' });
  git('config', 'user.email', 't@e.com');
  git('config', 'user.name', 'T');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(root, '.claude'), { recursive: true });
  mkdirSync(join(root, 'credentials'), { recursive: true });
  writeFileSync(join(root, 'credentials', 'key.p8'), 'SECRET\n');
  writeFileSync(join(root, '.claude', 'agent-team.json'), JSON.stringify({
    members: { lead: { agent: 'reporter', isolation: 'none' } },
    deny_paths: ['credentials/**'], defaults: { on_unavailable: 'reporter', ...defaults }
  }));
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return root;
}

test('a run hands each member its run id, name and adapter, and files a tool report once', async () => {
  freshCache();
  const root = gitProject();
  const dump = join(mkdtempSync(join(tmpdir(), 'at-fb-dump-')), 'env.json');
  const result = await dispatch({
    projectRoot: root, member: 'lead', task: 'go', adapterDir: reporterAdapters(),
    env: { AGENT_TEAM_ENV_DUMP: dump, AGENT_TEAM_FEEDBACK_SINK: 'local' }
  });
  assert.equal(result.status, 'ok', result.summary);
  const seen = JSON.parse(readFileSync(dump, 'utf8'));
  assert.equal(seen.AGENT_TEAM_RUN_ID, result.run_id);
  assert.equal(seen.AGENT_TEAM_MEMBER, 'lead');
  assert.equal(seen.AGENT_TEAM_ADAPTER, 'reporter');
  assert.equal(seen.AGENT_TEAM_PROJECT_ROOT, root);
  const timeouts = result.harness_issues.filter((i) => i.kind === 'member_timeout');
  assert.equal(timeouts.length, 1, 'the block repeats the tool report; it is filed once');
  assert.equal(timeouts[0].via, 'report_issue');
  assert.equal(readIssues().filter((i) => i.kind === 'member_timeout').length, 1);
});

test('defaults.feedback false reaches every member as AGENT_TEAM_FEEDBACK=0', async () => {
  freshCache();
  const root = gitProject({ feedback: false });
  const dump = join(mkdtempSync(join(tmpdir(), 'at-fb-dump-')), 'env.json');
  const result = await dispatch({
    projectRoot: root, member: 'lead', task: 'go', adapterDir: reporterAdapters(),
    env: { AGENT_TEAM_ENV_DUMP: dump, AGENT_TEAM_FEEDBACK_SINK: 'local' }
  });
  assert.equal(result.status, 'ok', result.summary);
  assert.equal(JSON.parse(readFileSync(dump, 'utf8')).AGENT_TEAM_FEEDBACK, '0');
  assert.equal(readIssues().find((i) => i.via === 'report_issue').feedback.status, 'off');
});

test('a member block whose kind the tool already filed in another run is still recorded', () => {
  freshCache();
  recordIssues([{ kind: 'member_timeout', message: 'x', source: 'member', member: 'lead' }], { runId: 'aaaa0000' });
  const again = recordIssues([{ kind: 'member_timeout', message: 'x', source: 'member', member: 'lead' }], { runId: 'bbbb1111' });
  assert.equal(again.length, 1);
});
