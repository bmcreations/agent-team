import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, findConfig, CONFIG_RELPATH, LEGACY_CONFIG_RELPATH } from '../src/config.js';

function project(config) {
  const root = mkdtempSync(join(tmpdir(), 'at-cfg-'));
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, CONFIG_RELPATH), JSON.stringify(config));
  return root;
}

const OK = {
  members: {
    coo: { agent: 'claude', isolation: 'none' },
    'eng-lead': { agent: 'claude', reports_to: 'coo' },
    implementer: { agent: 'codex', reports_to: 'eng-lead', isolation: 'workspace' }
  },
  deny_paths: ['credentials/**']
};

test('a missing config names the init skill', () => {
  const root = mkdtempSync(join(tmpdir(), 'at-cfg-'));
  assert.throws(() => loadConfig(root), /agent-team-init/);
});

test('a config under .claude/ from before 0.7 still loads', () => {
  const root = mkdtempSync(join(tmpdir(), 'at-cfg-'));
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, LEGACY_CONFIG_RELPATH), JSON.stringify(OK));
  assert.equal(findConfig(root), join(root, LEGACY_CONFIG_RELPATH));
  assert.deepEqual(Object.keys(loadConfig(root).members).sort(), ['coo', 'eng-lead', 'implementer']);
});

test('a config at both paths is refused rather than one silently winning', () => {
  const root = project(OK);
  writeFileSync(join(root, LEGACY_CONFIG_RELPATH), JSON.stringify(OK));
  assert.throws(() => loadConfig(root), /both .* exist — keep \.agent-team\.json/);
});

test('members is required', () => {
  const root = project({ deny_paths: ['x'] });
  assert.throws(() => loadConfig(root), /"members" is required/);
});

test('a config with no denylist is refused, and the message says why', () => {
  const root = project({ members: OK.members });
  assert.throws(() => loadConfig(root), /third party/);
});

test('an empty denylist is refused too', () => {
  const root = project({ members: OK.members, deny_paths: [] });
  assert.throws(() => loadConfig(root), /"deny_paths" is required/);
});

test('every member must name an agent', () => {
  const root = project({ members: { designer: { title: 'Designer' } }, deny_paths: ['x'] });
  assert.throws(() => loadConfig(root), /member "designer": "agent" is required/);
});

test('an unknown isolation level is refused', () => {
  const root = project({ members: { a: { agent: 'x', isolation: 'sandbox' } }, deny_paths: ['x'] });
  assert.throws(() => loadConfig(root), /isolation "sandbox" is not one of/);
});

test('an empty-string isolation is refused, not silently defaulted', () => {
  // "" is falsy but not nullish — this is what distinguishes `??` (correct: keeps ""
  // and rejects it) from `||` (bug: replaces it with 'read-only' and loads fine).
  const root = project({ members: { a: { agent: 'x', isolation: '' } }, deny_paths: ['x'] });
  assert.throws(() => loadConfig(root), /isolation "" is not one of/);
});

test('an unknown deliverable is refused', () => {
  const root = project({ members: { a: { agent: 'x', deliverable: 'vibes' } }, deny_paths: ['x'] });
  assert.throws(() => loadConfig(root), /deliverable "vibes" is not one of/);
});

test('a reporting cycle is refused at load time', () => {
  const root = project({
    members: { a: { agent: 'x', reports_to: 'b' }, b: { agent: 'x', reports_to: 'a' } },
    deny_paths: ['x']
  });
  assert.throws(() => loadConfig(root), /reporting cycle/);
});

test('isolation defaults to read-only and deliverable follows isolation', () => {
  const cfg = loadConfig(project(OK));
  assert.equal(cfg.members['eng-lead'].isolation, 'read-only');
  assert.equal(cfg.members['eng-lead'].deliverable, 'review');
  assert.equal(cfg.members.coo.deliverable, 'document');
  assert.equal(cfg.members.implementer.deliverable, 'diff');
});

test('an explicit deliverable overrides the one isolation would imply', () => {
  const cfg = loadConfig(project({
    members: { coo: { agent: 'claude', isolation: 'none', deliverable: 'decision' } },
    deny_paths: ['x']
  }));
  assert.equal(cfg.members.coo.deliverable, 'decision');
});

