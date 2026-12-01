import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatch, retargetPaths, treeChanged } from '../src/dispatch.js';
import { readRuns } from '../src/report.js';

// Recursively collects every path anywhere under `root` whose own name contains
// `needle`, at any depth. Used to make a filesystem claim ("no workspace for X
// exists anywhere") checkable instead of just asserting on the rejection message.
function findEntriesMentioning(root, needle) {
  if (!existsSync(root)) return [];
  const hits = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.name.includes(needle)) hits.push(full);
      if (entry.isDirectory()) stack.push(full);
    }
  }
  return hits;
}

// Gives the callback its own dedicated AGENT_TEAM_WORKSPACE_ROOT, isolated from
// every other test's workspaces, and restores the previous value afterwards.
async function withWorkspaceRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'at-dsp-wsroot-'));
  const prev = process.env.AGENT_TEAM_WORKSPACE_ROOT;
  process.env.AGENT_TEAM_WORKSPACE_ROOT = root;
  try {
    return await fn(root);
  } finally {
    process.env.AGENT_TEAM_WORKSPACE_ROOT = prev;
  }
}

// dispatch creates workspaces in-process via createWorkspace, which resolves its cache
// root from AGENT_TEAM_WORKSPACE_ROOT (real process.env, not the `env` object passed to
// dispatch — that only reaches the adapter subprocess). Point it at a throwaway root so
// these tests never write into the developer's real ~/.cache.
process.env.AGENT_TEAM_WORKSPACE_ROOT = mkdtempSync(join(tmpdir(), 'at-dsp-wsroot-'));

const TEAM = {
  'eng-lead': { agent: 'mock', isolation: 'read-only', deliverable: 'decision' },
  implementer: { agent: 'mock', reports_to: 'eng-lead', isolation: 'workspace' },
  reviewer: { agent: 'mock', reports_to: 'eng-lead', isolation: 'read-only' },
  marketer: { agent: 'mock', isolation: 'none' }
};

function project(scripted, { members = TEAM, defaults = {}, denyPaths = ['credentials/**'], root = mkdtempSync(join(tmpdir(), 'at-dsp-')) } = {}) {
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { stdio: 'pipe' });
  git('config', 'user.email', 't@e.com');
  git('config', 'user.name', 'T');
  git('config', 'commit.gpgsign', 'false');   // global commit.gpgsign=true would break the fixture
  mkdirSync(join(root, '.claude'), { recursive: true });
  mkdirSync(join(root, 'credentials'), { recursive: true });
  writeFileSync(join(root, 'app.js'), 'ok\n');
  writeFileSync(join(root, 'credentials', 'key.p8'), 'SECRET\n');
  writeFileSync(join(root, '.claude', 'agent-team.json'), JSON.stringify({
    members,
    deny_paths: denyPaths,
    defaults: { on_unavailable: 'mock', ...defaults }
  }));
  const script = join(root, 'script.json');
  writeFileSync(script, JSON.stringify(scripted));
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return { root, script };
}

const adapterDir = new URL('../adapters/', import.meta.url).pathname;
const run = (root, script, member, extra = {}) => dispatch({
  projectRoot: root, member, task: 'go', adapterDir,
  env: { AGENT_TEAM_MOCK_SCRIPT: script }, ...extra
});

test('a successful run returns the result and prunes the workspace', async () => {
  const { root, script } = project({ status: 'ok', summary: 'clean' });
  const r = await run(root, script, 'implementer');
  assert.equal(r.status, 'ok');
  assert.equal(existsSync(r.workspace.dir), false, 'workspace should be pruned on success');
});

test('a member that binds a skill with no skillsDir provided is refused, not silently dropped', async () => {
  const { root, script } = project({ status: 'ok', summary: 's' }, {
    members: { ...TEAM, implementer: { ...TEAM.implementer, skill: 'some-skill' } }
  });
  await assert.rejects(
    () => run(root, script, 'implementer'),
    /member "implementer" binds skill "some-skill" but no skillsDir was provided/
  );
});

test('a workspace member that ends ok with an empty diff fails and keeps its workspace', async () => {
  const { root, script } = project({ status: 'ok', summary: 'all done', artifacts: { diff: '' } });
  const r = await run(root, script, 'implementer');
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /no changes \(empty diff\)\. Member summary: all done/);
  assert.equal(existsSync(r.workspace.dir), true, 'the workspace is kept for inspection');
});

test('an empty diff is not judged when it was unreadable, or for a read-only member', async () => {
  const unreadable = project({ status: 'ok', summary: 's', artifacts: { diff: '', diff_unreadable: true } });
  assert.equal((await run(unreadable.root, unreadable.script, 'implementer')).status, 'ok');
  const readOnly = project({ status: 'ok', summary: 's', artifacts: { diff: '' } });
  assert.equal((await run(readOnly.root, readOnly.script, 'reviewer')).status, 'ok');
  const review = project({ status: 'ok', summary: 's', artifacts: { diff: '' } }, {
    members: { ...TEAM, implementer: { ...TEAM.implementer, deliverable: 'review' } }
  });
  assert.equal((await run(review.root, review.script, 'implementer')).status, 'ok');
});

