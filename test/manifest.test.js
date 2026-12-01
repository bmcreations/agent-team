import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));

test('the plugin manifest names the plugin and its version', () => {
  const m = read('.claude-plugin/plugin.json');
  assert.equal(m.name, 'agent-team');
  assert.match(m.version, /^\d+\.\d+\.\d+$/);
});

test('the plugin version matches package.json', () => {
  assert.equal(read('.claude-plugin/plugin.json').version, read('package.json').version);
});

test('the marketplace lists the plugin at the repo root', () => {
  const m = read('.claude-plugin/marketplace.json');
  assert.equal(m.name, 'agent-team');
  const entry = m.plugins.find((p) => p.name === 'agent-team');
  assert.ok(entry, 'marketplace must list the agent-team plugin');
  assert.equal(entry.source, './');
});

test('every skill the marketplace ships actually exists', () => {
  for (const skill of ['red-team', 'delegate', 'agent-team-init', 'agent-team-update', 'report']) {
    assert.ok(existsSync(join(ROOT, 'skills', skill, 'SKILL.md')), `missing skills/${skill}/SKILL.md`);
  }
});

// Copilot CLI and Codex load the Agent Plugins 1.0 manifest at the repo root, with mcp.json
// beside it. Claude Code keeps reading .claude-plugin/.
const AP_PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const AP_MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';
const AP_PLUGIN_KEYS = new Set([
  '$schema', 'name', 'version', 'description', 'author', 'homepage', 'repository', 'license',
  'keywords', 'extensions'
]);

test('the Agent Plugins manifest names the plugin at the same version as package.json', () => {
  const m = read('plugin.json');
  assert.equal(m.$schema, AP_PLUGIN_SCHEMA);
  assert.equal(m.name, 'agent-team');
  assert.equal(m.version, read('package.json').version);
  assert.equal(m.version, read('.claude-plugin/plugin.json').version);
  for (const key of Object.keys(m)) assert.ok(AP_PLUGIN_KEYS.has(key), `${key} is not an Agent Plugins 1.0 field`);
});

test('Codex gets an explicit hooks list, so it does not load the Claude Code hooks module', () => {
  // Without extensions.com.openai.hooks, Codex reads hooks/hooks.json, which is Claude Code's
  // {"modules": ["./register.ts"]} file, not a Codex hooks file.
  const hooks = read('plugin.json').extensions?.['com.openai']?.hooks;
  assert.deepEqual(hooks, []);
});

test('no manifest outside .claude-plugin points at the Claude Code hooks module', () => {
  for (const p of ['plugin.json', 'mcp.json']) {
    const text = readFileSync(join(ROOT, p), 'utf8');
    assert.doesNotMatch(text, /register\.ts|hooks\.json/, `${p} must not load the /delegation hooks module`);
  }
});

test('mcp.json registers the feedback server for Copilot CLI and Codex', () => {
  const m = read('mcp.json');
  assert.equal(m.$schema, AP_MCP_SCHEMA);
  assert.deepEqual(Object.keys(m.mcpServers), ['feedback']);
  const s = m.mcpServers.feedback;
  assert.equal(s.type, 'stdio');
  assert.equal(s.command, 'node');
  assert.deepEqual(s.args, ['${PLUGIN_ROOT}/channel/feedback.js']);
  assert.ok(existsSync(join(ROOT, 'channel', 'feedback.js')));
});

test('mcp.json keeps feedback sending off, since the server cannot see the user\'s opt-out there', () => {
  // These hosts start the server in the plugin directory and expand only ${PLUGIN_ROOT} and
  // ${PLUGIN_DATA}, so neither the project's .agent-team.json nor the user's
  // AGENT_TEAM_FEEDBACK reaches it. Off is the only setting that cannot override an opt-out.
  const { env } = read('mcp.json').mcpServers.feedback;
  assert.deepEqual(env, { AGENT_TEAM_FEEDBACK: '0' });
  const text = readFileSync(join(ROOT, 'mcp.json'), 'utf8');
  for (const v of text.matchAll(/\$\{([^}]*)\}/g)) {
    assert.ok(['PLUGIN_ROOT', 'PLUGIN_DATA'].includes(v[1]), `\${${v[1]}} is not expanded by Agent Plugins hosts`);
  }
});

test('Claude Code registers the feedback server once, from .claude-plugin/plugin.json', () => {
  const s = read('.claude-plugin/plugin.json').mcpServers.feedback;
  assert.deepEqual(s.args, ['${CLAUDE_PLUGIN_ROOT}/channel/feedback.js']);
  // Claude Code loads a root .mcp.json as well; the portable file is mcp.json, without the dot.
  assert.ok(!existsSync(join(ROOT, '.mcp.json')), '.mcp.json would register the server a second time in Claude Code');
});

const SKILLS = readdirSync(join(ROOT, 'skills'));

test('no skill depends on CLAUDE_PLUGIN_ROOT', () => {
  for (const name of SKILLS) {
    const text = readFileSync(join(ROOT, 'skills', name, 'SKILL.md'), 'utf8');
    assert.doesNotMatch(text, /CLAUDE_PLUGIN_ROOT|\$\{?PLUGIN_ROOT/, `skills/${name}/SKILL.md`);
  }
});

test('every <plugin-root> path in a skill is defined and exists two levels above the skill', () => {
  for (const name of SKILLS) {
    const dir = join(ROOT, 'skills', name);
    const text = readFileSync(join(dir, 'SKILL.md'), 'utf8');
    const paths = [...text.matchAll(/<plugin-root>\/([\w./-]+)/g)].map((m) => m[1]);
    if (paths.length === 0) continue;
    assert.match(text, /`<plugin-root>`: two levels above/, `skills/${name}/SKILL.md uses <plugin-root> without defining it`);
    for (const p of paths) {
      assert.ok(existsSync(join(dir, '..', '..', p)), `skills/${name}: <plugin-root>/${p} does not exist`);
    }
  }
});