test('the org chart is built and returned alongside the members', () => {
  const cfg = loadConfig(project(OK));
  assert.deepEqual(cfg.org.roots, ['coo']);
  assert.deepEqual(cfg.org.reportsOf['eng-lead'], ['implementer']);
});

test('delegation caps have defaults a config can override', () => {
  const bare = loadConfig(project(OK));
  assert.equal(bare.defaults.on_unavailable, 'claude');
  assert.equal(bare.defaults.max_depth, 3);
  assert.equal(bare.defaults.max_delegations, 20);

  const tuned = loadConfig(project({ ...OK, defaults: { max_depth: 1 } }));
  assert.equal(tuned.defaults.max_depth, 1);
  assert.equal(tuned.defaults.on_unavailable, 'claude');
  assert.equal(tuned.defaults.max_delegations, 20);
});

test('an explicit null isolation or deliverable falls back to the default, rather than throwing', () => {
  const cfg = loadConfig(project({
    members: {
      a: { agent: 'claude', isolation: null },
      b: { agent: 'claude', deliverable: null }
    },
    deny_paths: ['x']
  }));
  assert.equal(cfg.members.a.isolation, 'read-only');
  assert.equal(cfg.members.a.deliverable, 'review');
  assert.equal(cfg.members.b.isolation, 'read-only');
  assert.equal(cfg.members.b.deliverable, 'review');
});

test('a falsy max_depth of 0 is preserved, not treated as absent', () => {
  const cfg = loadConfig(project({ ...OK, defaults: { max_depth: 0 } }));
  assert.equal(cfg.defaults.max_depth, 0);
  assert.equal(cfg.defaults.on_unavailable, 'claude');
  assert.equal(cfg.defaults.max_delegations, 20);
});

test('a malformed config names the file in the JSON parse error', () => {
  const root = mkdtempSync(join(tmpdir(), 'at-cfg-'));
  mkdirSync(join(root, '.claude'), { recursive: true });
  const path = join(root, CONFIG_RELPATH);
  writeFileSync(path, '{ "members": {, }');
  assert.throws(() => loadConfig(root), (err) => {
    assert.ok(err.message.startsWith(`${path}: `), err.message);
    assert.match(err.message, /Expected|JSON/);
    return true;
  });
});

// --- A1: member names are validated (path traversal via workspace dir names) ---

function memberProject(name, extra = {}) {
  return project({ members: { [name]: { agent: 'claude', ...extra } }, deny_paths: ['x'] });
}

test('a member name that path-traverses is refused', () => {
  const root = memberProject('../../../escaped');
  assert.throws(() => loadConfig(root), /\.\.\/\.\.\/\.\.\/escaped/);
});

test('a member name with ".." in the middle is refused', () => {
  const root = memberProject('a..b');
  assert.throws(() => loadConfig(root), /a\.\.b/);
});

test('a member name with a space is refused', () => {
  const root = memberProject('has space');
  assert.throws(() => loadConfig(root), /has space/);
});

test('a member name starting with a dash is refused', () => {
  const root = memberProject('-x');
  assert.throws(() => loadConfig(root), /-x/);
});

test('a member name shaped like a ref path is refused', () => {
  const root = memberProject('refs/heads/x');
  assert.throws(() => loadConfig(root), /refs\/heads\/x/);
});

test('a member name starting with a dot is refused', () => {
  const root = memberProject('.hidden');
  assert.throws(() => loadConfig(root), /\.hidden/);
});

test('an empty-string member name is refused', () => {
  const root = memberProject('');
  assert.throws(() => loadConfig(root), /member name/);
});

test('a member name over 64 characters is refused', () => {
  const root = memberProject('a'.repeat(65));
  assert.throws(() => loadConfig(root), /64/);
});

test('a member name with a NUL byte is refused', () => {
  const root = memberProject('bad\0name');
  assert.throws(() => loadConfig(root), /member name/);
});

test('a member name with a newline is refused', () => {
  const root = memberProject('bad\nname');
  assert.throws(() => loadConfig(root), /member name/);
});

