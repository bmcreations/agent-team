import { existsSync, readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { cacheRoot } from './workspace.js';
import { version as pluginVersion } from './version.js';
import { HARNESS_BLOCK } from './delegation.js';

// Roadblocks in agent-team itself, as opposed to problems in the repo a member works on. Two
// sources write them: a member, in a ```harness_issues block at the end of its answer (asked
// for by src/brief.js), and dispatch, for failures it can see without asking (a timeout, a
// spent budget, refused tool calls). Both land in one append-only file shared by every
// project, so a fix to the harness can be planned from all of them. The line format is
// documented in docs/harness-issues.md; external boards read it, so keep it stable.

export const ISSUES_VERSION = 1;

// What dispatch itself detects. A member may name its own kind; one that does not fit
// KIND_NAME is filed as "member_report".
export const HARNESS_KINDS = {
  member_timeout:
    'Let agent-team.json set a timeout per member; today --timeout (default 900s) applies to every member alike.',
  delegation_budget_exhausted:
    'Say which members spent max_delegations, or give each team its own budget instead of min(parent remaining, team cap).',
  permission_denied:
    "Add the refused tools to the member's allowed_tools, or tell the member up front which tools it cannot use.",
  dropped_symlinks:
    'Keep tracked symlinks whose target stays inside the repo and outside deny_paths instead of dropping all of them.',
  unmatched_deny_paths:
    'Warn about a deny_paths entry that matches nothing once per run, not once per member, or scope entries to the repos they apply to.',
  agent_fallback:
    "Report why the configured agent was unavailable (its probe output), not only that it fell back.",
  adapter_exit:
    'Have the adapter print a JSON failure that names the cause instead of exiting without one.',
  usage_limit:
    "Run the member's fallback agent when its vendor's usage limit is spent, as dispatch does when the probe fails; the probe does not check the limit.",
  dispatch_error:
    'Turn this error into a clear member failure, or document what the configuration must look like to avoid it.',
  unknown_command:
    'Accept this command, or have the usage error name the command that replaced it.',
  member_report_unparsed:
    'Tell the member what was wrong with its harness_issues block.'
};

export const KIND_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_MEMBER_ISSUES = 10;
const MAX_FIELD = 1000;

const clip = (text, n = MAX_FIELD) => {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t) return null;
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

// The one file every project's issues go to: beside the run logs, under the same cache root
// (AGENT_TEAM_WORKSPACE_ROOT, then XDG_CACHE_HOME, then ~/.cache).
export function issuesPath() {
  return join(cacheRoot(), 'agent-team', 'issues.jsonl');
}

// The block a member is asked to end its answer with. Only a block that ends the text counts,
// so a deliverable that quotes the format earlier on is left alone.
const TRAILING_BLOCK = HARNESS_BLOCK;

function memberEntry(e) {
  if (e === null || typeof e !== 'object' || Array.isArray(e)) return null;
  const tried = clip(e.tried);
  const blocked = clip(e.blocked);
  const fix = clip(e.fix ?? e.suggested_fix);
  if (!tried && !blocked && !fix) return null;
  const kind = typeof e.kind === 'string' && KIND_NAME.test(e.kind) ? e.kind : 'member_report';
  return {
    kind, source: 'member', tried, blocked,
    message: [tried && `Tried: ${tried}`, blocked && `Blocked: ${blocked}`].filter(Boolean).join(' ') || null,
    suggested_fix: fix
  };
}

// Reads a member's harness issues off its result: the trailing ```harness_issues block in its
// summary, and an adapter's structured `harness_issues` array if it reported one. Returns the
// summary with the block removed, so it does not flow on into a manager's prior results, and
// the issues. A block that does not parse is reported as an issue of its own, not dropped.
export function takeMemberIssues(result) {
  const issues = [];
  let summary = result?.summary;
  const add = (list) => {
    for (const e of list) {
      if (issues.length >= MAX_MEMBER_ISSUES) break;
      const issue = memberEntry(e);
      if (issue) issues.push(issue);
    }
  };

  if (typeof summary === 'string') {
    const m = TRAILING_BLOCK.exec(summary);
    if (m) {
      summary = summary.slice(0, m.index).trimEnd();
      let parsed;
      try { parsed = JSON.parse(m[1]); } catch { parsed = undefined; }
      if (Array.isArray(parsed)) {
        add(parsed);
      } else {
        issues.push(harnessIssue('member_report_unparsed',
          `the harness_issues block is not a JSON array: ${clip(m[1], 300)}`));
      }
    }
  }
  if (Array.isArray(result?.harness_issues)) add(result.harness_issues);
  return { summary, issues };
}

export function harnessIssue(kind, message, details = null) {
  return {
    kind, source: 'harness', message: clip(message),
    suggested_fix: HARNESS_KINDS[kind] ?? null,
    ...(details ? { details } : {})
  };
}

// What dispatch can tell about one adapter round without asking the member.
export function detectRoundIssues(result) {
  const issues = [];
  if (result.status === 'timeout' || result.timed_out === true) {
    issues.push(harnessIssue('member_timeout', result.summary ?? 'the member timed out'));
  } else if (typeof result.adapter_failure === 'string') {
    issues.push(harnessIssue('adapter_exit', result.summary ?? 'the adapter failed',
      result.stderr ? { stderr_tail: String(result.stderr).slice(-500) } : null));
  } else if (typeof result.usage_limit?.message === 'string') {
    const retryAt = result.usage_limit.retry_at;
    issues.push(harnessIssue('usage_limit', result.usage_limit.message,
      typeof retryAt === 'string' ? { retry_at: retryAt } : null));
  }
  const denied = Array.isArray(result.permission_denials)
    ? result.permission_denials.filter((t) => typeof t === 'string') : [];
  if (denied.length > 0) {
    issues.push(harnessIssue('permission_denied',
      `${denied.length} tool call(s) refused: ${[...new Set(denied)].join(', ')}`, { tools: denied }));
  }
  return issues;
}

// What dispatch can tell about a member before it runs: the workspace it got, and whether
// the configured agent was swapped for the fallback.
export function detectSetupIssues({ warning, unmatchedDenyPaths = [], droppedSymlinks = [] }) {
  const issues = [];
  if (warning) issues.push(harnessIssue('agent_fallback', warning));
  if (droppedSymlinks.length > 0) {
    issues.push(harnessIssue('dropped_symlinks',
      `${droppedSymlinks.length} tracked symlink(s) dropped from the workspace`, { paths: droppedSymlinks }));
  }
  if (unmatchedDenyPaths.length > 0) {
    issues.push(harnessIssue('unmatched_deny_paths',
      `${unmatchedDenyPaths.length} deny_paths entr${unmatchedDenyPaths.length === 1 ? 'y' : 'ies'} ` +
      'won no file in this repo', { entries: unmatchedDenyPaths }));
  }
  return issues;
}

// Every issue in a result tree, each tagged with the member and adapter it came from. A
// warning that repeats for each member of one project (unmatched deny_paths, say) is kept
// once per run.
export function collectTreeIssues(node, out = [], seen = new Set()) {
  if (!node) return out;
  for (const issue of node.harness_issues ?? []) {
    const key = issue.source === 'harness'
      ? `${issue.kind}\0${issue.message}\0${JSON.stringify(issue.details ?? null)}`
      : null;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push({ member: node.member ?? null, adapter: node.agent ?? null, ...issue });
  }
  for (const child of node.delegated ?? []) collectTreeIssues(child, out, seen);
  return out;
}

// One line per issue. A record that cannot be written still leaves the run's result intact,
// as with the run log. A member that reported an issue with the report_issue tool during
// this run already has a line for it; the same kind in its harness_issues block is not
// written again.
export function recordIssues(issues, { runId = null, project = null, at = new Date() } = {}) {
  if (runId && issues.some((i) => i.source === 'member')) {
    const viaTool = new Set(readIssues()
      .filter((r) => r.via === 'report_issue' && r.run_id === runId)
      .map((r) => `${r.member}\0${r.kind}`));
    issues = issues.filter((i) => i.source !== 'member' || !viaTool.has(`${i.member ?? null}\0${i.kind}`));
  }
  if (issues.length === 0) return [];
  const lines = issues.map((i) => ({
    v: ISSUES_VERSION,
    id: randomBytes(6).toString('hex'),
    at: at.toISOString(),
    run_id: runId,
    member: i.member ?? null,
    plugin_version: pluginVersion,
    adapter: i.adapter ?? null,
    kind: i.kind,
    message: i.message ?? null,
    suggested_fix: i.suggested_fix ?? null,
    source: i.source,
    ...(i.tried !== undefined ? { tried: i.tried } : {}),
    ...(i.blocked !== undefined ? { blocked: i.blocked } : {}),
    ...(i.details ? { details: i.details } : {}),
    project
  }));
  appendLines(lines);
  return lines;
}

export function appendLines(lines) {
  const path = issuesPath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  } catch (err) {
    console.warn(`agent-team: could not write the issues log at ${path}: ${err.message}`);
  }
}

