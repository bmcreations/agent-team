import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addMember, setMember, removeMember, unsetFields, fieldsFromValues } from '../src/members.js';
import { extendConfig, resetConfigExtensions } from '../src/config.js';

const execFileAsync = promisify(execFile);
const BIN = new URL('../bin/agent-team.js', import.meta.url).pathname;
const FIXTURE_EXT = new URL('./fixtures/extension', import.meta.url).pathname;

const BASE = {
  members: {
    lead: { agent: 'claude', isolation: 'read-only', deliverable: 'decision', x_note: 'kept' },
    worker: { agent: 'claude', reports_to: 'lead', isolation: 'workspace' },
    reviewer: { agent: 'codex', reports_to: 'lead', distinct_from: ['worker'] }
  },
  deny_paths: ['**/.env*', '*.pem'],
  defaults: { on_unavailable: 'claude', max_depth: 1 },
  x_unknown_top: { keep: [1, 2] }
};

// Written compact, as a hand-edited file might be, so a write is visible as a reformat.
function project(config = BASE, rel = '.agent-team.json') {
  const root = mkdtempSync(join(tmpdir(), 'at-members-'));
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, rel), JSON.stringify(config) + '\n');
  return { root, path: join(root, rel) };
}

const read = (path) => JSON.parse(readFileSync(path, 'utf8'));

// Refused: the error matches, the file is byte-for-byte what it was, and no temp file is left.
function assertRefused(fn, re, path) {
  const before = readFileSync(path);
  const dir = readdirSync(join(path, '..'));
  assert.throws(fn, re);
  assert.ok(readFileSync(path).equals(before), 'config changed after a refused write');
  assert.deepEqual(readdirSync(join(path, '..')), dir, 'a refused write left a file behind');
}

test('member add writes the new member and keeps every other key, as 2-space JSON', () => {
  const { root, path } = project();
  chmodSync(path, 0o600);
  const r = addMember(root, 'researcher', { agent: 'grok', model: 'grok-4', reports_to: 'lead', isolation: 'none' });
  assert.equal(r.path, path);
  assert.match(r.message, /added member "researcher"/);
  const text = readFileSync(path, 'utf8');
  const after = JSON.parse(text);
  assert.deepEqual(after.members.researcher, { agent: 'grok', model: 'grok-4', reports_to: 'lead', isolation: 'none' });
  assert.deepEqual({ ...after, members: undefined }, { ...BASE, members: undefined });
  assert.equal(after.members.lead.x_note, 'kept');
  assert.equal(text, JSON.stringify(after, null, 2) + '\n');
  assert.equal(statSync(path).mode & 0o777, 0o600, 'file mode kept');
  assert.deepEqual(readdirSync(root).sort(), ['.agent-team.json', '.claude']);
});

test('member add refuses an existing name and an invalid member, leaving the file untouched', () => {
  const { root, path } = project();
  assertRefused(() => addMember(root, 'worker', { agent: 'claude' }), /member "worker" already exists/, path);
  assertRefused(() => addMember(root, 'x', { agent: 'claude', isolation: 'worktree' }), /isolation "worktree" is not one of/, path);
  assertRefused(() => addMember(root, 'x', { model: 'sonnet' }), /member "x": "agent" is required/, path);
  assertRefused(() => addMember(root, 'x', { agent: 'claude', reports_to: 'nobody' }), /nobody/, path);
  assertRefused(() => addMember(root, '../up', { agent: 'claude' }), /member name/i, path);
  assertRefused(() => addMember(root, 'x', { agent: 'claude', allowed_tools: ['Bash'] }), /allows every command/, path);
});