test('ordinary member names still load', () => {
  const root = project({
    members: {
      qa: { agent: 'claude' },
      'eng-lead': { agent: 'claude' },
      impl_2: { agent: 'claude' },
      Designer: { agent: 'claude' }
    },
    deny_paths: ['x']
  });
  const cfg = loadConfig(root);
  assert.deepEqual(Object.keys(cfg.members).sort(), ['Designer', 'eng-lead', 'impl_2', 'qa']);
});

test('a member named toString still works — prototype-chain hardening depends on it staying legal', () => {
  const root = memberProject('toString');
  const cfg = loadConfig(root);
  assert.ok(cfg.members.toString);
  assert.equal(cfg.members.toString.agent, 'claude');
});

// --- A2: deny_paths entries that can never match under gitignore semantics ---

function denyProject(deny_paths) {
  return project({ members: { a: { agent: 'claude' } }, deny_paths });
}

test('a deny_paths entry with a leading ./ is refused', () => {
  const root = denyProject(['./credentials/**']);
  assert.throws(() => loadConfig(root), (err) => {
    assert.match(err.message, /\.\/credentials\/\*\*/);
    assert.match(err.message, /credentials\/\*\*/);
    return true;
  });
});

test('a deny_paths entry with a leading ../ is refused', () => {
  const root = denyProject(['../foo']);
  assert.throws(() => loadConfig(root), /\.\.\/foo/);
});

test('a non-string deny_paths entry is refused', () => {
  const root = denyProject([42]);
  assert.throws(() => loadConfig(root), /deny_paths/);
});

test('an empty-string deny_paths entry is refused', () => {
  const root = denyProject(['']);
  assert.throws(() => loadConfig(root), /deny_paths/);
});

// --- A2-1: a leading "#" is an inert gitignore comment, one member of the same class as
// leading "./" and "../" — the entry is written into src/workspace.js's exclude file
// verbatim, where "#" starts a comment and the whole line is silently ignored. ---