test('a manager that ends ok over a report that failed is reported failed', async () => {
  const { root, script } = project({
    by_member: {
      'eng-lead': [
        { status: 'delegating', delegations: [{ to: 'implementer', task: 'x' }, { to: 'reviewer', task: 'y' }] },
        { status: 'ok', summary: 'shipped' }
      ],
      implementer: { status: 'failed', summary: 'could not edit' },
      reviewer: { status: 'ok', summary: 'fine' }
    }
  });
  const r = await run(root, script, 'eng-lead');
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /did not finish ok: implementer \(failed\)\. Member summary: shipped/);
});

test('a manager whose retry round succeeds after a failed report stays ok', async () => {
  const { root, script } = project({
    by_member: {
      'eng-lead': [
        { status: 'delegating', delegations: [{ to: 'implementer', task: 'x' }] },
        { status: 'delegating', delegations: [{ to: 'implementer', task: 'x again' }] },
        { status: 'ok', summary: 'shipped' }
      ],
      implementer: [{ status: 'failed', summary: 'flaked' }, { status: 'ok', summary: 'edited' }]
    }
  });
  const r = await run(root, script, 'eng-lead');
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.delegated.map((d) => d.status), ['failed', 'ok']);
});

test('a task naming the manager\'s clone by path reaches the report with its own clone instead', async () => {
  const { root, script } = project({
    by_member: {
      'eng-lead': [
        { status: 'delegating', delegations: [{ to: 'implementer', task: 'edit {cwd}/app.js' }] },
        { status: 'ok', summary: 'done' }
      ],
      implementer: { status: 'ok', summary: 'edited', artifacts: { diff: 'x' } }
    }
  });
  const r = await run(root, script, 'eng-lead');
  const sub = r.delegated[0];
  assert.match(sub.received.task, new RegExp(`edit ${sub.workspace.dir}/app\\.js`));
  assert.ok(!sub.received.task.includes(r.workspace.dir), 'the lead\'s clone path must not reach the report');
});

test('a task naming the real checkout reaches a cloned member with its own clone instead', async () => {
  const { root, script } = project({});
  writeFileSync(script, JSON.stringify({
    by_member: {
      'eng-lead': [
        { status: 'delegating', delegations: [{ to: 'implementer', task: `edit ${root}/app.js` }] },
        { status: 'ok', summary: 'done' }
      ],
      implementer: { status: 'ok', summary: 'edited', artifacts: { diff: 'x' } }
    }
  }));
  const r = await run(root, script, 'eng-lead', { task: `plan the change to ${root}/app.js` });
  assert.match(r.received.task, new RegExp(`plan the change to ${r.workspace.dir}/app\\.js`));
  const sub = r.delegated[0];
  assert.match(sub.received.task, new RegExp(`edit ${sub.workspace.dir}/app\\.js`));
  assert.ok(!sub.received.task.includes(`${root}/`), 'the real checkout\'s path must not reach the report');
});

test('retargetPaths moves only whole paths', () => {
  assert.equal(retargetPaths('/r and /r/a.js and /r-other/b and "/r"', ['/r'], '/c'),
    '/c and /c/a.js and /r-other/b and "/c"');
  assert.equal(retargetPaths('Edit the files in /r. Then /r.bak stays, and so does /r.js.', ['/r'], '/c'),
    'Edit the files in /c. Then /r.bak stays, and so does /r.js.');
  assert.equal(retargetPaths('Work in /r.', ['/r'], '/c'), 'Work in /c.');
});

test('treeChanged counts a cloud member only when it pushes a branch', () => {
  assert.equal(treeChanged({ status: 'ok', cloud: { push_branch: null } }), false, 'read-only cloud member');
  assert.equal(treeChanged({ status: 'ok', cloud: { push_branch: 'agent-team/w-1' } }), true);
  assert.equal(treeChanged({ status: 'failed', cloud: { push_branch: 'agent-team/w-1' } }), false);
  assert.equal(treeChanged({ status: 'ok', delegated: [{ delegated: [{ artifacts: { diff: 'd' } }] }] }), true,
    'a diff anywhere in the tree counts');
});

test('--expect-changes fails an ok run whose tree produced no diff', async () => {
  const quiet = project({ by_member: { 'eng-lead': { status: 'ok', summary: 'planned it' } } });
  const r = await run(quiet.root, quiet.script, 'eng-lead', { expectChanges: true });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /expected to change something.*Summary: planned it/);
  assert.equal((await run(quiet.root, quiet.script, 'eng-lead')).status, 'ok', 'without the flag it stays ok');

  const changed = project({
    by_member: {
      'eng-lead': [
        { status: 'delegating', delegations: [{ to: 'implementer', task: 'x' }] },
        { status: 'ok', summary: 'shipped' }
      ],
      implementer: { status: 'ok', summary: 'edited', artifacts: { diff: 'diff --git a/app.js' } }
    }
  });
  assert.equal((await run(changed.root, changed.script, 'eng-lead', { expectChanges: true })).status, 'ok');
});

test('a manager\'s brief says which reports can edit files', async () => {
  const { root, script } = project({ by_member: { 'eng-lead': { status: 'ok', summary: 's' } } });
  const r = await run(root, script, 'eng-lead');
  assert.match(r.received.task, /^- implementer: Can edit files\.$/m);
  assert.doesNotMatch(r.received.task, /- reviewer:/);
});

