import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listAdapters, vendorsReport, renderVendors } from '../src/vendors.js';

const execFileAsync = promisify(execFile);
const BIN = new URL('../bin/agent-team.js', import.meta.url).pathname;

function script(dir, name, body, mode = 0o755) {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, name), mode);
}

// alpha and zeta are local CLIs (zeta's binary is missing), far is a remote adapter whose probe
// checks a variable. mock, a non-executable file, a dotfile and a directory are not listed.
function fakeAdapters() {
  const dir = mkdtempSync(join(tmpdir(), 'at-vendors-'));
  script(dir, 'alpha', 'case "$1" in probe) echo "alpha 1.2.3";; capabilities) echo \'{"write":true,"workspace":true}\';; esac');
  script(dir, 'zeta', 'case "$1" in probe) echo "zeta not on PATH" >&2; exit 1;; capabilities) echo \'{"write":true}\';; esac');
  script(dir, 'far', 'case "$1" in probe) echo "far needs FAR_KEY" >&2; exit 1;; capabilities) echo \'{"remote":true}\';; esac');
  script(dir, 'mock', 'echo "mock 0.1.0"');
  script(dir, 'README', 'not an adapter', 0o644);
  script(dir, '.hidden', 'exit 0');
  mkdirSync(join(dir, 'lib'));
  return dir;
}

function project(config, rel = '.agent-team.json') {
  const root = mkdtempSync(join(tmpdir(), 'at-vendors-proj-'));
  if (config !== undefined) {
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, rel), JSON.stringify(config));
  }
  return root;
}

test('listAdapters lists every executable in the directory except mock', () => {
  assert.deepEqual(listAdapters(fakeAdapters()), ['alpha', 'far', 'zeta']);
});

test('vendors probes local CLIs and leaves remote adapters unprobed when no member uses them', async () => {
  const r = await vendorsReport({ projectRoot: project(), adapterDir: fakeAdapters() });
  assert.deepEqual(r.adapters, [
    { name: 'alpha', kind: 'cli', status: 'binary_found', detail: 'alpha 1.2.3' },
    { name: 'far', kind: 'remote', status: 'not_checked', detail: null },
    { name: 'zeta', kind: 'cli', status: 'unavailable', detail: 'zeta not on PATH' }
  ]);
  assert.equal(r.config, null);
  assert.equal(r.error, null);
  const text = renderVendors(r);
  assert.match(text, /does not check that you are logged in/);
  assert.match(text, /alpha {2}binary found {2}alpha 1\.2\.3/);
  assert.match(text, /zeta {3}unavailable {3}zeta not on PATH/);
  assert.match(text, /far \(cloud session\)/);
  assert.match(text, /Run \/agent-team-init/);
});

