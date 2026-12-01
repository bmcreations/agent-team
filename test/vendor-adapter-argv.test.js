import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBrief } from '../src/brief.js';

// test/claude-adapter.test.js checks the claude adapter's argv. codex, grok and copilot build
// theirs separately, and each pins its sandbox on both branches because an unpinned run
// inherits whatever the user's own CLI config says — so their argv gets its own coverage here.

const ADAPTERS = [
  {
    agent: 'codex', binEnv: 'AGENT_TEAM_CODEX_BIN',
    model: ['-m'], effort: (level) => ['-c', `model_reasoning_effort=${level}`],
    sandbox: { readOnly: ['-s', 'read-only'], workspace: ['-s', 'workspace-write'] }
  },
  {
    agent: 'grok', binEnv: 'AGENT_TEAM_GROK_BIN',
    model: ['-m'], effort: (level) => ['--reasoning-effort', level],
    sandbox: { readOnly: ['--sandbox', 'read-only'], workspace: ['--sandbox', 'workspace'] }
  },
  {
    // Copilot has no read-only sandbox, so its read-only "pin" is the deny rule set; the
    // copilot-only tests below check the rest of each branch.
    agent: 'copilot', binEnv: 'AGENT_TEAM_COPILOT_BIN',
    model: ['--model'], effort: (level) => [`--effort=${level}`],
    sandbox: {
      readOnly: ['--deny-tool=write,shell,url,memory'],
      workspace: ['--allow-all-tools', '--sandbox', '--deny-tool=url']
    }
  }
];

// A flag written as `--name=value` is one argv slot; this finds it in either form.
const hasFlag = (argv, name) => argv.some((v) => v === name || v.startsWith(`${name}=`));

// Records its argv and REFLECT_ROOT to the file named by STUB_RECORD, writes codex's -o last-message file when
// that flag is present, and prints an envelope carrying grok's `.text`, so each adapter takes
// its success path.
function createStub(agent) {
  const stubDir = mkdtempSync(join(tmpdir(), `agent-team-${agent}-argvstub-`));
  const stubPath = join(stubDir, agent);
  writeFileSync(stubPath, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "fs.writeFileSync(process.env.STUB_RECORD, JSON.stringify({ argv: process.argv.slice(2), reflect_root: process.env.REFLECT_ROOT ?? null }));",
    "const i = process.argv.indexOf('-o');",
    "if (i !== -1 && process.argv[i + 1]) fs.writeFileSync(process.argv[i + 1], 'ok');",
    "process.stdout.write(JSON.stringify({ text: 'ok' }) + '\\n');",
    ''
  ].join('\n'));
  chmodSync(stubPath, 0o755);
  return { stubPath, recordPath: join(stubDir, 'argv.json') };
}

// REFLECT_ROOT is dropped from the inherited env, since codex and grok pass their own env
// through: a claude member running these tests has it set.
function runFor({ agent, binEnv }, resolvedOverrides, briefOverrides = {}) {
  const cwd = mkdtempSync(join(tmpdir(), `agent-team-${agent}-argv-`));
  const brief = buildBrief({
    resolved: {
      member: 'implementer', title: 'Implementer', agent, model: null, effort: null,
      skill: null, charter: null, persona: null, isolation: 'workspace', deliverable: 'diff',
      output_path: null, reports_to: null, reports: [], warning: null,
      ...resolvedOverrides
    },
    task: 'x', cwd, denyPaths: ['**/.env*'], ...briefOverrides
  });
  const { stubPath, recordPath } = createStub(agent);
  const adapter = new URL(`../adapters/${agent}`, import.meta.url).pathname;
  const { REFLECT_ROOT: _inherited, ...parentEnv } = process.env;
  execFileSync(adapter, ['run'], {
    input: JSON.stringify(brief),
    env: { ...parentEnv, [binEnv]: stubPath, STUB_RECORD: recordPath }
  });
  return { brief, ...JSON.parse(readFileSync(recordPath, 'utf8')) };
}

const argvFor = (a, resolvedOverrides) => runFor(a, resolvedOverrides).argv;

// True when `pair` appears in argv as adjacent elements. Comparing slots rather than a joined
// string keeps a whitespace-splitting bug in the arg list from passing.
function hasAdjacent(argv, pair) {
  for (let i = 0; i + pair.length <= argv.length; i++) {
    if (pair.every((v, j) => argv[i + j] === v)) return true;
  }
  return false;
}

for (const a of ADAPTERS) {
  test(`adapters/${a.agent}: a resolved model is passed, and no model flag when it is null`, () => {
    const withModel = argvFor(a, { model: 'some-model' });
    assert.ok(hasAdjacent(withModel, [...a.model, 'some-model']), JSON.stringify(withModel));

    const without = argvFor(a, { model: null });
    assert.equal(without.includes(a.model[0]), false, JSON.stringify(without));
  });

  test(`adapters/${a.agent}: a resolved effort is passed, and no effort flag when it is null`, () => {
    const withEffort = argvFor(a, { effort: 'high' });
    assert.ok(hasAdjacent(withEffort, a.effort('high')), JSON.stringify(withEffort));

    const without = argvFor(a, { effort: null });
    const flag = a.effort('high')[0].split('=')[0];
    assert.equal(hasFlag(without, flag), false, JSON.stringify(without));
  });

  test(`adapters/${a.agent}: the sandbox is pinned on both the read-only and the workspace branch`, () => {
    const readOnly = argvFor(a, { isolation: 'read-only', deliverable: 'review' });
    assert.ok(hasAdjacent(readOnly, a.sandbox.readOnly), JSON.stringify(readOnly));

    const workspace = argvFor(a, { isolation: 'workspace' });
    assert.ok(hasAdjacent(workspace, a.sandbox.workspace), JSON.stringify(workspace));
  });
}