test('a failed run KEEPS the workspace for inspection', async () => {
  const { root, script } = project({ status: 'failed', summary: 'exploded' });
  const r = await run(root, script, 'implementer');
  assert.equal(r.status, 'failed');
  assert.equal(existsSync(r.workspace.dir), true, 'workspace should survive a failure');
});

test('a timed-out run also keeps the workspace', async () => {
  const { root, script } = project({ hang: true });
  const r = await run(root, script, 'implementer', { timeoutMs: 1500 });
  assert.equal(r.status, 'timeout');
  assert.equal(existsSync(r.workspace.dir), true, 'a timeout is a failure; keep the evidence');
});

test('the adapter is handed a workspace it cannot read the secret from', async () => {
  const { root, script } = project({ status: 'ok', summary: 's' });
  const r = await run(root, script, 'implementer');
  assert.ok(r.received.cwd.includes('workspaces'));
  assert.equal(existsSync(join(r.received.cwd, 'credentials', 'key.p8')), false);
});

test('an unknown member fails before any workspace is created', async () => {
  await withWorkspaceRoot(async (wsRoot) => {
    const { root, script } = project({ status: 'ok', summary: 's' });
    await assert.rejects(() => run(root, script, 'nope'), /unknown member/);
    assert.deepEqual(
      findEntriesMentioning(wsRoot, 'nope'), [],
      'no directory anywhere under the workspace root should mention the unknown member'
    );
  });
});

test('the brief names the checkout a clone came from, and a none member, with no clone, gets none', async () => {
  const { root, script } = project({ status: 'ok', summary: 's' });
  assert.equal((await run(root, script, 'implementer')).received.source_root, root);
  assert.equal((await run(root, script, 'reviewer')).received.source_root, root);
  assert.equal('source_root' in (await run(root, script, 'marketer')).received, false);
});

test('an isolation-none member runs without a repository', async () => {
  const { root, script } = project({ status: 'ok', summary: 'copy written' });
  const r = await run(root, script, 'marketer');
  assert.equal(r.status, 'ok');
  assert.equal(r.received.read_only, true);
  assert.equal(existsSync(join(r.received.cwd, '.git')), false);
});

test('a manager delegates, its report runs, and the manager synthesises', async () => {
  const { root, script } = project({
    by_member: {
      'eng-lead': [
        { status: 'delegating', delegations: [{ to: 'implementer', task: 'build it' }] },
        { status: 'ok', summary: 'synthesized from delegated results' }
      ],
      implementer: { status: 'ok', summary: 'built' }
    }
  });
  const r = await run(root, script, 'eng-lead');
  assert.equal(r.status, 'ok');
  assert.equal(r.delegated.length, 1);
  assert.equal(r.delegated[0].member, 'implementer');
  assert.equal(r.delegated[0].status, 'ok');
  // the second call to the manager carried the report's result
  assert.match(r.received.task, /Results from your reports/);
  assert.match(r.received.task, /built/);
});

test('delegating outside your direct reports is refused', async () => {
  const { root, script } = project({
    by_member: {
      'eng-lead': { status: 'delegating', delegations: [{ to: 'marketer', task: 'x' }] }
    }
  });
  await assert.rejects(() => run(root, script, 'eng-lead'), /not a direct report/);
});

test('a 1-level delegation-boundary violation leaves nothing under the workspace root', async () => {
  await withWorkspaceRoot(async (wsRoot) => {
    const { root, script } = project({
      by_member: {
        'eng-lead': { status: 'delegating', delegations: [{ to: 'marketer', task: 'x' }] }
      }
    });
    await assert.rejects(() => run(root, script, 'eng-lead'), /not a direct report/);
    assert.deepEqual(
      findEntriesMentioning(wsRoot, 'eng-lead'), [],
      'the manager workspace should be pruned, not stranded, when the boundary throws'
    );
  });
});

test('a 3-level delegation-boundary violation cleans both ancestor workspaces', async () => {
  const CHAIN = {
    manager: { agent: 'mock', isolation: 'workspace' },
    b: { agent: 'mock', reports_to: 'manager', isolation: 'workspace' },
    outsider: { agent: 'mock', isolation: 'workspace' }
  };
  await withWorkspaceRoot(async (wsRoot) => {
    const { root, script } = project({
      by_member: {
        manager: { status: 'delegating', delegations: [{ to: 'b', task: 'x' }] },
        b: { status: 'delegating', delegations: [{ to: 'outsider', task: 'y' }] }
      }
    }, { members: CHAIN });
    await assert.rejects(() => run(root, script, 'manager'), /not a direct report/);
    const stranded = [
      ...findEntriesMentioning(wsRoot, 'manager-'),
      ...findEntriesMentioning(wsRoot, 'b-')
    ];
    assert.deepEqual(
      stranded, [],
      'both ancestor workspaces (manager and b) should be pruned as the error propagates'
    );
  });
});

test('the reporting-line error message is unchanged by the pruning fix', async () => {
  const { root, script } = project({
    by_member: {
      'eng-lead': { status: 'delegating', delegations: [{ to: 'marketer', task: 'x' }] }
    }
  });
  await assert.rejects(
    () => run(root, script, 'eng-lead'),
    /member "eng-lead" may not delegate to "marketer" — not a direct report \(reports: implementer, reviewer\)/
  );
});

