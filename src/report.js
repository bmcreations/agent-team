import { existsSync, readFileSync } from 'node:fs';
import { runLogPath } from './workspace.js';

// Every record in the run log, oldest first. A line that does not parse (a write cut short)
// is skipped rather than failing the whole report.
export function readRuns(projectRoot) {
  const path = runLogPath(projectRoot);
  if (!existsSync(path)) return [];
  const runs = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { runs.push(JSON.parse(line)); } catch { /* torn line */ }
  }
  return runs;
}

// Every run, oldest first: the run log's, and any an extension's report source supplied
// (src/extensions.js). `extra` holds records shaped like the log's.
export function allRuns(projectRoot, { extra = [] } = {}) {
  return [...readRuns(projectRoot), ...extra].sort((a, b) => a.at.localeCompare(b.at));
}

export function formatDuration(ms) {
  if (ms == null) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

const formatCost = (usd) => (usd == null ? '—' : `$${usd.toFixed(2)}`);
const formatCount = (n) => (n == null ? '—' : String(n));

// The model that did the member's work: the configured one, else the one the claude adapter
// read from the session transcript. Not inferred from modelUsage, where an advisor often
// outspends the member it advises.
// A team member did no work of its own: its row stands for the other team, whose lead is
// the row below it.
const workModel = (node) => (node.team ? 'team' : node.model ?? node.usage?.model ?? node.agent ?? '—');

// Why a member did not finish ok: the first line of its summary. The run log keeps every
// summary, clipped to 300 characters; a refused tool call's runs on with the member's own.
function reason(node) {
  const first = (node.summary ?? '').split('\n').map((l) => l.trim()).find(Boolean);
  if (!first) return 'no reason recorded';
  return first.length > 200 ? `${first.slice(0, 200)}…` : first;
}

// A harness issue that only repeats its member's reason, as a timeout's does.
const repeatsReason = (node, issue) => typeof issue.message === 'string' && issue.message !== '' &&
  (node.summary ?? '').startsWith(issue.message.replace(/…$/, ''));

// Columns are named, so an optional one does not shift which are right-aligned.
const NUMERIC = new Set(['runs', 'failed', 'timeout', 'elapsed', 'median', 'turns', 'cost', 'tokens', 'advisor']);
const numericColumns = (header) => new Set(header.flatMap((h, i) => (NUMERIC.has(h) ? [i] : [])));

function table(rows, rightAligned) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((cell, i) => (
    rightAligned.has(i) ? cell.padStart(widths[i]) : cell.padEnd(widths[i])
  )).join('  ').trimEnd()).join('\n');
}

function flatten(node, prefix, isLast, isRoot, out) {
  const label = isRoot ? node.member : `${prefix}${isLast ? '└ ' : '├ '}${node.member}`;
  out.push([node, label]);
  const childPrefix = isRoot ? '' : `${prefix}${isLast ? '  ' : '│ '}`;
  node.delegated.forEach((child, i) => flatten(child, childPrefix, i === node.delegated.length - 1, false, out));
  return out;
}

function sumTree(node, pick) {
  const own = pick(node);
  const children = node.delegated.map((c) => sumTree(c, pick));
  const all = [own, ...children].filter((v) => v != null);
  return all.length ? all.reduce((a, b) => a + b, 0) : null;
}