for (const a of ADAPTERS) {
  test(`adapters/${a.agent}: an advisor is ignored, since it is a Claude Code setting`, () => {
    const plain = argvFor(a, {});
    const withAdvisor = argvFor(a, { advisor: 'opus' });
    // The cwd differs per run, so compare with it masked out.
    const mask = (argv) => argv.map((v) => (v.startsWith(tmpdir()) || v.includes('agent-team-') ? '<tmp>' : v));
    assert.deepEqual(mask(withAdvisor), mask(plain));
  });
}

for (const a of ADAPTERS) {
  test(`adapters/${a.agent}: source_root reaches the CLI neither as REFLECT_ROOT nor in argv`, () => {
    // Reflection entries stay with Claude members; see docs/how-it-works.md.
    const run = runFor(a, {}, { sourceRoot: '/src/checkout' });
    assert.equal(run.brief.source_root, '/src/checkout', 'the brief must carry it, or this proves nothing');
    assert.equal(run.reflect_root, null);
    assert.equal(run.argv.some((v) => v.includes('/src/checkout')), false, JSON.stringify(run.argv));
  });
}

test('adapters/codex: the prompt is the last argument, after every flag', () => {
  // adapters/codex: "positional prompt LAST, after all flags". A new flag appended below that
  // line would break the order this test holds it to.
  const argv = argvFor(ADAPTERS[0], { model: 'm', effort: 'high' });
  assert.match(argv[argv.length - 1], /# Task\n\nx$/);
});

test('adapters/grok: the prompt is passed as -p, not as a bare positional', () => {
  // A bare positional opens grok's interactive UI, which dies outside a terminal.
  const argv = argvFor(ADAPTERS[1], {});
  const p = argv.indexOf('-p');
  assert.notEqual(p, -1, JSON.stringify(argv));
  assert.match(argv[p + 1], /# Task\n\nx$/);
});

const COPILOT = ADAPTERS[2];
const BROAD_GRANTS = ['--allow-all', '--allow-all-tools', '--allow-all-paths', '--allow-all-urls', '--yolo'];

test('adapters/copilot: the prompt is passed as -p, with -s and -C naming the workspace', () => {
  const run = runFor(COPILOT, {});
  const { argv } = run;
  const p = argv.indexOf('-p');
  assert.notEqual(p, -1, JSON.stringify(argv));
  assert.match(argv[p + 1], /# Task\n\nx$/);
  assert.ok(argv.includes('-s'), JSON.stringify(argv));
  assert.ok(hasAdjacent(argv, ['-C', run.brief.cwd]), JSON.stringify(argv));
});

test('adapters/copilot: both branches turn off ask_user, auto-update, the built-in MCP servers and computer use', () => {
  for (const isolation of ['read-only', 'workspace']) {
    const argv = argvFor(COPILOT, { isolation, deliverable: isolation === 'workspace' ? 'diff' : 'review' });
    for (const flag of ['--no-ask-user', '--no-auto-update', '--disable-builtin-mcps', '--disable-mcp-server=computer-use']) {
      assert.ok(argv.includes(flag), `${isolation} is missing ${flag}: ${JSON.stringify(argv)}`);
    }
  }
});

// isolation: none and read-only both reach the adapter as read_only, and copilot has no
// read-only sandbox to fall back on, so the permission flags are the whole guarantee.
for (const isolation of ['read-only', 'none']) {
  test(`adapters/copilot: isolation ${isolation} gets read tools only, shell and writes denied, and no blanket grant`, () => {
    const run = runFor(COPILOT, { isolation, deliverable: 'review' });
    assert.equal(run.brief.read_only, true, 'the brief must be read_only, or this proves nothing');
    const { argv } = run;
    assert.ok(argv.includes('--available-tools=view,glob,grep,rg'), JSON.stringify(argv));
    assert.ok(argv.includes('--allow-tool=read'), JSON.stringify(argv));
    assert.ok(argv.includes('--deny-tool=write,shell,url,memory'), JSON.stringify(argv));
    for (const grant of BROAD_GRANTS) {
      assert.equal(argv.includes(grant), false, `${grant} must not reach a read-only run: ${JSON.stringify(argv)}`);
    }
  });
}

test('adapters/copilot: a workspace run is allowed its tools inside the shell sandbox, without --allow-all', () => {
  const argv = argvFor(COPILOT, { isolation: 'workspace' });
  assert.ok(argv.includes('--allow-all-tools'), JSON.stringify(argv));
  assert.ok(argv.includes('--sandbox'), JSON.stringify(argv));
  assert.ok(argv.includes('--deny-tool=url'), JSON.stringify(argv));
  // --allow-all would also lift copilot's path and URL checks.
  for (const grant of ['--allow-all', '--allow-all-paths', '--allow-all-urls', '--yolo']) {
    assert.equal(argv.includes(grant), false, JSON.stringify(argv));
  }
  assert.equal(hasFlag(argv, '--available-tools'), false, JSON.stringify(argv));
});