test('a failed result still keeps its workspace even after the pruning fix', async () => {
  await withWorkspaceRoot(async (wsRoot) => {
    const { root, script } = project({ status: 'failed', summary: 'exploded' });
    const r = await run(root, script, 'implementer');
    assert.equal(r.status, 'failed');
    assert.equal(existsSync(r.workspace.dir), true);
    assert.notDeepEqual(
      findEntriesMentioning(wsRoot, 'implementer-'), [],
      'a failed result must still leave its workspace on disk for inspection'
    );
  });
});

test('delegating with an empty list is a protocol error, not an infinite loop', async () => {
  const { root, script } = project({
    by_member: { 'eng-lead': { status: 'delegating', delegations: [] } }
  });
  const r = await run(root, script, 'eng-lead');
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /no delegations/);
});

// delegations comes straight from adapter stdout, which this project's own threat model
// treats as untrusted — a malformed entry must produce a clear error, not crash reading
// .to off it.
test('a null delegation entry produces a clear error, not a raw TypeError', async () => {
  const { root, script } = project({
    by_member: { 'eng-lead': { status: 'delegating', delegations: [null] } }
  });
  await assert.rejects(() => run(root, script, 'eng-lead'), (err) => {
    assert.match(err.message, /malformed delegation/);
    assert.doesNotMatch(err.message, /Cannot read propert/);
    return true;
  });
});

test('a delegation entry with a non-string "to" produces a clear error', async () => {
  const { root, script } = project({
    by_member: { 'eng-lead': { status: 'delegating', delegations: [{ to: 42, task: 'x' }] } }
  });
  await assert.rejects(() => run(root, script, 'eng-lead'), (err) => {
    assert.match(err.message, /malformed delegation/);
    assert.match(err.message, /42/);
    return true;
  });
});

test('a delegation entry with an empty "to" produces a clear error', async () => {
  const { root, script } = project({
    by_member: { 'eng-lead': { status: 'delegating', delegations: [{ to: '', task: 'x' }] } }
  });
  await assert.rejects(() => run(root, script, 'eng-lead'), /malformed delegation/);
});

test('max_depth stops a manager from delegating past the limit', async () => {
  const { root, script } = project({
    by_member: {
      'eng-lead': { status: 'delegating', delegations: [{ to: 'implementer', task: 'x' }] },
      implementer: { status: 'ok', summary: 'built' }
    }
  }, { defaults: { max_depth: 0 } });
  const r = await run(root, script, 'eng-lead');
  // at depth 0 of max 0 the brief forbids delegating, and the dispatcher enforces it too
  assert.equal(r.received.can_delegate, false);
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /max_depth/);
});

test('max_delegations bounds the total number of adapter runs', async () => {
  const { root, script } = project({
    by_member: {
      'eng-lead': { status: 'delegating', delegations: [{ to: 'implementer', task: 'x' }] },
      implementer: { status: 'ok', summary: 'built' }
    }
  }, { defaults: { max_delegations: 2 } });
  const r = await run(root, script, 'eng-lead');
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /budget/);
});

test('a deny_paths entry matching nothing is warned about and returned in the result', async () => {
  const { root, script } = project(
    { status: 'ok', summary: 'clean' },
    { denyPaths: ['credentials/**', 'nope/never/matches/**'] }
  );
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const r = await run(root, script, 'implementer');
    assert.equal(r.status, 'ok');
    assert.deepEqual(r.unmatchedDenyPaths, ['nope/never/matches/**']);
    assert.ok(
      warnings.some((w) => w.includes('nope/never/matches/**')),
      `expected a console.warn naming the unmatched entry, got: ${JSON.stringify(warnings)}`
    );
  } finally {
    console.warn = originalWarn;
  }
});

test('the unmatched deny_paths warning does not assert the entry matched nothing', async () => {
  const { root, script } = project(
    { status: 'ok', summary: 'clean' },
    { denyPaths: ['credentials/**', 'nope/never/matches/**'] }
  );
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const r = await run(root, script, 'implementer');
    assert.equal(r.status, 'ok');
    const warning = warnings.find((w) => w.includes('nope/never/matches/**'));
    assert.ok(warning, `expected a console.warn naming the unmatched entry, got: ${JSON.stringify(warnings)}`);
    // An entry can land in unmatchedDenyPaths for two different reasons: it matched no
    // tracked file, or it matched some but a more specific overlapping entry won
    // arbitration for every one of them (check-ignore -v reports only the winning
    // pattern per path — see finding 4's comment in src/workspace.js). The second case
    // did match something, so a warning claiming it "matched nothing" would be false for
    // exactly the entries most likely to trigger it in a real config.
    assert.doesNotMatch(warning, /matched nothing/);
  } finally {
    console.warn = originalWarn;
  }
});

test('an isolation-none run reports no unmatched deny_paths rather than throwing', async () => {
  const { root, script } = project(
    { status: 'ok', summary: 'copy written' },
    { denyPaths: ['credentials/**', 'nope/never/matches/**'] }
  );
  const r = await run(root, script, 'marketer');
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.unmatchedDenyPaths, []);
});

