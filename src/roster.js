// The roster in shapes another harness can load, so a Claude Code or T3 session uses the
// configured members, models and rules without agent-team running them:
//   claudeAgents — Claude Code `--agents` JSON, one subagent per "claude" member
//   rosterText   — routing text for the session: which member to use, how, and the rules
//
// The roster is the project's config (src/config.js) over a user-level roster file with the
// same schema, so members every project shares live in one place.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { findConfig, readConfig, parseConfig } from './config.js';

export function userRosterPath(env = process.env) {
  if (env.AGENT_TEAM_ROSTER) return env.AGENT_TEAM_ROSTER;
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'agent-team', 'roster.json');
}

function readUserRoster(path) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`${path}: ${err.message}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${path}: the roster must be a JSON object`);
  }
  return raw;
}

// A project member replaces a user member of the same name whole, not field by field: a
// project that redefines "reviewer" should not inherit a model it never chose.
function merge(user, project) {
  if (!user) return project;
  if (!project) return user;
  const objectOrEmpty = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  return {
    ...user,
    ...project,
    members: { ...objectOrEmpty(user.members), ...objectOrEmpty(project.members) },
    deny_paths: [...new Set([
      ...(Array.isArray(user.deny_paths) ? user.deny_paths : []),
      ...(Array.isArray(project.deny_paths) ? project.deny_paths : [])
    ])],
    defaults: { ...objectOrEmpty(user.defaults), ...objectOrEmpty(project.defaults) }
  };
}

export function loadRoster(projectRoot, env = process.env) {
  const userPath = userRosterPath(env);
  const user = existsSync(userPath) ? readUserRoster(userPath) : null;
  const configPath = findConfig(projectRoot);
  const project = configPath ? readConfig(projectRoot, configPath, env, () => {}) : null;
  if (!user && !project) {
    throw new Error(`no agent-team config in ${projectRoot} and no roster at ${userPath}`);
  }
  const label = [project?.label, user ? userPath : null].filter(Boolean).join(' over ');
  return parseConfig(merge(user, project?.raw ?? null), label);
}

const isClaude = (m) => m.team == null && m.agent === 'claude';
const EDIT_TOOLS = ['Edit', 'Write', 'NotebookEdit'];

const DELIVERABLE_TEXT = {
  diff: 'Make the change and commit it on your worktree\'s branch. Answer with what you changed, ' +
    'the branch, and the check that shows it works.',
  review: 'Answer with your findings, most severe first, each with its file and line and why it ' +
    'matters. Do not fix anything.',
  document: 'Answer with the document itself.',
  decision: 'Answer with the decision first, then the reasons and what would change it.'
};

const ISOLATION_TEXT = {
  workspace: 'You work in your own git worktree of the last commit.',
  'read-only': 'You work in a throwaway git worktree of the last commit, so uncommitted changes in ' +
    'the caller\'s checkout are not there. You cannot edit files. You can run commands, and ' +
    'nothing they change reaches the caller\'s checkout.',
  none: 'You can read the repository but not edit it or run commands.'
};

function memberPrompt(name, m, denyPaths) {
  const sections = [`You are ${m.title ?? name}, a member of this project's agent team.`];
  if (m.charter) sections.push(`# Your charter\n\n${m.charter}`);
  if (m.persona) sections.push(`# How you work\n\n${m.persona}`);
  if (m.skill) sections.push(`Load the \`${m.skill}\` skill before you start.`);
  const deliver = [ISOLATION_TEXT[m.isolation], DELIVERABLE_TEXT[m.deliverable]];
  if (m.output_path) deliver.push(`The caller saves it to \`${m.output_path}\`.`);
  sections.push(`# What you hand back\n\n${deliver.filter(Boolean).join(' ')}`);
  sections.push(`Never read, quote or copy files matching: ${denyPaths.map((p) => `\`${p}\``).join(', ')}.`);
  return sections.join('\n\n');
}

// Read-only maps to a worktree with the editing tools removed, the nearest match to the clone
// a read-only member ran in under dispatch. A subagent's own permissionMode and Bash patterns
// in "tools" do not hold when the parent session bypasses permissions (as T3's full access
// does), so the worktree is what keeps its commands out of the caller's checkout.
export function claudeAgents({ members, deny_paths }) {
  const agents = {};
  for (const [name, m] of Object.entries(members)) {
    if (!isClaude(m)) continue;
    const def = {
      description: [m.title, m.charter].filter(Boolean).join(': ') || `agent-team member ${name}`,
      prompt: memberPrompt(name, m, deny_paths)
    };
    if (m.model) def.model = m.model;
    if (m.effort) def.effort = m.effort;
    if (m.isolation === 'workspace') {
      def.isolation = 'worktree';
    } else if (m.isolation === 'read-only') {
      def.isolation = 'worktree';
      def.disallowedTools = EDIT_TOOLS;
    } else {
      def.disallowedTools = [...EDIT_TOOLS, 'Bash'];
    }
    agents[name] = def;
  }
  return agents;
}

function memberLine(name, m, settings) {
  const what = [m.title, m.charter].filter(Boolean).join(': ');
  return `- \`${name}\` (${settings.filter(Boolean).join(', ')})${what ? ` — ${what}` : ''}`;
}

export function rosterText({ members, deny_paths }) {
  const entries = Object.entries(members);
  const claude = entries.filter(([, m]) => isClaude(m));
  const elsewhere = entries.filter(([, m]) => m.team == null && !isClaude(m) &&
    m.agent !== 'claude-cloud' && m.agent !== 'claude-session');
  const unavailable = entries.filter(([, m]) => m.team != null ||
    m.agent === 'claude-cloud' || m.agent === 'claude-session');
  if (entries.length === 0) return '';

  const out = [
    '# Agent team',
    'This project has an agent team. When you hand work to a subagent or another provider, pick ' +
    'the member whose charter fits and run it as described here instead of choosing a model yourself.'
  ];
  if (claude.length > 0) {
    out.push('## Claude members',
      'Run these with the Agent tool, `subagent_type` set to the member name. Their model and ' +
      'effort are part of the definition: do not pass a model.',
      claude.map(([n, m]) => memberLine(n, m, [m.model, m.effort, m.isolation])).join('\n'));
  }
  if (elsewhere.length > 0) {
    out.push('## Members on other providers',
      'Run these with delegate_task on the named agent, with the model and effort shown. If that ' +
      'provider or model is not available, say so instead of running the member somewhere else.',
      elsewhere.map(([n, m]) => memberLine(n, m, [m.agent, m.model, m.effort, m.isolation])).join('\n'));
  }
  if (unavailable.length > 0) {
    out.push('## Not available here',
      'These run only through agent-team dispatch. Tell the user if the work needs one of them.',
      unavailable.map(([n, m]) => memberLine(n, m, [m.team != null ? `team ${m.team}` : m.agent])).join('\n'));
  }
  const rules = entries
    .filter(([, m]) => m.distinct_from?.length > 0)
    .map(([n, m]) => `- \`${n}\` must not run on the same agent as ${m.distinct_from.map((o) => `\`${o}\``).join(', ')}, so it never reviews its own work.`);
  rules.push(`- Never read, quote or send files matching these paths to any member: ${deny_paths.map((p) => `\`${p}\``).join(', ')}.`);
  out.push('## Rules', rules.join('\n'));
  return out.join('\n\n');
}