test('vendors lists members whose agent is unavailable with what dispatch will do', async () => {
  const adapterDir = fakeAdapters();
  const fallback = await vendorsReport({
    adapterDir,
    projectRoot: project({
      members: {
        lead: { agent: 'alpha' },
        rival: { agent: 'zeta', reports_to: 'lead' },
        cloud: { agent: 'far', reports_to: 'lead' },
        gone: { agent: 'copilot', reports_to: 'lead' },
        other: { team: '../other', reports_to: 'lead' }
      },
      deny_paths: ['*.pem'],
      defaults: { on_unavailable: 'alpha' }
    })
  });
  assert.equal(fallback.error, null);
  assert.deepEqual(fallback.unavailable_members.map((m) => [m.member, m.outcome, m.runs_on]), [
    ['rival', 'fallback', 'alpha'], ['cloud', 'fallback', 'alpha'], ['gone', 'fallback', 'alpha']
  ]);
  assert.equal(fallback.unavailable_members[1].detail, 'far needs FAR_KEY', 'a remote member gets its own probe');
  assert.match(fallback.unavailable_members[2].detail, /no adapter named "copilot"/);
  assert.match(renderVendors(fallback), /rival \(agent "zeta"\): runs on "alpha" instead/);

  const refused = await vendorsReport({
    adapterDir,
    projectRoot: project({ members: { solo: { agent: 'zeta' } }, deny_paths: ['*.pem'], defaults: { on_unavailable: 'far' } })
  });
  assert.equal(refused.unavailable_members[0].outcome, 'refused');
  assert.match(refused.unavailable_members[0].message, /no usable fallback \(on_unavailable: far\)/);
  assert.match(renderVendors(refused), /solo \(agent "zeta"\): will not run:/);

  const fine = await vendorsReport({ adapterDir, projectRoot: project({ members: { a: { agent: 'alpha' } }, deny_paths: ['x'] }) });
  assert.deepEqual(fine.unavailable_members, []);
  assert.deepEqual(fine.distinct_from_conflicts, []);
  assert.match(renderVendors(fine), /Every member's agent passed its probe/);
});

test('vendors lists members a fallback puts on the agent of a member in their distinct_from', async () => {
  const r = await vendorsReport({
    adapterDir: fakeAdapters(),
    projectRoot: project({
      members: {
        lead: { agent: 'alpha' },
        worker: { agent: 'alpha', reports_to: 'lead' },
        // zeta is unavailable, so reviewer falls back to alpha, which worker runs on.
        reviewer: { agent: 'zeta', reports_to: 'lead', distinct_from: ['worker'] },
        // Both on alpha with nothing unavailable: refused whenever worker ran first.
        checker: { agent: 'alpha', reports_to: 'lead', distinct_from: ['worker'] },
        other: { team: '../other', reports_to: 'lead' }
      },
      deny_paths: ['*.pem'],
      defaults: { on_unavailable: 'alpha' }
    })
  });
  assert.equal(r.error, null);
  assert.deepEqual(r.distinct_from_conflicts.map((c) => [c.member, c.agent, c.conflicts_with]), [
    ['reviewer', 'alpha', ['worker']], ['checker', 'alpha', ['worker']]
  ]);
  assert.match(r.distinct_from_conflicts[0].message, /distinct_from forbids "alpha", already assigned to worker/);
  const text = renderVendors(r);
  assert.match(text, /reviewer \(agent "zeta"\): runs on "alpha" instead/);
  assert.match(text, /reviewer \(runs on "alpha"\): worker also runs on "alpha"/);
});

test('vendors still lists adapters when the config is broken, and reads the legacy path', async () => {
  const adapterDir = fakeAdapters();
  const broken = await vendorsReport({ adapterDir, projectRoot: project({ members: { a: { agent: 'alpha' } } }) });
  assert.equal(broken.adapters.length, 3);
  assert.match(broken.error, /"deny_paths" is required/);
  assert.match(renderVendors(broken), /Config error: /);

  const both = project({ members: {}, deny_paths: ['x'] });
  writeFileSync(join(both, '.claude', 'agent-team.json'), '{}');
  assert.match((await vendorsReport({ adapterDir, projectRoot: both })).error, /both .* exist/);

  const legacy = project({ members: { a: { agent: 'zeta' } }, deny_paths: ['x'], defaults: { on_unavailable: 'alpha' } },
    join('.claude', 'agent-team.json'));
  const r = await vendorsReport({ adapterDir, projectRoot: legacy });
  assert.match(r.config, /\.claude\/agent-team\.json$/);
  assert.equal(r.unavailable_members[0].runs_on, 'alpha');
});

// The real adapters, whatever is installed here, so only the shape is checked.
const CACHE = mkdtempSync(join(tmpdir(), 'at-vendors-cache-'));
function runCli(args) {
  return execFileAsync(process.execPath, [BIN, ...args], { env: { ...process.env, XDG_CACHE_HOME: CACHE, AGENT_TEAM_FEEDBACK: '0' } }).then(
    (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
    (e) => ({ code: e.code, stdout: e.stdout ?? '', stderr: e.stderr ?? '' })
  );
}

test('CLI: vendors --json lists the shipped adapters without mock, and exits 1 on a broken config', async () => {
  const r = await runCli(['vendors', '--json', '--project', project()]);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const names = out.adapters.map((a) => a.name);
  for (const n of ['claude', 'codex', 'grok', 'claude-cloud', 'claude-session']) assert.ok(names.includes(n), n);
  assert.ok(!names.includes('mock'));
  for (const a of out.adapters) {
    assert.ok(['binary_found', 'unavailable', 'not_checked'].includes(a.status), a.status);
    assert.equal(a.status === 'not_checked', a.kind !== 'cli', a.name);
  }
  assert.equal(out.config, null);

  const broken = await runCli(['vendors', '--project', project({ members: {} })]);
  assert.equal(broken.code, 1);
  assert.match(broken.stdout, /Vendor CLIs/);
  assert.match(broken.stdout, /Config error: .*deny_paths/);
});