test('a dropped tracked symlink is warned about and returned in the result', async () => {
  const { root, script } = project({ status: 'ok', summary: 'clean' });
  // project() already committed app.js/credentials/key.p8 — add a tracked symlink on top
  // and re-commit, following the same pattern the workspace.test.js fixtures use.
  symlinkSync(join(root, 'app.js'), join(root, 'app-link'));
  execFileSync('git', ['-C', root, 'add', '-A'], { stdio: 'pipe' });
  execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'add symlink'], { stdio: 'pipe' });

  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const r = await run(root, script, 'implementer');
    assert.equal(r.status, 'ok');
    assert.deepEqual(r.droppedSymlinks, ['app-link']);
    assert.ok(
      warnings.some((w) => w.includes('app-link')),
      `expected a console.warn naming the dropped symlink, got: ${JSON.stringify(warnings)}`
    );
  } finally {
    console.warn = originalWarn;
  }
});

test('an isolation-none run reports no dropped symlinks rather than throwing', async () => {
  const { root, script } = project({ status: 'ok', summary: 'copy written' });
  const r = await run(root, script, 'marketer');
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.droppedSymlinks, []);
});

// --- R12-5: correlate a dropped symlink with the deny_paths entry it defeated ---

test('a dropped symlink that defeated the deny_paths entry naming it gets one correlated warning', async () => {
  const { root, script } = project({ status: 'ok', summary: 'clean' }, { denyPaths: ['credentials/'] });
  // Replace project()'s plain credentials/key.p8 with the r3 shape: `credentials` is now a
  // tracked symlink to a tracked `realsecrets/` directory. `credentials/` (trailing-slash,
  // directory-only) does not match a symlink entry, so it goes to unmatchedDenyPaths; the
  // symlink itself is unconditionally dropped; and realsecrets/key.pem — tracked under its
  // own, never-denied name — still ships. The operator wrote `credentials/` meaning to deny
  // the secret, saw a `credentials` entry drop, and (before this fix) had to notice on their
  // own that the two facts are related.
  execFileSync('git', ['-C', root, 'rm', '-q', '-r', 'credentials'], { stdio: 'pipe' });
  mkdirSync(join(root, 'realsecrets'), { recursive: true });
  writeFileSync(join(root, 'realsecrets', 'key.pem'), 'TOP_SECRET_XYZ\n');
  symlinkSync('realsecrets', join(root, 'credentials'));
  execFileSync('git', ['-C', root, 'add', '-A'], { stdio: 'pipe' });
  execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'symlink credentials to realsecrets'], { stdio: 'pipe' });

  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const r = await run(root, script, 'implementer');
    assert.equal(r.status, 'ok');
    // Sanity: both underlying facts must still be present, unchanged — this is an additional
    // warning, not a replacement for either list.
    assert.deepEqual(r.droppedSymlinks, ['credentials']);
    assert.deepEqual(r.unmatchedDenyPaths, ['credentials/']);
    assert.ok(
      warnings.some((w) => w.includes('credentials/') && w.includes('credentials') && /probably did not cover/.test(w)),
      `expected one correlated warning naming both the deny entry and the dropped symlink, got: ${JSON.stringify(warnings)}`
    );
  } finally {
    console.warn = originalWarn;
  }
});

test('a dropped symlink whose name matches no deny_paths entry gets no correlated warning', async () => {
  const { root, script } = project({ status: 'ok', summary: 'clean' });
  // r2's shape: a symlink deny_paths never named at all — unmatchedDenyPaths is empty
  // (the default 'credentials/**' entry matches the plain credentials/key.p8 tracked file),
  // so there is nothing for 'escape-link' to correlate with.
  symlinkSync(join(root, 'app.js'), join(root, 'escape-link'));
  execFileSync('git', ['-C', root, 'add', '-A'], { stdio: 'pipe' });
  execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'add escape-link'], { stdio: 'pipe' });

  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const r = await run(root, script, 'implementer');
    assert.equal(r.status, 'ok');
    assert.deepEqual(r.droppedSymlinks, ['escape-link']);
    assert.deepEqual(r.unmatchedDenyPaths, [], 'sanity: nothing unmatched, so no correlation is possible');
    assert.ok(
      warnings.every((w) => !/probably did not cover/.test(w)),
      `expected no correlated warning, got: ${JSON.stringify(warnings)}`
    );
  } finally {
    console.warn = originalWarn;
  }
});