// Every issue, oldest first. The file is append-only: a later line with the same id updates
// that issue (fields are merged, the later line wins), so a reader that keeps only the last
// line per id sees each issue's current state. A torn line is skipped.
export function readIssues(path = issuesPath()) {
  if (!existsSync(path)) return [];
  const byId = new Map();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec === null || typeof rec !== 'object' || typeof rec.id !== 'string') continue;
    const prev = byId.get(rec.id);
    byId.set(rec.id, prev ? { ...prev, ...rec } : rec);
  }
  return [...byId.values()];
}

function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

const oneLine = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// `agent-team issues`: one row per kind, most recent first, with the newest message. With a
// kind, every issue of that kind instead.
export function renderIssues(issues, { kind = null } = {}) {
  if (issues.length === 0) return `No harness issues logged yet (${issuesPath()}).`;
  if (kind) {
    const of = issues.filter((i) => i.kind === kind).sort((a, b) => b.at.localeCompare(a.at));
    if (of.length === 0) return `No harness issues of kind "${kind}".`;
    return of.map((i) => [
      `${i.at}  ${i.member ?? '—'} (${i.adapter ?? '—'})  ${i.source}  run ${i.run_id ?? '—'}  v${i.plugin_version}`,
      `  ${oneLine(i.message, 300)}`,
      ...(i.suggested_fix ? [`  fix: ${oneLine(i.suggested_fix, 300)}`] : []),
      ...(i.project ? [`  project: ${i.project}`] : [])
    ].join('\n')).join('\n\n');
  }
  const groups = new Map();
  for (const i of issues) {
    const g = groups.get(i.kind) ?? { kind: i.kind, count: 0, last: i, sources: new Set() };
    g.count += 1;
    g.sources.add(i.source);
    if (i.at > g.last.at) g.last = i;
    groups.set(i.kind, g);
  }
  const rows = [...groups.values()].sort((a, b) => b.last.at.localeCompare(a.last.at)).map((g) => [
    g.kind, String(g.count), g.last.at.slice(0, 16).replace('T', ' '), [...g.sources].sort().join(','),
    oneLine(g.last.message, 80)
  ]);
  return [
    `${issues.length} harness issue(s) in ${issuesPath()}`,
    '',
    table([['kind', 'count', 'last seen', 'source', 'latest'], ...rows]),
    '',
    'agent-team issues --kind <kind> lists every issue of one kind.'
  ].join('\n');
}
