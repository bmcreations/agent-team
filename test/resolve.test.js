import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOrg } from '../src/org.js';
import { resolveMember } from '../src/resolve.js';

function config(members, defaults = { on_unavailable: 'claude' }) {
  const withDefaults = Object.fromEntries(Object.entries(members).map(([k, m]) => [
    k, { isolation: 'read-only', deliverable: 'review', ...m }
  ]));
  return { members: withDefaults, org: buildOrg(withDefaults), deny_paths: ['x'], defaults };
}

const CONFIG = config({
  'eng-lead': { agent: 'claude' },
  implementer: { agent: 'codex', reports_to: 'eng-lead', isolation: 'workspace', deliverable: 'diff' },
  reviewer: { agent: 'grok', reports_to: 'eng-lead', distinct_from: ['implementer'] }
});

const all = () => true;
const none = () => false;
const only = (...ok) => (a) => ok.includes(a);

test('an unknown member names what is configured', () => {
  assert.throws(() => resolveMember(CONFIG, 'ghost', { probe: all }), /unknown member: ghost/);
  assert.throws(() => resolveMember(CONFIG, 'ghost', { probe: all }), /implementer/);
});

test('a name colliding with Object.prototype is treated as unknown', () => {
  assert.throws(() => resolveMember(CONFIG, 'toString', { probe: all }), /unknown member/);
});

test('a missing probe throws an error naming the member, not a bare TypeError', () => {
  assert.throws(() => resolveMember(CONFIG, 'implementer', {}), /implementer/);
});

test('resolveMember never re-defaults isolation or deliverable — it passes through exactly what loadConfig put there', () => {
  const bare = {
    members: { solo: { agent: 'claude' } },
    org: buildOrg({ solo: { agent: 'claude' } }),
    deny_paths: ['x'],
    defaults: { on_unavailable: 'claude' }
  };
  const r = resolveMember(bare, 'solo', { probe: all });
  assert.equal(r.isolation, undefined);
  assert.equal(r.deliverable, undefined);
});

test('an available agent is used as written, with no warning', () => {
  const r = resolveMember(CONFIG, 'implementer', { probe: all });
  assert.equal(r.agent, 'codex');
  assert.equal(r.warning, null);
});

test('an unavailable agent falls back to on_unavailable, with a warning', () => {
  const r = resolveMember(CONFIG, 'implementer', { probe: only('claude') });
  assert.equal(r.agent, 'claude');
  assert.match(r.warning, /codex/);
  assert.match(r.warning, /claude/);
});

test('no usable fallback is an error, not a silent skip', () => {
  assert.throws(() => resolveMember(CONFIG, 'implementer', { probe: none }), /no usable fallback/);
});

test('distinct_from is checked AFTER fallback, so a fallback cannot smuggle in self-review', () => {
  assert.throws(
    () => resolveMember(CONFIG, 'reviewer', {
      probe: only('claude'),
      assignments: { implementer: 'claude' }
    }),
    /refusing to let an agent review its own work/
  );
});

test('the distinct_from error says the conflict was reached through a fallback', () => {
  assert.throws(
    () => resolveMember(CONFIG, 'reviewer', {
      probe: only('claude'),
      assignments: { implementer: 'claude' }
    }),
    /reached via fallback/
  );
});

test('distinct_from does not fire when the agents genuinely differ', () => {
  const r = resolveMember(CONFIG, 'reviewer', { probe: all, assignments: { implementer: 'codex' } });
  assert.equal(r.agent, 'grok');
});

test('the resolved member carries its identity fields', () => {
  const cfg = config({
    designer: {
      agent: 'claude', title: 'Designer', charter: 'Own the visual system.',
      persona: 'Work from the design tokens.', isolation: 'none',
      deliverable: 'document', output_path: 'docs/design'
    }
  });
  const r = resolveMember(cfg, 'designer', { probe: all });
  assert.equal(r.title, 'Designer');
  assert.equal(r.charter, 'Own the visual system.');
  assert.equal(r.persona, 'Work from the design tokens.');
  assert.equal(r.isolation, 'none');
  assert.equal(r.deliverable, 'document');
  assert.equal(r.output_path, 'docs/design');
});

test('identity fields the member omits come back null, and title falls back to the name', () => {
  const r = resolveMember(CONFIG, 'eng-lead', { probe: all });
  assert.equal(r.title, 'eng-lead');
  assert.equal(r.charter, null);
  assert.equal(r.persona, null);
  assert.equal(r.model, null);
  assert.equal(r.effort, null);
  assert.equal(r.advisor, null);
  assert.equal(r.permission_mode, null);
  assert.equal(r.skill, null);
  assert.equal(r.output_path, null);
});

test('the resolved member carries its model and effort', () => {
  const cfg = config({ lead: { agent: 'claude', model: 'claude-opus-5-5', effort: 'high' } });
  const r = resolveMember(cfg, 'lead', { probe: all });
  assert.equal(r.model, 'claude-opus-5-5');
  assert.equal(r.effort, 'high');
});