test('a delegation is appended to the run log as one tree, with each manager round summed', async () => {
  await withWorkspaceRoot(async () => {
    const usage = (cost, advisor) => ({
      model: 'claude-opus-5-5', advisor_skipped: false,
      duration_ms: 1000, turns: 3, cost_usd: cost, session_id: `s-${cost}`, advisor_calls: advisor,
      models: { 'claude-opus-5-5': { input_tokens: 10, output_tokens: 2, cost_usd: cost } }
    });
    const { root, script } = project({
      by_member: {
        'eng-lead': [
          { status: 'delegating', delegations: [{ to: 'implementer', task: 'build it' }], usage: usage(0.5, 1) },
          { status: 'ok', summary: 'synthesized', usage: usage(0.25, 0) }
        ],
        implementer: { status: 'ok', summary: 'built', usage: usage(1, 2) }
      }
    }, { members: { ...TEAM, 'eng-lead': { ...TEAM['eng-lead'], effort: 'high' } } });
    const r = await run(root, script, 'eng-lead');
    assert.equal(r.status, 'ok');

    const runs = readRuns(root);
    assert.equal(runs.length, 1);
    const { tree, task } = runs[0];
    assert.equal(task, 'go');
    assert.equal(tree.member, 'eng-lead');
    assert.equal(tree.usage.cost_usd, 0.75);
    assert.equal(tree.usage.turns, 6);
    assert.equal(tree.usage.advisor_calls, 1);
    assert.deepEqual(tree.usage.session_ids, ['s-0.5', 's-0.25']);
    // summing rounds keeps what does not add up
    assert.equal(tree.usage.model, 'claude-opus-5-5');
    assert.equal(tree.usage.advisor_skipped, false);
    assert.equal(tree.effort, 'high');
    assert.equal(tree.delegated[0].effort, null);
    assert.equal(tree.delegated.length, 1);
    assert.equal(tree.delegated[0].member, 'implementer');
    assert.equal(tree.delegated[0].usage.advisor_calls, 2);
    assert.equal('diff' in tree, false);
    assert.equal('workspace' in tree.delegated[0], false);
    // claude reports no token total, so the summed usage gets no tokens key
    assert.equal('tokens' in tree.usage, false);
  });
});

test("a manager's token totals are summed across its rounds", async () => {
  // The agy adapter reports usage.tokens, which the report's tokens column reads.
  await withWorkspaceRoot(async () => {
    const usage = (tokens) => ({
      model: 'gemini-4-hydrogen-medium', duration_ms: 1000, turns: 2, cost_usd: null,
      session_id: `s-${tokens}`, tokens,
      models: { 'gemini-4-hydrogen-medium': { input_tokens: tokens - 10, output_tokens: 10, cost_usd: null } }
    });
    const { root, script } = project({
      by_member: {
        'eng-lead': [
          { status: 'delegating', delegations: [{ to: 'implementer', task: 'build it' }], usage: usage(100) },
          { status: 'ok', summary: 'synthesized', usage: usage(40) }
        ],
        implementer: { status: 'ok', summary: 'built', usage: usage(7) }
      }
    });
    await run(root, script, 'eng-lead');
    const { tree } = readRuns(root)[0];
    assert.equal(tree.usage.tokens, 140);
    assert.equal(tree.usage.cost_usd, null);
    assert.deepEqual(tree.usage.models['gemini-4-hydrogen-medium'], { input_tokens: 120, output_tokens: 20, cost_usd: null });
    assert.equal(tree.delegated[0].usage.tokens, 7);
  });
});

test('a subdirectory and every worktree of a repo read the same run log', async () => {
  await withWorkspaceRoot(async () => {
    const { root, script } = project({ status: 'ok', summary: 'fine' });
    await run(root, script, 'reviewer');
    mkdirSync(join(root, 'sub'));
    assert.equal(readRuns(join(root, 'sub')).length, 1);

    const worktree = join(mkdtempSync(join(tmpdir(), 'at-dsp-wt-')), 'wt');
    execFileSync('git', ['-C', root, 'worktree', 'add', '-q', '-b', 'side', worktree], { stdio: 'pipe' });
    await run(worktree, script, 'reviewer');
    assert.equal(readRuns(root).length, 2);
    assert.equal(readRuns(worktree).length, 2);
  });
});

test('a dispatch that throws is still logged as a failed run', async () => {
  await withWorkspaceRoot(async () => {
    const { root, script } = project({ status: 'ok', summary: 's' }, {
      members: { ...TEAM, implementer: { ...TEAM.implementer, skill: 'some-skill' } }
    });
    await assert.rejects(() => run(root, script, 'implementer'));
    const runs = readRuns(root);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].tree.status, 'failed');
    assert.match(runs[0].tree.summary, /binds skill/);
  });
});

// Two projects side by side under one directory, the way sibling platform repos sit next to
// an orchestrator repo. The app team's lead delegates to "ios", which is the ios project's team.
const IOS_TEAM = {
  'ios-lead': { agent: 'mock', isolation: 'read-only', deliverable: 'decision' },
  'ios-worker': { agent: 'mock', reports_to: 'ios-lead', isolation: 'workspace' }
};

function teams(scripted, { app = {}, ios = {}, iosDeny = ['secrets/**'] } = {}) {
  const parent = mkdtempSync(join(tmpdir(), 'at-dsp-teams-'));
  const iosProject = project({}, { root: join(parent, 'ios'), members: IOS_TEAM, denyPaths: iosDeny, ...ios });
  const appProject = project(scripted, {
    root: join(parent, 'app'),
    members: {
      lead: { agent: 'mock', isolation: 'read-only', deliverable: 'decision' },
      ios: { team: '../ios', reports_to: 'lead', charter: 'Owns the iOS app.' },
      ...(app.members ?? {})
    },
    defaults: app.defaults ?? {}
  });
  return { parent, app: appProject, ios: iosProject };
}