// One delegation as a tree: who ran under whom, and what each run cost. Turns, cost and
// advisor calls are the member's own; elapsed includes the reports it waited on.
export function renderRun(run) {
  const nodes = flatten(run.tree, '', true, true, []);
  const withTokens = nodes.some(([n]) => n.usage?.tokens);
  // Runs logged before effort was recorded, and members with none set, leave it out.
  const withEffort = nodes.some(([n]) => n.effort);
  const header = ['member', 'model', ...(withEffort ? ['effort'] : []), 'status', 'elapsed', 'turns', 'cost',
    ...(withTokens ? ['tokens'] : []), 'advisor'];
  const rows = nodes.map(([n, label]) => [
    label, workModel(n), ...(withEffort ? [n.effort ?? '—'] : []), n.status, formatDuration(n.elapsed_ms),
    formatCount(n.usage?.turns), formatCost(n.usage?.cost_usd),
    ...(withTokens ? [formatCount(n.usage?.tokens)] : []), formatCount(n.usage?.advisor_calls)
  ]);
  const cost = sumTree(run.tree, (n) => n.usage?.cost_usd ?? null);
  const advisor = sumTree(run.tree, (n) => n.usage?.advisor_calls ?? null);
  const notOk = nodes.filter(([n]) => n.status !== 'ok').map(([n]) => `- ${n.member} ${n.status}: ${reason(n)}`);
  // Each node keeps its own harness issues (src/issues.js); runs logged before they were
  // recorded, and an extension's runs, have none. One that repeats the reason above is left out.
  const issues = nodes.flatMap(([n]) => (n.harness_issues ?? [])
    .filter((i) => n.status === 'ok' || !repeatsReason(n, i))
    .map((i) => `- ${n.member} ${i.kind} (${i.source}): ${i.message ?? ''}`.trimEnd()));
  return [
    `${run.at}  ${run.task ?? ''}`.trimEnd(),
    '',
    table([header, ...rows], numericColumns(header)),
    '',
    `total ${formatDuration(run.tree.elapsed_ms)}  ${formatCost(cost)}  advisor calls ${formatCount(advisor)}`,
    ...(notOk.length ? ['', `not ok (${notOk.length}):`, ...notOk] : []),
    ...(issues.length
      ? ['', `harness issues (${issues.length})${run.run_id ? `, run ${run.run_id}` : ''}; \`agent-team issues\` lists them all:`, ...issues]
      : [])
  ].join('\n');
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

// How many of the latest not-ok runs --all lists; --json has every record.
const NOT_OK_SHOWN = 10;

// Per-member totals across every logged run. "advisor" is runs that called it over runs
// whose transcript could be read, so a member on codex or grok shows "—", not "0/3".
// "failed" leaves out timeouts, which have their own column, and the latest runs that did not
// finish ok are listed under the table with their reasons.
export function renderTotals(runs) {
  const byMember = new Map();
  const notOk = [];
  for (const run of runs) {
    const visit = (n) => {
      const m = byMember.get(n.member) ?? [];
      m.push(n);
      byMember.set(n.member, m);
      if (n.status !== 'ok') notOk.push([run, n]);
      n.delegated.forEach(visit);
    };
    visit(run.tree);
  }

  const withTokens = [...byMember.values()].some((nodes) => nodes.some((n) => n.usage?.tokens));
  const header = ['member', 'runs', 'failed', 'timeout', 'median', 'cost', ...(withTokens ? ['tokens'] : []), 'advisor'];
  const rows = [...byMember].map(([member, nodes]) => {
    const costs = nodes.map((n) => n.usage?.cost_usd).filter((c) => c != null);
    const known = nodes.filter((n) => n.usage?.advisor_calls != null);
    const timeouts = nodes.filter((n) => n.status === 'timeout').length;
    return [
      member, String(nodes.length), String(nodes.filter((n) => n.status !== 'ok').length - timeouts), String(timeouts),
      formatDuration(median(nodes.map((n) => n.elapsed_ms).filter((v) => v != null))),
      costs.length ? formatCost(costs.reduce((a, b) => a + b, 0)) : '—',
      ...(withTokens ? [formatCount(nodes.reduce((a, n) => a + (n.usage?.tokens ?? 0), 0) || null)] : []),
      known.length ? `${known.filter((n) => n.usage.advisor_calls > 0).length}/${known.length}` : '—'
    ];
  });
  // Newest run first, each run's members in tree order.
  const byRun = new Map();
  for (const [run, n] of notOk) byRun.set(run, [...(byRun.get(run) ?? []), [run, n]]);
  const latest = [...byRun.values()].reverse().flat().slice(0, NOT_OK_SHOWN).map(([run, n]) => {
    const on = [workModel(n), n.effort].filter(Boolean).join(' ');
    return `- ${run.at.slice(0, 16)}  ${n.member} (${on}) ${n.status}: ${reason(n)}`;
  });
  return [
    `${runs.length} delegation(s) since ${runs[0].at}`,
    '',
    table([header, ...rows], numericColumns(header)),
    ...(latest.length
      ? ['', notOk.length > latest.length
          ? `not ok (${notOk.length}), latest ${latest.length}; --json has the rest:`
          : `not ok (${notOk.length}):`,
        ...latest]
      : [])
  ].join('\n');
}

// Only runs started through agent-team are logged. A member played by an interactive
// session (an orchestrator you are talking to) never appears here.
export function renderReport(projectRoot, { all = false, extra = [] } = {}) {
  const runs = allRuns(projectRoot, { extra });
  if (runs.length === 0) {
    return `No delegations logged for ${projectRoot} yet. Only delegations run since ` +
      `the run log was added are recorded.`;
  }
  return all ? renderTotals(runs) : renderRun(runs[runs.length - 1]);
}