test('the resolved member carries its permission_mode', () => {
  const cfg = config({ w: { agent: 'claude', isolation: 'workspace', permission_mode: 'acceptEdits' } });
  assert.equal(resolveMember(cfg, 'w', { probe: all }).permission_mode, 'acceptEdits');
});

test('the resolved member carries its advisor', () => {
  const cfg = config({ lead: { agent: 'claude', advisor: 'fable' } });
  assert.equal(resolveMember(cfg, 'lead', { probe: all }).advisor, 'fable');
});

test('the resolved member carries its direct reports and its manager', () => {
  const lead = resolveMember(CONFIG, 'eng-lead', { probe: all });
  assert.deepEqual(lead.reports, ['implementer', 'reviewer']);
  assert.equal(lead.reports_to, null);

  const impl = resolveMember(CONFIG, 'implementer', { probe: all });
  assert.deepEqual(impl.reports, []);
  assert.equal(impl.reports_to, 'eng-lead');
});

// --- on_unavailable fallback: the member's model and effort belong to the unavailable agent ---

const PINNED = config({
  explorer: { agent: 'codex', model: 'gpt-6.1-terra', effort: 'ultra', advisor: 'sonnet' },
  reviewer: {
    agent: 'codex', model: 'gpt-6.1-terra', effort: 'ultra',
    fallback: { model: 'sonnet', effort: 'medium' }
  },
  half: { agent: 'codex', model: 'gpt-6.1-terra', effort: 'ultra', fallback: { model: 'opus' } }
});

test('a fallback drops the member\'s model and effort, so the fallback agent runs its defaults', () => {
  const r = resolveMember(PINNED, 'explorer', { probe: only('claude') });
  assert.equal(r.agent, 'claude');
  assert.equal(r.model, null);
  assert.equal(r.effort, null);
});

test('a fallback keeps the member\'s advisor, which only claude reads', () => {
  const r = resolveMember(PINNED, 'explorer', { probe: only('claude') });
  assert.equal(r.advisor, 'sonnet');
});

test('a fallback runs on the member\'s fallback.model and fallback.effort', () => {
  const r = resolveMember(PINNED, 'reviewer', { probe: only('claude') });
  assert.equal(r.agent, 'claude');
  assert.equal(r.model, 'sonnet');
  assert.equal(r.effort, 'medium');
});

test('a fallback block that leaves out effort gives the fallback agent its default effort', () => {
  const r = resolveMember(PINNED, 'half', { probe: only('claude') });
  assert.equal(r.model, 'opus');
  assert.equal(r.effort, null);
});

test('without a fallback, the member keeps its own model and effort and ignores its fallback block', () => {
  const r = resolveMember(PINNED, 'reviewer', { probe: all });
  assert.equal(r.agent, 'codex');
  assert.equal(r.model, 'gpt-6.1-terra');
  assert.equal(r.effort, 'ultra');
  assert.equal(r.warning, null);
});

test('the fallback warning names the model the fallback agent ran', () => {
  const r = resolveMember(PINNED, 'reviewer', { probe: only('claude') });
  assert.equal(r.warning, 'agent "codex" unavailable; fell back to "claude" with model "sonnet"');
});

test('the fallback warning says the fallback agent ran its default model when none is set', () => {
  const r = resolveMember(PINNED, 'explorer', { probe: only('claude') });
  assert.equal(r.warning, 'agent "codex" unavailable; fell back to "claude" with its default model');
});

test('a fallback between claude adapters keeps the member\'s model and effort', () => {
  const cfg = config({
    scout: { agent: 'claude-cloud', model: 'sonnet', effort: 'high' },
    pinned: { agent: 'claude-cloud', model: 'sonnet', effort: 'high', fallback: { model: 'opus' } }
  });
  const scout = resolveMember(cfg, 'scout', { probe: only('claude') });
  assert.equal(scout.agent, 'claude');
  assert.equal(scout.model, 'sonnet');
  assert.equal(scout.effort, 'high');
  assert.equal(scout.warning, 'agent "claude-cloud" unavailable; fell back to "claude" with model "sonnet"');

  const pinned = resolveMember(cfg, 'pinned', { probe: only('claude') });
  assert.equal(pinned.model, 'opus');
  assert.equal(pinned.effort, 'high');
});

test('a fallback from a claude adapter to another vendor drops the member\'s model and effort', () => {
  const cfg = config({ scout: { agent: 'claude-cloud', model: 'sonnet', effort: 'high' } }, { on_unavailable: 'codex' });
  const r = resolveMember(cfg, 'scout', { probe: only('codex') });
  assert.equal(r.agent, 'codex');
  assert.equal(r.model, null);
  assert.equal(r.effort, null);
});