test('a manager delegates to another team, which runs under its own config', async () => {
  const { app, ios } = teams({
    by_member: {
      lead: [
        { status: 'delegating', delegations: [{ to: 'ios', task: 'add the button' }] },
        { status: 'ok', summary: 'both platforms done' }
      ],
      'ios-lead': [
        { status: 'delegating', delegations: [{ to: 'ios-worker', task: 'edit the view' }] },
        { status: 'ok', summary: 'ios button added' }
      ],
      'ios-worker': { status: 'ok', summary: 'edited' }
    }
  });
  const r = await run(app.root, app.script, 'lead');
  assert.equal(r.status, 'ok');

  const [team] = r.delegated;
  assert.equal(team.member, 'ios');
  assert.equal(team.team.path, ios.root);
  assert.equal(team.team.member, 'ios-lead');
  assert.equal(team.summary, 'ios button added');

  const [lead] = team.delegated;
  assert.equal(lead.member, 'ios-lead');
  assert.match(lead.received.task, /add the button/);
  const [worker] = lead.delegated;
  assert.equal(worker.member, 'ios-worker');
  assert.deepEqual(worker.received.deny_paths, ['secrets/**'], 'the other team\'s deny_paths apply');
  assert.equal(worker.received.source_root, ios.root, 'the other team\'s member points at its own checkout');
  assert.equal(r.received.source_root, app.root);

  assert.match(r.received.task, /ios button added/);
});

test('--expect-changes sees a diff made inside another team', async () => {
  const script = (worker) => ({
    by_member: {
      lead: [
        { status: 'delegating', delegations: [{ to: 'ios', task: 'add the button' }] },
        { status: 'ok', summary: 'done' }
      ],
      'ios-lead': [
        { status: 'delegating', delegations: [{ to: 'ios-worker', task: 'edit the view' }] },
        { status: 'ok', summary: 'ios done' }
      ],
      'ios-worker': worker
    }
  });
  const changed = teams(script({ status: 'ok', summary: 'edited', artifacts: { diff: 'diff --git a/View.swift' } }));
  assert.equal((await run(changed.app.root, changed.app.script, 'lead', { expectChanges: true })).status, 'ok');

  const quiet = teams(script({ status: 'ok', summary: 'looked' }));
  assert.equal((await run(quiet.app.root, quiet.app.script, 'lead', { expectChanges: true })).status, 'failed');
});

test('a manager\'s brief says which report is another team', async () => {
  const { app } = teams({
    by_member: { lead: { status: 'ok', summary: 'nothing to do' } }
  });
  const r = await run(app.root, app.script, 'lead');
  assert.match(r.received.task, /- ios: Owns the iOS app\. Another team, in \.\.\/ios\./);
});

test('another team\'s runs spend the dispatching team\'s max_delegations', async () => {
  const { app } = teams({
    by_member: {
      lead: { status: 'delegating', delegations: [{ to: 'ios', task: 'x' }] },
      'ios-lead': { status: 'delegating', delegations: [{ to: 'ios-worker', task: 'y' }] },
      'ios-worker': { status: 'ok', summary: 'edited' }
    }
  }, { app: { defaults: { max_delegations: 4 } } });
  const r = await run(app.root, app.script, 'lead');
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /budget/);
  // lead, ios-lead, ios-worker, ios-lead again: the app's four runs are spent, so the ios
  // team's second worker is refused although its own config allows 12.
  const iosLead = r.delegated[0].delegated[0];
  assert.deepEqual(iosLead.delegated.map((d) => d.status), ['ok', 'failed']);
  assert.match(iosLead.delegated[1].summary, /budget/);
  assert.match(r.delegated[0].summary, /budget/);
});

test('a team that delegates back to a team already in the chain is refused', async () => {
  const { app, ios } = teams({
    by_member: {
      lead: { status: 'delegating', delegations: [{ to: 'ios', task: 'x' }] },
      'ios-lead': { status: 'delegating', delegations: [{ to: 'back', task: 'y' }] }
    }
  }, {
    ios: { members: { ...IOS_TEAM, back: { team: '../app', reports_to: 'ios-lead' } } }
  });
  await assert.rejects(() => run(app.root, app.script, 'lead'), /already in this delegation/);
  assert.ok(ios.root);
});

test('a relative team path from a linked worktree resolves from the main checkout', async () => {
  const { app } = teams({
    by_member: {
      lead: [
        { status: 'delegating', delegations: [{ to: 'ios', task: 'x' }] },
        { status: 'ok', summary: 'done' }
      ],
      'ios-lead': { status: 'ok', summary: 'ios done' }
    }
  });
  const worktree = join(mkdtempSync(join(tmpdir(), 'at-dsp-wt-')), 'wt');
  execFileSync('git', ['-C', app.root, 'worktree', 'add', '-q', '-b', 'side', worktree], { stdio: 'pipe' });
  const r = await run(worktree, app.script, 'lead');
  assert.equal(r.status, 'ok');
  assert.equal(r.delegated[0].summary, 'ios done');
});

test('a team member can be dispatched directly', async () => {
  const { app } = teams({ by_member: { 'ios-lead': { status: 'ok', summary: 'direct' } } });
  const r = await run(app.root, app.script, 'ios');
  assert.equal(r.status, 'ok');
  assert.equal(r.delegated[0].member, 'ios-lead');
  const [logged] = readRuns(app.root).slice(-1);
  assert.equal(logged.tree.team.member, 'ios-lead');
  assert.equal(logged.tree.delegated[0].member, 'ios-lead');
});

test('a team with no config is refused with its path', async () => {
  const { app } = teams({ by_member: {} }, {
    app: { members: { android: { team: '../android', reports_to: 'lead' } } }
  });
  await assert.rejects(() => run(app.root, app.script, 'android'), /no agent-team config for team "\.\.\/android"/);
});

