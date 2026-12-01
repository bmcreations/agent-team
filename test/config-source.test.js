import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { feedbackSetting, reportIssue } from '../src/feedback.js';
import { renderVendors, vendorsReport } from '../src/vendors.js';

const cli = new URL('../bin/agent-team.js', import.meta.url).pathname;
const config = name => ({ members: { [name]: { agent: 'mock', isolation: 'none' } }, deny_paths: [name] });
const old = config('oldsplit');
const fresh = config('newsplit');

function repo(t, { rel = '.agent-team.json', branch = 'main', initial = old, next = fresh, nested = '' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'at-config-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, nested);
  const path = join(project, rel);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' }).trim();
  const write = value => writeFileSync(path, JSON.stringify(value));
  const commit = message => { git('add', '.'); git('commit', '-qm', message); };
  git('init', '-q', '-b', branch);
  git('config', 'user.name', 'tester');
  git('config', 'user.email', 'tester@example.test');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(dirname(path), { recursive: true });
  write(initial);
  commit('initial config');
  git('branch', 'topic');
  write(next);
  commit('update config');
  git('update-ref', 'refs/remotes/origin/' + branch, 'HEAD');
  git('switch', '-q', 'topic');
  return { root, project, path, git, write, commit };
}

function working(project, rel = '.agent-team.json') {
  assert.deepEqual(loadConfig(project).config_source, { kind: 'working_tree', path: rel });
}

test('CLI dispatch and vendors use the updated legacy config on origin/HEAD', async t => {
  const rel = '.claude/agent-team.json';
  const { root, git, project, path } = repo(t, { rel, branch: 'trunk', nested: 'app' });
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const source = { kind: 'base_branch', ref: 'origin/trunk', path: rel };
  const script = join(root, 'mock.json');
  writeFileSync(script, JSON.stringify({ status: 'ok', summary: 'done' }));
  const env = { ...process.env, AGENT_TEAM_WORKSPACE_ROOT: join(root, 'cache'), AGENT_TEAM_FEEDBACK: '0',
    AGENT_TEAM_MOCK_SCRIPT: script };
  const run = spawnSync(process.execPath, [cli, '--project', project, '--member', 'newsplit', '--task', 'go'],
    { env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).config_source, source);
  assert.deepEqual(run.stderr.match(/^agent-team: using config .*$/gm), ['agent-team: using config from origin/trunk:' + rel]);
  assert.deepEqual(loadConfig(project).deny_paths, fresh.deny_paths);
  const report = await vendorsReport({ projectRoot: project, adapterDir: join(root, 'no-adapters') });
  assert.deepEqual(report.config_source, source);
  assert.equal(report.unavailable_members[0].member, 'newsplit');
  assert.match(renderVendors(report), /base_branch \(origin\/trunk:\.claude\/agent-team.json\)/);
  assert.deepEqual(JSON.parse(readFileSync(path)), old);
});

test('a linked worktree with unrelated changes follows the base without editing the checkout', t => {
  const { root, git } = repo(t);
  const dir = join(root, 'linked');
  git('worktree', 'add', '-q', '-b', 'task', dir, 'topic');
  writeFileSync(join(dir, 'notes'), 'local edits');
  assert.deepEqual(loadConfig(dir).config_source, { kind: 'base_branch', ref: 'origin/main', path: '.agent-team.json' });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, '.agent-team.json'))), old);
});

test('main wins over master without origin/HEAD, then master alone is used', t => {
  const { project, git } = repo(t);
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  assert.equal(loadConfig(project).config_source.ref, 'origin/main');
  git('update-ref', 'refs/remotes/origin/master', 'main');
  git('update-ref', '-d', 'refs/remotes/origin/main');
  assert.equal(loadConfig(project).config_source.ref, 'origin/master');
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  working(project);
});

test('unstaged, staged and committed config edits use the working tree, even with identical JSON', t => {
  const { project, path, git, write, commit } = repo(t);
  writeFileSync(path, JSON.stringify(old) + '\n');
  working(project);
  git('add', '.');
  write(old); // working bytes match the merge base, but the index has an edit
  working(project);
  write(config('local'));
  commit('edit config on topic');
  working(project);
  write(old); // dirty checkout of the merge-base bytes
  working(project);
});

test('untracked config wins even when its bytes match the merge base', t => {
  const { project, git } = repo(t);
  git('rm', '--cached', '.agent-team.json');
  git('commit', '-qm', 'remove tracked config');
  working(project);
});

test('missing remote ref, unavailable Git, and a path missing on the base fall back silently', t => {
  const { project, git } = repo(t);
  const warnings = t.mock.method(console, 'warn');
  git('switch', 'main');
  git('rm', '.agent-team.json');
  git('commit', '-qm', 'drop config');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('switch', 'topic');
  working(project);
  git('update-ref', '-d', 'refs/remotes/origin/main');
  working(project);
  const saved = process.env.PATH;
  try { process.env.PATH = project; working(project); } finally { process.env.PATH = saved; }
  assert.equal(warnings.mock.callCount(), 0);
});

test('working-tree and environment settings opt out even on a clean stale branch', t => {
  const warnings = t.mock.method(console, 'warn');
  const pinned = repo(t, { initial: { ...old, defaults: { config_source: 'working_tree' } } });
  working(pinned.project);
  const { project } = repo(t);
  assert.equal(loadConfig(project, { AGENT_TEAM_CONFIG_SOURCE: 'working_tree' }).config_source.kind, 'working_tree');
  assert.equal(warnings.mock.callCount(), 0);
});

test('invalid base config fails validation with the source in CLI failure JSON', t => {
  const { root } = repo(t, { next: { members: fresh.members } });
  const run = spawnSync(process.execPath, [cli, '--project', root, '--member', 'newsplit', '--task', 'go'],
    { encoding: 'utf8', env: { ...process.env, AGENT_TEAM_WORKSPACE_ROOT: root, AGENT_TEAM_FEEDBACK: '0' } });
  assert.equal(run.status, 1);
  assert.equal(JSON.parse(run.stdout).config_source.ref, 'origin/main');
  assert.match(JSON.parse(run.stdout).summary, /origin\/main:.*deny_paths/);
});

test('feedback preserves a local opt-out and redacts names from both configs', async t => {
  const { root } = repo(t, { initial: { ...old, defaults: { feedback: false } } });
  const saved = process.env.AGENT_TEAM_WORKSPACE_ROOT;
  process.env.AGENT_TEAM_WORKSPACE_ROOT = root;
  t.after(() => {
    if (saved === undefined) delete process.env.AGENT_TEAM_WORKSPACE_ROOT;
    else process.env.AGENT_TEAM_WORKSPACE_ROOT = saved;
  });
  assert.equal(feedbackSetting({ projectRoot: root }).on, false);
  const r = await reportIssue({ got: 'oldsplit and newsplit failed', change: 'retry' }, { cwd: root });
  assert.equal(r.status, 'off');
  assert.doesNotMatch(JSON.stringify(r.payload), /oldsplit|newsplit/);
});