test('a deny_paths entry with a leading # is refused', () => {
  const root = denyProject(['#k.pem']);
  assert.throws(() => loadConfig(root), (err) => {
    assert.match(err.message, /#k\.pem/);
    assert.match(err.message, /comment/i);
    // The message must say how to mean it literally, the same way the ./ and ../ message
    // names the corrected spelling.
    assert.match(err.message, /\\#k\.pem/);
    return true;
  });
});

test('an escaped leading \\# is not rejected — it is the way to mean a literal #', () => {
  const root = denyProject(['\\#k.pem']);
  const cfg = loadConfig(root);
  assert.deepEqual(cfg.deny_paths, ['\\#k.pem']);
});

// --- A2-2: "!" does not negate a deny_paths entry — it is booked as a deny hit like any
// other pattern, so a "!"-prefixed entry deletes rather than exempts. Reject it at load,
// the same way finding 1 rejects "#": loud beats a silent over-deletion no one asked for. ---

test('a deny_paths entry with a leading ! is refused', () => {
  const root = denyProject(['!secrets/README.md']);
  assert.throws(() => loadConfig(root), (err) => {
    assert.match(err.message, /!secrets\/README\.md/);
    assert.match(err.message, /negat/i);
    assert.match(err.message, /delete/i);
    return true;
  });
});

test('deny_paths entries that do work still load', () => {
  const root = denyProject(['credentials/**', '/credentials/**', 'credentials/', '**/.env*']);
  const cfg = loadConfig(root);
  assert.deepEqual(cfg.deny_paths, ['credentials/**', '/credentials/**', 'credentials/', '**/.env*']);
});

// --- Group B: a member field of the wrong type crashed with a raw TypeError ---

test('a member whose value is null is refused, not crashed on with a raw TypeError', () => {
  const root = project({ members: { gamma: null }, deny_paths: ['x'] });
  assert.throws(() => loadConfig(root), /member "gamma" must be an object/);
});

test('a member whose value is an array is refused', () => {
  const root = project({ members: { gamma: ['agent'] }, deny_paths: ['x'] });
  assert.throws(() => loadConfig(root), /member "gamma" must be an object/);
});

test('a member whose value is a string is still handled by the existing "agent" is required message', () => {
  const root = project({ members: { gamma: 'claude' }, deny_paths: ['x'] });
  assert.throws(() => loadConfig(root), /member "gamma": "agent" is required/);
});

test('a non-string skill is refused, not handed to path.join', () => {
  const root = memberProject('a', { skill: 42 });
  assert.throws(() => loadConfig(root), (err) => {
    assert.match(err.message, /"skill"/);
    assert.match(err.message, /42/);
    return true;
  });
});

test('a skill name that path-traverses is refused, the same as a member name', () => {
  const root = memberProject('a', { skill: '../../etc/passwd' });
  assert.throws(() => loadConfig(root), /"skill"/);
});

test('a skill name with a slash is refused', () => {
  const root = memberProject('a', { skill: 'foo/bar' });
  assert.throws(() => loadConfig(root), /"skill"/);
});

test('an ordinary skill name still loads', () => {
  const root = memberProject('a', { skill: 'red-team' });
  const cfg = loadConfig(root);
  assert.equal(cfg.members.a.skill, 'red-team');
});

test('a member agent that path-traverses is refused, the same as a member name', () => {
  const root = project({ members: { a: { agent: '../../somewhere/evil' } }, deny_paths: ['x'] });
  assert.throws(() => loadConfig(root), (err) => {
    assert.match(err.message, /"agent"/);
    assert.match(err.message, /\.\.\/\.\.\/somewhere\/evil/);
    return true;
  });
});

test('an on_unavailable fallback agent that path-traverses is refused', () => {
  const root = project({
    members: { a: { agent: 'claude' } },
    deny_paths: ['x'],
    defaults: { on_unavailable: '../../somewhere/evil' }
  });
  assert.throws(() => loadConfig(root), (err) => {
    assert.match(err.message, /on_unavailable/);
    assert.match(err.message, /\.\.\/\.\.\/somewhere\/evil/);
    return true;
  });
});

// --- Group C: title, charter, persona, output_path, defaults must be the documented types ---

test('a non-string title is refused', () => {
  const root = memberProject('a', { title: ['Lead'] });
  assert.throws(() => loadConfig(root), /"title"/);
});

test('a non-string charter is refused', () => {
  const root = memberProject('a', { charter: 42 });
  assert.throws(() => loadConfig(root), /"charter"/);
});

test('a non-string persona is refused', () => {
  const root = memberProject('a', { persona: {} });
  assert.throws(() => loadConfig(root), /"persona"/);
});

test('a non-string output_path is refused', () => {
  const root = memberProject('a', { output_path: 42 });
  assert.throws(() => loadConfig(root), /"output_path"/);
});

test('an output_path that escapes with .. is refused', () => {
  const root = memberProject('a', { output_path: '../escape' });
  assert.throws(() => loadConfig(root), /"output_path"/);
});

test('an absolute output_path is refused', () => {
  const root = memberProject('a', { output_path: '/etc/passwd' });
  assert.throws(() => loadConfig(root), /"output_path"/);
});

test('an ordinary relative output_path still loads', () => {
  const root = memberProject('a', { output_path: 'docs/design' });
  const cfg = loadConfig(root);
  assert.equal(cfg.members.a.output_path, 'docs/design');
});

test('a non-object defaults block is refused', () => {
  const root = project({ ...OK, defaults: 'nope' });
  assert.throws(() => loadConfig(root), /"defaults" must be an object/);
});

test('an array defaults block is refused', () => {
  const root = project({ ...OK, defaults: [] });
  assert.throws(() => loadConfig(root), /"defaults" must be an object/);
});

// --- A1: max_depth and max_delegations must be integers, not just truthy values ---
//
// src/brief.js computes `canDelegate = hasReports && depth < maxDepth`. A non-number
// maxDepth makes that comparison false forever — a manager with reports silently loses
// the ability to delegate, with no thrown error and no warning. That is a behavioural
// regression, not a crash, so these assert on the eventual boolean, not on a throw.

test('a string max_depth is refused, naming the field and the value', () => {
  const root = project({ ...OK, defaults: { max_depth: 'three' } });
  assert.throws(() => loadConfig(root), (err) => {
    assert.match(err.message, /max_depth/);
    assert.match(err.message, /"three"/);
    return true;
  });
});

test('a null max_depth is refused', () => {
  const root = project({ ...OK, defaults: { max_depth: null } });
  assert.throws(() => loadConfig(root), /max_depth/);
});

test('a negative max_depth is refused', () => {
  const root = project({ ...OK, defaults: { max_depth: -1 } });
  assert.throws(() => loadConfig(root), /max_depth/);
});

test('a non-integer (fractional) max_depth is refused', () => {
  const root = project({ ...OK, defaults: { max_depth: 1.5 } });
  assert.throws(() => loadConfig(root), /max_depth/);
});

test('a max_depth of 0 is accepted — it means "no delegation at all", a real, tested setting', () => {
  // src/brief.js: canDelegate = hasReports && depth < maxDepth. At depth 0, max_depth 0
  // deterministically refuses delegation for every member, which is a valid, intentional
  // configuration (see test/dispatch.test.js: "max_depth stops a manager from delegating
  // past the limit", which configures exactly this and asserts it works). Rejecting 0
  // here would break that real, currently-passing behaviour.
  const cfg = loadConfig(project({ ...OK, defaults: { max_depth: 0 } }));
  assert.equal(cfg.defaults.max_depth, 0);
});

test('a string max_delegations is refused, naming the field and the value', () => {
  const root = project({ ...OK, defaults: { max_delegations: 'lots' } });
  assert.throws(() => loadConfig(root), (err) => {
    assert.match(err.message, /max_delegations/);
    assert.match(err.message, /"lots"/);
    return true;
  });
});

test('a null max_delegations is refused', () => {
  const root = project({ ...OK, defaults: { max_delegations: null } });
  assert.throws(() => loadConfig(root), /max_delegations/);
});

test('a negative max_delegations is refused', () => {
  const root = project({ ...OK, defaults: { max_delegations: -1 } });
  assert.throws(() => loadConfig(root), /max_delegations/);
});

test('a non-integer (fractional) max_delegations is refused', () => {
  const root = project({ ...OK, defaults: { max_delegations: 1.5 } });
  assert.throws(() => loadConfig(root), /max_delegations/);
});

test('a max_delegations of 0 is refused — zero runs is not a usable budget', () => {
  const root = project({ ...OK, defaults: { max_delegations: 0 } });
  assert.throws(() => loadConfig(root), /max_delegations/);
});

test('valid max_depth and max_delegations still load', () => {
  const cfg = loadConfig(project({ ...OK, defaults: { max_depth: 5, max_delegations: 50 } }));
  assert.equal(cfg.defaults.max_depth, 5);
  assert.equal(cfg.defaults.max_delegations, 50);
});

// --- A2: reports_to accepts a single-element array and coerces it to an object key ---

test('an array reports_to is refused, not silently coerced to a string key', () => {
  const root = project({
    members: { boss: { agent: 'claude' }, worker: { agent: 'claude', reports_to: ['boss'] } },
    deny_paths: ['x']
  });
  assert.throws(() => loadConfig(root), (err) => {
    assert.match(err.message, /"reports_to"/);
    assert.match(err.message, /worker/);
    return true;
  });
});

test('a numeric reports_to is refused by the explicit type check, not by accident', () => {
  const root = project({
    members: { worker: { agent: 'claude', reports_to: 7 } },
    deny_paths: ['x']
  });
  assert.throws(() => loadConfig(root), /"reports_to"/);
});

test('an ordinary string reports_to still loads', () => {
  const cfg = loadConfig(project(OK));
  assert.equal(cfg.members['eng-lead'].reports_to, 'coo');
});

// --- A3: model is handed to the vendor CLI verbatim via spawnSync, which stringifies ---

test('an object model is refused before it reaches the vendor CLI', () => {
  const root = memberProject('a', { model: { size: 'big' } });
  assert.throws(() => loadConfig(root), /"model"/);
});

test('an array model is refused', () => {
  const root = memberProject('a', { model: ['x', 'y'] });
  assert.throws(() => loadConfig(root), /"model"/);
});

test('a numeric model is refused', () => {
  const root = memberProject('a', { model: 7 });
  assert.throws(() => loadConfig(root), /"model"/);
});

test('an empty-string model is refused', () => {
  const root = memberProject('a', { model: '' });
  assert.throws(() => loadConfig(root), /"model"/);
});

test('an ordinary string model still loads', () => {
  const root = memberProject('a', { model: 'claude-opus-4' });
  const cfg = loadConfig(root);
  assert.equal(cfg.members.a.model, 'claude-opus-4');
});

// --- effort reaches the vendor CLI the same way model does ---

test('an object effort is refused before it reaches the vendor CLI', () => {
  const root = memberProject('a', { effort: { level: 'high' } });
  assert.throws(() => loadConfig(root), /"effort"/);
});

test('a numeric effort is refused', () => {
  const root = memberProject('a', { effort: 3 });
  assert.throws(() => loadConfig(root), /"effort"/);
});

test('an empty-string effort is refused', () => {
  const root = memberProject('a', { effort: '' });
  assert.throws(() => loadConfig(root), /"effort"/);
});

test('an effort outside any one vendor\'s levels still loads', () => {
  // Levels differ per vendor and per model (grok accepts per-model menu ids), so the
  // config does not second-guess them; the vendor CLI rejects a level it does not know.
  const root = memberProject('a', { effort: 'xhigh' });
  const cfg = loadConfig(root);
  assert.equal(cfg.members.a.effort, 'xhigh');
});

// --- advisor is serialized into the claude CLI's --settings JSON ---

test('an object advisor is refused', () => {
  const root = memberProject('a', { advisor: { model: 'opus' } });
  assert.throws(() => loadConfig(root), /"advisor"/);
});

test('an empty-string advisor is refused', () => {
  const root = memberProject('a', { advisor: '' });
  assert.throws(() => loadConfig(root), /"advisor"/);
});

test('an ordinary string advisor still loads', () => {
  const root = memberProject('a', { advisor: 'opus' });
  const cfg = loadConfig(root);
  assert.equal(cfg.members.a.advisor, 'opus');
});

// --- fallback replaces model and effort when on_unavailable swaps the agent ---

test('a string fallback is refused', () => {
  const root = memberProject('a', { fallback: 'sonnet' });
  assert.throws(() => loadConfig(root), /member "a": "fallback" must be an object/);
});

test('an array fallback is refused', () => {
  const root = memberProject('a', { fallback: ['sonnet'] });
  assert.throws(() => loadConfig(root), /member "a": "fallback" must be an object/);
});

test('a numeric fallback.model is refused', () => {
  const root = memberProject('a', { fallback: { model: 7 } });
  assert.throws(() => loadConfig(root), /member "a": "fallback.model" must be a non-empty string/);
});

test('an empty-string fallback.model is refused', () => {
  const root = memberProject('a', { fallback: { model: '' } });
  assert.throws(() => loadConfig(root), /"fallback.model"/);
});

test('an object fallback.effort is refused', () => {
  const root = memberProject('a', { fallback: { effort: { level: 'high' } } });
  assert.throws(() => loadConfig(root), /member "a": "fallback.effort" must be a non-empty string/);
});

test('an unknown key inside fallback is refused rather than ignored', () => {
  const root = memberProject('a', { fallback: { modle: 'sonnet' } });
  assert.throws(() => loadConfig(root), /member "a": "fallback" only takes model, effort — got modle/);
});

test('a fallback with model and effort loads', () => {
  const root = memberProject('a', { fallback: { model: 'sonnet', effort: 'medium' } });
  const cfg = loadConfig(root);
  assert.deepEqual(cfg.members.a.fallback, { model: 'sonnet', effort: 'medium' });
});

// --- B1: distinct_from of any non-array type threw a raw, unhelpful TypeError ---

test('a string distinct_from is refused, and the message suggests the array form', () => {
  const root = project({
    members: { a: { agent: 'claude' }, b: { agent: 'claude', distinct_from: 'a' } },
    deny_paths: ['x']
  });
  assert.throws(() => loadConfig(root), (err) => {
    assert.match(err.message, /"distinct_from"/);
    assert.match(err.message, /\["a"\]/);
    return true;
  });
});

test('a numeric distinct_from is refused', () => {
  const root = project({
    members: { a: { agent: 'claude' }, b: { agent: 'claude', distinct_from: 3 } },
    deny_paths: ['x']
  });
  assert.throws(() => loadConfig(root), /"distinct_from"/);
});

test('an object distinct_from is refused', () => {
  const root = project({
    members: { a: { agent: 'claude' }, b: { agent: 'claude', distinct_from: {} } },
    deny_paths: ['x']
  });
  assert.throws(() => loadConfig(root), /"distinct_from"/);
});

test('a distinct_from entry naming no configured member is refused, not silently accepted', () => {
  // A typo'd name here silently disables the self-review guard distinct_from exists to
  // enforce, so it must be a load-time error, not a no-op.
  const root = project({
    members: { a: { agent: 'claude' }, b: { agent: 'claude', distinct_from: ['ghost'] } },
    deny_paths: ['x']
  });
  assert.throws(() => loadConfig(root), (err) => {
    assert.match(err.message, /"distinct_from"/);
    assert.match(err.message, /ghost/);
    return true;
  });
});

test('a non-string entry inside a distinct_from array is refused', () => {
  const root = project({
    members: { a: { agent: 'claude' }, b: { agent: 'claude', distinct_from: [3] } },
    deny_paths: ['x']
  });
  assert.throws(() => loadConfig(root), /"distinct_from"/);
});

test('a distinct_from array naming a real member still loads', () => {
  const root = project({
    members: { a: { agent: 'claude' }, b: { agent: 'claude', distinct_from: ['a'] } },
    deny_paths: ['x']
  });
  const cfg = loadConfig(root);
  assert.deepEqual(cfg.members.b.distinct_from, ['a']);
});

// --- defaults.on_unavailable: the last unvalidated field in defaults ---
// It is only read when a vendor CLI is actually down (src/resolve.js:19), so a wrong type
// sits harmless until the worst possible moment and then reports "no usable fallback",
// blaming the outage rather than the typo that made the fallback unusable.
test('a non-string on_unavailable is refused at load, not at the moment a fallback is needed', () => {
  const root = project({ ...OK, defaults: { on_unavailable: 7 } });
  assert.throws(() => loadConfig(root), (err) => {
    assert.match(err.message, /on_unavailable/);
    assert.match(err.message, /must be a non-empty string/);
    assert.match(err.message, /7/);
    return true;
  });
});

test('an empty-string on_unavailable is refused', () => {
  assert.throws(() => loadConfig(project({ ...OK, defaults: { on_unavailable: '' } })),
    /on_unavailable/);
});

test('a string on_unavailable still loads', () => {
  const cfg = loadConfig(project({ ...OK, defaults: { on_unavailable: 'mock' } }));
  assert.equal(cfg.defaults.on_unavailable, 'mock');
});

// --- permission_mode picks the claude CLI's --permission-mode for a workspace member ---

test('a workspace member may set permission_mode', () => {
  const root = memberProject('a', { isolation: 'workspace', permission_mode: 'acceptEdits' });
  assert.equal(loadConfig(root).members.a.permission_mode, 'acceptEdits');
});

test('a non-string permission_mode is refused', () => {
  const root = memberProject('a', { isolation: 'workspace', permission_mode: true });
  assert.throws(() => loadConfig(root), /"permission_mode"/);
});

test('an empty-string permission_mode is refused', () => {
  const root = memberProject('a', { isolation: 'workspace', permission_mode: '' });
  assert.throws(() => loadConfig(root), /"permission_mode"/);
});

test('permission_mode is refused on a read-only member, which always runs read-only', () => {
  const root = memberProject('a', { isolation: 'read-only', permission_mode: 'auto' });
  assert.throws(() => loadConfig(root), /"permission_mode".*workspace/);
});

test('permission_mode is refused on an isolation "none" member, which also runs read-only', () => {
  const root = memberProject('a', { isolation: 'none', permission_mode: 'auto' });
  assert.throws(() => loadConfig(root), /"permission_mode".*workspace/);
});

// --- allowed_tools: permission rules a member adds, such as a reviewer's "Bash(npm test:*)" ---

test('a read-only member may set allowed_tools', () => {
  const root = memberProject('a', { isolation: 'read-only', allowed_tools: ['Bash(npm test:*)'] });
  assert.deepEqual(loadConfig(root).members.a.allowed_tools, ['Bash(npm test:*)']);
});

test('allowed_tools must be a list of non-empty strings', () => {
  for (const bad of ['Bash(npm test:*)', [''], [3]]) {
    const root = memberProject('a', { isolation: 'read-only', allowed_tools: bad });
    assert.throws(() => loadConfig(root), /"allowed_tools" must be a list/);
  }
});

test('allowed_tools may not give a read-only member an editing tool', () => {
  const root = memberProject('a', { isolation: 'read-only', allowed_tools: ['Edit', 'Bash(ls:*)'] });
  assert.throws(() => loadConfig(root), /"allowed_tools" names Edit/);
});

test('allowed_tools may not give a read-only member every Bash command', () => {
  for (const rule of ['Bash', 'Bash(*)', 'Bash(:*)', ' Bash ( * ) ']) {
    const root = memberProject('a', { isolation: 'read-only', allowed_tools: [rule] });
    assert.throws(() => loadConfig(root), /allows every command/, rule);
  }
  const ws = memberProject('a', { isolation: 'workspace', allowed_tools: ['Bash'] });
  assert.deepEqual(loadConfig(ws).members.a.allowed_tools, ['Bash'], 'a workspace member may');
});

test('allowed_tools is refused on an isolation "none" member', () => {
  const root = memberProject('a', { isolation: 'none', allowed_tools: ['Bash(ls:*)'] });
  assert.throws(() => loadConfig(root), /"allowed_tools" needs a clone/);
});

const withMember = (name, m) => project({ ...OK, members: { ...OK.members, [name]: m } });

test('a team member needs no agent and keeps its fields', () => {
  const cfg = loadConfig(withMember('ios', { team: '../code-ios-app', member: 'orchestrator', reports_to: 'coo' }));
  assert.deepEqual(cfg.members.ios, { team: '../code-ios-app', member: 'orchestrator', reports_to: 'coo' });
  assert.deepEqual(cfg.org.reportsOf.coo, ['eng-lead', 'ios']);
});

test('a team member refuses fields that belong in the other team\'s config', () => {
  assert.throws(
    () => loadConfig(withMember('ios', { team: '../ios', agent: 'claude', isolation: 'workspace' })),
    /member "ios": a "team" member only takes .* — agent, isolation belong in that team's own config/
  );
});

test('team must be a non-empty string', () => {
  assert.throws(() => loadConfig(withMember('ios', { team: '' })), /"team" must be a non-empty string/);
  assert.throws(() => loadConfig(withMember('ios', { team: 3 })), /"team" must be a non-empty string/);
});

test('a local team may name the branch it starts from with "ref"', () => {
  const cfg = loadConfig(withMember('ios', { team: '../ios', ref: 'main' }));
  assert.equal(cfg.members.ios.ref, 'main');
  assert.equal(loadConfig(withMember('ios', { team: '../ios', ref: 'code/cash' })).members.ios.ref, 'code/cash');
  for (const ref of ['', 3, 'origin/main', '-x', 'a b', 'a..b', 'main/']) {
    assert.throws(() => loadConfig(withMember('ios', { team: '../ios', ref })), /"ref" must be a branch name/, String(ref));
  }
});

test('a team member\'s entry member must be a valid name', () => {
  assert.throws(() => loadConfig(withMember('ios', { team: '../ios', member: '../x' })), /"member" "\.\.\/x" is invalid/);
});

test('nobody may report to a team member', () => {
  const root = project({
    ...OK,
    members: { ...OK.members, ios: { team: '../ios' }, helper: { agent: 'claude', reports_to: 'ios' } }
  });
  assert.throws(() => loadConfig(root), /member "helper": reports_to "ios", which is another team/);
});

test('distinct_from may not name a team member', () => {
  const root = project({
    ...OK,
    members: { ...OK.members, ios: { team: '../ios' }, reviewer: { agent: 'codex', distinct_from: ['ios'] } }
  });
  assert.throws(() => loadConfig(root), /"distinct_from" names "ios", which is another team/);
});

test('defaults.feedback is on unless the config sets it false, and must be a boolean', () => {
  assert.equal(loadConfig(project(OK)).defaults.feedback, true);
  assert.equal(loadConfig(project({ ...OK, defaults: { feedback: false } })).defaults.feedback, false);
  for (const bad of ['false', 0, null, 'off']) {
    assert.throws(() => loadConfig(project({ ...OK, defaults: { feedback: bad } })),
      /"defaults.feedback" must be true or false/, `feedback: ${JSON.stringify(bad)}`);
  }
});