// Exercise both shipped adapters through dispatch, replacing only the vendor binaries.
async function advisorReview({ advisor = 'fable', post = 'ACCEPT', fail = false } = {}) {
  const { root } = project({}, { members: {
    reviewer: { agent: 'codex', isolation: 'read-only', deliverable: 'review', advisor }
  } });
  const bin = mkdtempSync(join(tmpdir(), 'at-advisor-'));
  const calls = join(bin, 'calls.jsonl');
  const stub = (name, body) => writeFileSync(join(bin, name), [
    '#!/usr/bin/env node', "const fs = require('node:fs');", 'const argv = process.argv.slice(2);',
    'const record = (data) => fs.appendFileSync(process.env.CALLS, JSON.stringify(data) + "\\n");',
    body
  ].join('\n'), { mode: 0o755 });
  stub('codex', `
    if (argv[0] === '--version') process.exit(0);
    record({ vendor: 'codex', brief: argv.at(-1) });
    fs.writeFileSync(argv[argv.indexOf('-o') + 1], argv.at(-1).includes('# Advisor feedback') ? 'revised' : 'initial');
    console.log(JSON.stringify({ detail: 'x'.repeat(20000), event: 'tool completed' }));
    console.error('private stderr');
  `);
  stub('claude', `
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    record({ vendor: 'claude', argv, input });
    if (process.env.FAIL === 'true') { console.error('advisor unavailable'); process.exit(1); }
    console.log(JSON.stringify({
      result: input.answer ? process.env.POST : 'Check zero.',
      total_cost_usd: 0.125,
      modelUsage: { 'resolved-fable': { inputTokens: 2, cacheReadInputTokens: 3, outputTokens: 1, costUSD: 0.125 } }
    }));
  `);
  const result = await dispatch({
    projectRoot: root, member: 'reviewer', task: 'Review arithmetic', adapterDir,
    env: { PATH: bin + ':' + process.env.PATH, AGENT_TEAM_CODEX_BIN: join(bin, 'codex'),
      CODEX_API_KEY: 'fixture', CALLS: calls, POST: post, FAIL: String(fail) }
  });
  return { result, calls: readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse) };
}

test('dispatcher injects pre advice and an accepted Codex answer takes one member run', async () => {
  const { calls, result } = await advisorReview();
  assert.deepEqual(calls.map(c => c.vendor), ['claude', 'codex', 'claude']);
  for (const { argv } of [calls[0], calls[2]]) {
    assert.equal(argv[argv.indexOf('--model') + 1], 'fable');
    assert.equal(argv[argv.indexOf('--tools') + 1], '');
    assert.ok(argv.includes('--safe-mode') && argv.includes('--strict-mcp-config'));
  }
  assert.match(calls[0].input.brief, /Review arithmetic/);
  assert.match(calls[1].brief, /# Advisor\n\nCheck zero\./);
  assert.equal(calls[2].input.brief, calls[1].brief);
  assert.equal(calls[2].input.answer, 'initial');
  assert.match(calls[2].input.trace, /tool completed/);
  assert.doesNotMatch(calls[2].input.trace, /private stderr/);
  assert.equal(calls[2].input.trace.length, 16000);
  assert.equal(result.status, 'ok');
  assert.equal(result.advisor, 'fable');
  assert.equal(result.usage.advisor_calls, 2);
  assert.equal(result.usage.advisor_reran, false);
  assert.equal(result.usage.advisor_skipped, false);
  assert.deepEqual(result.usage.models['resolved-fable'], { input_tokens: 10, output_tokens: 2, cost_usd: 0.25 });
});

test('blocking advisor feedback goes to exactly one fresh member run', async () => {
  const { calls, result } = await advisorReview({ post: 'BLOCK\nGive a counterexample.' });
  assert.deepEqual(calls.map(c => c.vendor), ['claude', 'codex', 'claude', 'codex']);
  assert.match(calls[3].brief, /Give a counterexample\./);
  assert.equal(result.summary, 'revised');
  assert.equal(result.usage.advisor_reran, true);
});

test('an unavailable advisor leaves the member running and records the failed stage', async () => {
  const { result, calls } = await advisorReview({ fail: true });
  assert.deepEqual(calls.map(c => c.vendor), ['claude', 'codex']);
  assert.equal(result.status, 'ok');
  assert.equal(result.summary, 'initial');
  assert.equal(result.usage.advisor_calls, 0);
  assert.match(result.usage.advisor_skipped, /pre: advisor unavailable/);
});

test('an invalid verdict preserves the member answer and advisor usage', async () => {
  const { result, calls } = await advisorReview({ post: 'Maybe' });
  assert.equal(calls.length, 3);
  assert.equal(result.summary, 'initial');
  assert.equal(result.usage.advisor_calls, 2);
  assert.equal(result.usage.advisor_skipped, 'post: invalid verdict');
});

test('a member without a configured advisor makes no advisor calls', async () => {
  const { result, calls } = await advisorReview({ advisor: null });
  assert.deepEqual(calls.map(c => c.vendor), ['codex']);
  assert.doesNotMatch(calls[0].brief, /# Advisor/);
  assert.equal(result.usage, null);
});