test('member set changes and unsets fields; a change that fails validation is refused', () => {
  const { root, path } = project();
  setMember(root, 'reviewer', { agent: 'grok', effort: 'high' }, []);
  setMember(root, 'lead', { model: 'claude-opus-5-5' }, []);
  setMember(root, 'lead', {}, unsetFields(['deliverable']));
  const after = read(path);
  assert.deepEqual(after.members.reviewer, { agent: 'grok', reports_to: 'lead', distinct_from: ['worker'], effort: 'high' });
  assert.deepEqual(after.members.lead, { agent: 'claude', isolation: 'read-only', x_note: 'kept', model: 'claude-opus-5-5' });
  assert.deepEqual(after.deny_paths, BASE.deny_paths);

  assertRefused(() => setMember(root, 'lead', { permission_mode: 'acceptEdits' }, []), /"permission_mode" only applies to isolation "workspace"/, path);
  assertRefused(() => setMember(root, 'worker', {}, ['agent']), /"agent" is required/, path);
  assertRefused(() => setMember(root, 'lead', { reports_to: 'worker' }, []), /reporting cycle: /, path);
  assertRefused(() => setMember(root, 'ghost', { agent: 'claude' }, []), /no member "ghost"/, path);
  assertRefused(() => setMember(root, 'lead', {}, []), /nothing to change/, path);
  assertRefused(() => setMember(root, 'lead', { model: 'x' }, ['model']), /both set and unset/, path);
  assert.throws(() => unsetFields(['cloud_allow_denied']), /not a member field this command edits/);
  assert.deepEqual(unsetFields(['reports-to', 'reports_to']), ['reports_to', 'reports_to']);
});

test('member remove refuses while anyone reports to it or names it in distinct_from', () => {
  const { root, path } = project();
  assertRefused(() => removeMember(root, 'lead'), /worker, reviewer report to "lead"/, path);
  assertRefused(() => removeMember(root, 'worker'), /"worker" is named in distinct_from of reviewer/, path);
  assertRefused(() => removeMember(root, 'ghost'), /no member "ghost"/, path);
  removeMember(root, 'reviewer');
  removeMember(root, 'worker');
  assert.deepEqual(Object.keys(read(path).members), ['lead']);
});

test('member writes go to the legacy path when that is the config, and refuse with both or none', () => {
  const legacy = project(BASE, join('.claude', 'agent-team.json'));
  setMember(legacy.root, 'worker', { model: 'sonnet' }, []);
  assert.equal(read(legacy.path).members.worker.model, 'sonnet');
  assert.ok(!existsSync(join(legacy.root, '.agent-team.json')), 'no root config created');

  const both = project();
  writeFileSync(join(both.root, '.claude', 'agent-team.json'), '{}');
  assertRefused(() => setMember(both.root, 'worker', { model: 'sonnet' }, []), /both .* exist/, both.path);
  const none = mkdtempSync(join(tmpdir(), 'at-members-none-'));
  assert.throws(() => addMember(none, 'a', { agent: 'claude' }), /no agent-team config .* run \/agent-team-init/);
  assert.deepEqual(readdirSync(none), []);
});

test('member names that are Object.prototype keys are ordinary names', () => {
  const { root, path } = project();
  assertRefused(() => setMember(root, 'toString', { model: 'x' }, []), /no member "toString"/, path);
  assertRefused(() => removeMember(root, 'constructor'), /no member "constructor"/, path);
  addMember(root, 'constructor', { agent: 'claude', reports_to: 'lead' });
  assert.ok(Object.hasOwn(read(path).members, 'constructor'));
  // Assigning members.__proto__ would set the prototype, write nothing and still report success.
  assertRefused(() => addMember(root, '__proto__', { agent: 'claude', reports_to: 'lead' }), /__proto__/, path);
});

test('a file that is not valid JSON is refused unchanged', () => {
  const { root, path } = project();
  writeFileSync(path, '{"members": {');
  assertRefused(() => setMember(root, 'lead', { model: 'x' }, []), /\.agent-team\.json: /, path);
});

test('writes run the registered extension keys through validation', () => {
  extendConfig('members-test', {
    keys: { mt_tags: { default: [], validate(v, p) { if (!Array.isArray(v)) throw new Error(`${p}: "mt_tags" must be an array`); } } }
  });
  try {
    const { root, path } = project({ ...BASE, mt_tags: 'nope' });
    assertRefused(() => setMember(root, 'lead', { model: 'x' }, []), /"mt_tags" must be an array/, path);
    const ok = project({ ...BASE, mt_tags: ['a'] });
    setMember(ok.root, 'lead', { model: 'x' }, []);
    assert.deepEqual(read(ok.path).mt_tags, ['a']);
  } finally {
    resetConfigExtensions();
  }
});

