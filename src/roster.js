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

// Claude Code cuts a subagent's worktree from the default branch unless worktree.baseRef is
// "head", and a WorktreeCreate hook picks its own base, so the member moves to the caller's
// commit itself. --keep refuses to discard uncommitted changes, should it run anywhere else.
const MOVE_TO_COMMIT = 'Your worktree may start from the default branch rather than the caller\'s ' +
  'commit. Before anything else, run `git reset --keep <commit>` with the commit the caller names, ' +
  'and say in your answer which commit you worked from.';

const ISOLATION_TEXT = {
  workspace: `You work in your own git worktree. ${MOVE_TO_COMMIT}`,
  'read-only': `You work in a throwaway git worktree. ${MOVE_TO_COMMIT} The caller's uncommitted ` +
    'changes are not there. You cannot edit files. You can run commands, and nothing they change ' +
    'reaches the caller\'s checkout.',
  // Claude Code searches through Bash (there are no Glob or Grep tools), so without Bash a
  // member can only read a file whose path it already has.
  none: 'You can read a file when you know its path, but you cannot list or search the ' +
    'repository, edit files or run commands. Work from the paths and content the caller gives you.'
};

// A member run through T3's delegate_task gets a worktree of the caller's commit or the caller's
// checkout, and keeps every tool, so read-only and none are instructions here rather than
// missing tools.
const DELEGATED_ISOLATION_TEXT = {
  workspace: 'You work in your own git worktree of the last commit.',
  'read-only': 'You work in a separate checkout of the last commit, so uncommitted changes in the ' +
    'caller\'s checkout are not there. Do not edit files or commit. You can run commands such as tests.',
  none: 'You work in the caller\'s checkout. Do not edit files or run commands that change them.'
};

const denyLine = (denyPaths) =>
  `Never read, quote or copy files matching: ${denyPaths.map((p) => `\`${p}\``).join(', ')}.`;

function memberPrompt(name, m, denyPaths) {
  const sections = [`You are ${m.title ?? name}, a member of this project's agent team.`];
  if (m.charter) sections.push(`# Your charter\n\n${m.charter}`);
  if (m.persona) sections.push(`# How you work\n\n${m.persona}`);
  if (m.skill) sections.push(`Load the \`${m.skill}\` skill before you start.`);
  sections.push(`# Where you work\n\n${ISOLATION_TEXT[m.isolation]}`);
  const deliver = [DELIVERABLE_TEXT[m.deliverable]];
  if (m.output_path) deliver.push(`The caller saves it to \`${m.output_path}\`.`);
  sections.push(`# What you hand back\n\n${deliver.filter(Boolean).join(' ')}`);
  sections.push(denyLine(denyPaths));
  return sections.join('\n\n');
}

// The same brief on one line, for the routing text to hand a delegate_task child, which sees
// nothing but its task.
function delegatedBrief(name, m, denyPaths) {
  const parts = [`You are ${m.title ?? name}, a member of this project's agent team.`, m.charter, m.persona];
  if (m.skill) parts.push(`Load the \`${m.skill}\` skill before you start.`);
  parts.push(DELEGATED_ISOLATION_TEXT[m.isolation], DELIVERABLE_TEXT[m.deliverable]);
  if (m.output_path) parts.push(`The caller saves it to \`${m.output_path}\`.`);
  parts.push(denyLine(denyPaths));
  return parts.filter(Boolean).join(' ').replace(/\s*\n\s*/g, ' ');
}

// T3 names a provider instance after its driver, which is not always the adapter's name.
const T3_PROVIDER = { agy: 'antigravity' };
// The delegate_task option that carries effort. T3 rejects an option a provider does not
// have, so a provider missing here gets the effort as an instruction instead.
const T3_EFFORT_OPTION = { codex: 'reasoningEffort', antigravity: 'thought_level' };
const T3_ISOLATION = { workspace: 'worktree', 'read-only': 'worktree', none: 'shared' };

function delegateCall(name, m) {
  const target = { providerInstanceId: T3_PROVIDER[m.agent] ?? m.agent };
  if (m.model) target.model = m.model;
  const option = T3_EFFORT_OPTION[target.providerInstanceId];
  if (m.effort && option) target.options = { [option]: m.effort };
  const call = `\`title\` \`${name}: <task>\`, \`target\` \`${JSON.stringify(target)}\`, ` +
    `\`isolation\` \`${T3_ISOLATION[m.isolation]}\``;
  return m.effort && !option ? `${call}, effort \`${m.effort}\` in that provider's effort option` : call;
}

// Read-only maps to a worktree with the editing tools removed, the nearest match to the clone
// a read-only member ran in under dispatch. A subagent's own permissionMode and Bash patterns
// in "tools" do not hold when the parent session bypasses permissions (as T3's full access
// does), so the worktree is what keeps its commands out of the caller's checkout.
export function claudeAgents({ members, deny_paths }) {
  const agents = {};
  for (const [name, m] of Object.entries(members)) {
    if (!isClaude(m)) continue;
    // A model or effort passed on the Agent call replaces the definition's, and instructions
    // elsewhere may tell the caller to always pass them, so the description says not to.
    const what = [m.title, m.charter].filter(Boolean).join(': ') || `agent-team member ${name}`;
    const def = {
      description: `${what} Sets its own model and effort: call it without \`model\` or \`effort\`.`,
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
      'effort are part of the definition, and a `model` or `effort` on the call would replace ' +
      'them, so pass neither, even where other instructions say to set both on every Agent call. ' +
      'T3 titles the subagent\'s card with the call\'s `description` and does not show ' +
      '`subagent_type`, so start the `description` with the member name, as in ' +
      `\`${claude[0][0]}: <task>\`.` +
      (claude.some(([, m]) => m.isolation === 'read-only' || m.isolation === 'workspace')
        ? ' A `read-only` or `workspace` member works in a new worktree that may start from the ' +
          'default branch rather than your commit, so put your commit (`git rev-parse HEAD`) in the ' +
          'prompt. The worktree has none of your uncommitted or untracked files, so put any it needs ' +
          'in the prompt as well.'
        : '') +
      (claude.some(([, m]) => m.isolation === 'none')
        ? ' A member with isolation `none` cannot list or search files, so give it the paths it needs.'
        : ''),
      claude.map(([n, m]) => memberLine(n, m, [m.model, m.effort, m.isolation])).join('\n'));
  }
  if (elsewhere.length > 0) {
    out.push('## Members on other providers',
      'Run these with delegate_task, passing the `title`, `target` and `isolation` shown. T3 titles ' +
      'the child\'s card with `title`, so start it with the member name. The child sees only ' +
      'its task, so start the task with the member\'s brief, then the work. If ' +
      'orchestrator_capabilities does not list that provider and model, or the run stops on a usage ' +
      'limit or quota, say so instead of running the member somewhere else.' +
      (elsewhere.some(([, m]) => T3_ISOLATION[m.isolation] === 'worktree')
        ? ' A `worktree` member starts from the last commit, so put any uncommitted work it needs in the task.'
        : ''),
      elsewhere.map(([n, m]) => [
        memberLine(n, m, [m.agent, m.model, m.effort, m.isolation]),
        `  - Call: ${delegateCall(n, m)}`,
        `  - Brief: ${delegatedBrief(n, m, deny_paths)}`
      ].join('\n')).join('\n'));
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