test('fieldsFromValues maps flags to fields and ignores everything else', () => {
  assert.deepEqual(
    fieldsFromValues({ agent: 'codex', 'reports-to': 'lead', 'distinct-from': ['a', 'b'], project: '/p', json: false }),
    { agent: 'codex', reports_to: 'lead', distinct_from: ['a', 'b'] }
  );
});

const CACHE = mkdtempSync(join(tmpdir(), 'at-members-cache-'));
function runCli(args, env = {}) {
  return execFileAsync(process.execPath, [BIN, ...args], { env: { ...process.env, XDG_CACHE_HOME: CACHE, AGENT_TEAM_FEEDBACK: '0', ...env } }).then(
    (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
    (e) => ({ code: e.code, stdout: e.stdout ?? '', stderr: e.stderr ?? '' })
  );
}

test('CLI: member add, set and remove round trip, and org loads the result', async () => {
  const { root, path } = project();
  const add = await runCli(['member', 'add', 'scout', '--agent', 'grok', '--reports-to', 'lead', '--isolation', 'none',
    '--charter', 'Find things.', '--allowed-tools', 'x', '--project', root]);
  assert.equal(add.code, 1, 'allowed_tools on an isolation "none" member is refused');
  assert.match(JSON.parse(add.stdout).summary, /"allowed_tools" needs a clone/);

  const ok = await runCli(['member', 'add', 'scout', '--agent', 'grok', '--reports-to', 'lead', '--isolation', 'read-only',
    '--allowed-tools', 'Bash(npm test:*)', '--allowed-tools', 'Bash(git log:*)', '--project', root]);
  assert.equal(ok.code, 0, ok.stdout);
  assert.match(ok.stdout, /added member "scout"/);
  assert.deepEqual(read(path).members.scout.allowed_tools, ['Bash(npm test:*)', 'Bash(git log:*)']);

  assert.equal((await runCli(['member', 'set', 'scout', '--agent', 'codex', '--unset', 'allowed-tools', '--project', root])).code, 0);
  assert.deepEqual(read(path).members.scout, { agent: 'codex', reports_to: 'lead', isolation: 'read-only' });

  const org = await runCli(['org', '--project', root]);
  assert.equal(org.code, 0);
  assert.match(org.stdout, /scout/);

  const before = readFileSync(path);
  const refused = await runCli(['member', 'remove', 'lead', '--project', root]);
  assert.equal(refused.code, 1);
  assert.equal(JSON.parse(refused.stdout).status, 'failed');
  assert.ok(readFileSync(path).equals(before));
  assert.equal((await runCli(['member', 'remove', 'scout', '--project', root])).code, 0);
  assert.ok(!Object.hasOwn(read(path).members, 'scout'));
});

test('CLI: member flags anywhere but member add|set, and malformed member calls, exit 2', async () => {
  const { root, path } = project();
  const before = readFileSync(path);
  for (const args of [
    ['--member', 'worker', '--task', 't', '--model', 'x'],
    ['org', '--agent', 'codex'],
    ['member', 'remove', 'reviewer', '--agent', 'codex'],
    ['member', 'add', 'x', '--agent', 'claude', '--unset', 'model'],
    ['member', 'add'],
    ['member', 'rename', 'a', 'b'],
    ['member', 'set', 'a', 'b', '--model', 'x']
  ]) {
    const r = await runCli([...args, '--project', root]);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, /usage: agent-team/);
  }
  assert.ok(readFileSync(path).equals(before));
});

test('CLI: member writes validate extension keys only when the extension is loaded', async () => {
  const { root, path } = project({ ...BASE, fx_tags: 7 });
  const before = readFileSync(path);
  const r = await runCli(['member', 'set', 'lead', '--model', 'x', '--project', root], { AGENT_TEAM_EXTENSIONS: FIXTURE_EXT });
  assert.equal(r.code, 1);
  assert.match(JSON.parse(r.stdout).summary, /"fx_tags" must be an array of strings/);
  assert.ok(readFileSync(path).equals(before));
  assert.equal((await runCli(['member', 'set', 'lead', '--model', 'x', '--project', root])).code, 0, 'unknown to the core, so kept as is');
  assert.equal(read(path).fx_tags, 7);
});
