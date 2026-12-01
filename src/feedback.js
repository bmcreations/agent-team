import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { cacheRoot } from './workspace.js';
import { CONFIG_RELPATH, findConfig, readConfig } from './config.js';
import { version as pluginVersion } from './version.js';
import { HARNESS_KINDS, ISSUES_VERSION, KIND_NAME, appendLines, issuesPath, readIssues } from './issues.js';
import { PLUGIN_ROOT, redact, redactionContext } from './redact.js';

// Sending harness reports upstream: what the report_issue tool (channel/feedback.js) does
// after it writes the issue to the local log. On by default; the user chose that because
// there is nowhere to opt in. The guardrails live here, not in the tool's description:
//
// - Off with AGENT_TEAM_FEEDBACK=0, or "defaults": {"feedback": false} in agent-team.json.
//   A config that exists but does not load counts as off.
// - Nothing is sent until the first-run notice has been printed (bin/agent-team.js), which
//   says what is sent, where, and how to turn it off.
// - The payload is built from an allowlist: plugin version, adapter, kind (each checked
//   against a fixed set), and two texts that go through src/redact.js. What the agent says
//   it tried, the task, and file names stay in the local log.
// - The local log gets the payload, marked "sending", before the network call, and the
//   outcome after.
// - One send per (kind, plugin version) per UTC day.

export const FEEDBACK_REPO = 'bmcreations/agent-team';
export const FEEDBACK_LABEL = 'harness-feedback';
// The maintainer's relay: a Cloudflare Worker that files each report as an issue on
// FEEDBACK_REPO with its own token. Its contract is in docs/harness-issues.md.
export const FEEDBACK_RELAY_URL = 'https://agent-team-feedback-relay.brandon-92b.workers.dev/v1/feedback';
export const PAYLOAD_VERSION = 1;
// Kinds that may leave the machine. A member may name its own kind locally; upstream it is
// member_report, since a made-up kind ("widget_ios_build") can carry a name.
export const SEND_KINDS = new Set([...Object.keys(HARNESS_KINDS), 'member_report']);

// AGENT_TEAM_FEEDBACK unset or empty leaves sending on, as do these. Any other value turns
// it off, so a typo, or a "${...}" Claude Code left unexpanded, never reads as consent.
const ON_VALUES = new Set(['1', 'true', 'on', 'yes']);
const execFileAsync = promisify(execFile);

// The project's config as JSON, without the validation loadConfig does: the report_issue
// server loads no extensions, so a config with extension keys would not pass it, and only
// defaults.feedback and the member names are needed here.
function rawConfig(projectRoot, env) {
  if (!projectRoot) return { configs: [] };
  try {
    const path = findConfig(projectRoot);
    if (!path) return { configs: [] };
    const { raw, workingRaw, source } = readConfig(projectRoot, path, env);
    // Keep redacting names from the checkout. A local feedback opt-out also stays in force.
    if (source.kind === 'working_tree') return { configs: [raw] };
    if (workingRaw === undefined) throw new Error('invalid working-tree config');
    return { configs: [raw, workingRaw] };
  } catch (err) {
    return { error: err };
  }
}

// Whether reports may be sent from this project. Recording to the local log does not depend
// on it.
export function feedbackSetting({ env = process.env, projectRoot = null, raw } = {}) {
  const flag = typeof env.AGENT_TEAM_FEEDBACK === 'string' ? env.AGENT_TEAM_FEEDBACK.trim() : '';
  if (flag && !ON_VALUES.has(flag.toLowerCase())) {
    return { on: false, reason: `AGENT_TEAM_FEEDBACK=${flag} turns sending off` };
  }
  raw ??= rawConfig(projectRoot, env);
  if (raw.error) {
    return { on: false, reason: `${CONFIG_RELPATH} does not parse, so sending stays off until it does` };
  }
  for (const config of raw.configs) {
    const value = config?.defaults?.feedback;
    if (value === false) return { on: false, reason: `"defaults.feedback": false in ${CONFIG_RELPATH} turns sending off` };
    if (value !== undefined && value !== true) {
      return { on: false, reason: `"defaults.feedback" in ${CONFIG_RELPATH} is not true or false, so sending stays off` };
    }
  }
  return { on: true, reason: null };
}

export function noticePath() {
  return join(cacheRoot(), 'agent-team', 'feedback-notice-shown');
}

export const noticeShown = () => existsSync(noticePath());

// Breaks text into lines of at most `width` characters, each starting with `indent`.
function wrap(text, width = 94, indent = '  ') {
  const lines = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && indent.length + line.length + 1 + word.length > width) { lines.push(indent + line); line = word; }
    else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(indent + line);
  return lines.join('\n');
}

export function noticeText(sink = pickSink()) {
  return [
    'agent-team: harness feedback is on.',
    wrap(`When an agent calls agent-team's report_issue tool, agent-team sends ${sink.describe}.`),
    '  It sends the plugin version, the adapter, the issue kind, the error text and the suggested',
    '  fix. Paths, your home directory, user and host names, repo and member names, URLs, emails',
    '  and anything shaped like a secret are replaced with placeholders first. It never sends repo',
    '  contents, the task, file names, or what the agent says it tried.',
    `  Every report is written to ${issuesPath()} first, sent or not.`,
    '  Turn it off with AGENT_TEAM_FEEDBACK=0, or "defaults": {"feedback": false} in',
    `  ${CONFIG_RELPATH}. \`agent-team feedback\` shows the setting. This notice is shown once.`
  ].join('\n') + '\n';
}

// Prints the notice the first time sending is on, and remembers that it did. Returns whether
// it printed.
export function showNoticeOnce({ env = process.env, projectRoot = null, write = (s) => process.stderr.write(s) } = {}) {
  if (noticeShown() || !feedbackSetting({ env, projectRoot }).on) return false;
  write(noticeText(pickSink(env)));
  markNoticeShown();
  return true;
}

export function markNoticeShown() {
  const path = noticePath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${new Date().toISOString()}\n`);
  } catch {}
}

let adapterNames = null;
function knownAdapters() {
  if (!adapterNames) {
    try { adapterNames = new Set(readdirSync(join(PLUGIN_ROOT, 'adapters'))); } catch { adapterNames = new Set(); }
  }
  return adapterNames;
}

// Exactly what leaves the machine. Nothing here is copied from the input without a check:
// the version is this plugin's, adapter and kind come from fixed sets, and the two texts go
// through redact().
export function buildPayload({ kind, adapter, error, fix }, ctx = redactionContext()) {
  return {
    v: PAYLOAD_VERSION,
    plugin_version: pluginVersion,
    adapter: knownAdapters().has(adapter) ? adapter : (adapter ? 'other' : 'none'),
    kind: SEND_KINDS.has(kind) ? kind : 'member_report',
    error: redact(error ?? '', ctx) ?? '',
    suggested_fix: redact(fix ?? '', ctx) ?? ''
  };
}

const utcDay = (iso) => String(iso ?? '').slice(0, 10);

// The dedupe rule, read from the log itself so it holds across processes: a send of this
// kind and plugin version today that went through, or is still in flight. One that failed
// or was skipped (no notice yet, or no gh login) does not count, so a later report can try
// again.
export function sentToday(payload, { now = new Date(), issues = readIssues() } = {}) {
  const today = now.toISOString().slice(0, 10);
  return issues.some((i) => {
    const f = i.feedback;
    return f && (f.status === 'sending' || f.status === 'sent') &&
      f.payload?.kind === payload.kind && f.payload?.plugin_version === payload.plugin_version &&
      utcDay(f.at) === today;
  });
}

// Where reports go. Each sink has a name, a sentence for the notice, and send(payload),
// which resolves to {status: 'sent'|'failed'|'skipped', url?, reason?} and never throws.
// AGENT_TEAM_FEEDBACK_SINK picks one; the relay is the default.
export const SINKS = {
  // A POST of the payload as JSON to the relay, which files the issue as its own GitHub App
  // (agent-team-feedback[bot]), so the user needs no login and no issue is filed under their account.
  http: (env) => {
    const url = env.AGENT_TEAM_FEEDBACK_URL || FEEDBACK_RELAY_URL;
    const custom = url !== FEEDBACK_RELAY_URL;
    return {
      name: 'http',
      describe: custom
        ? `a short report to ${url}`
        : `a short report to agent-team's feedback relay (${new URL(url).host}), which files it as a ` +
          `public GitHub issue on ${FEEDBACK_REPO}. The relay's code uses your IP address only as a ` +
          'rate-limit key and does not store it',
      async send(payload) {
        try {
          const res = await fetch(url, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000)
          });
          let answer = null;
          try { answer = await res.json(); } catch {}
          if (!res.ok) {
            const why = typeof answer?.error === 'string' ? `: ${answer.error.slice(0, 200)}` : '';
            return { status: 'failed', reason: `the relay answered HTTP ${res.status}${why}` };
          }
          return {
            status: 'sent',
            ...(typeof answer?.issue === 'string' && answer.issue ? { url: answer.issue } : {}),
            ...(answer?.duplicate === true ? { duplicate: true } : {})
          };
        } catch (err) {
          return { status: 'failed', reason: `could not reach the relay: ${err.message}` };
        }
      }
    };
  },
  // A public issue on the agent-team repo, filed by the user's own gh login, for those who
  // would rather it come from them. A user without gh, or not logged in, keeps it local.
  github: (env) => {
    const repo = env.AGENT_TEAM_FEEDBACK_REPO || FEEDBACK_REPO;
    return {
      name: 'github',
      describe: `a short report as a public GitHub issue on ${repo}, filed with your own gh login`,
      async send(payload) {
        const gh = (args, timeout) => execFileAsync('gh', args, { timeout, env: { ...process.env, ...env } });
        try { await gh(['auth', 'status', '--hostname', 'github.com'], 10_000); } catch {
          return { status: 'skipped', reason: 'gh is not installed or not logged in, so the report stayed local' };
        }
        const title = `[${FEEDBACK_LABEL}] ${payload.kind} (agent-team ${payload.plugin_version}, ${payload.adapter})`;
        const body = [
          `Filed by agent-team's report_issue tool. Kind: \`${payload.kind}\`.`,
          '',
          '```json',
          JSON.stringify(payload, null, 2),
          '```'
        ].join('\n');
        const create = (withLabel) => gh(['issue', 'create', '--repo', repo, '--title', title, '--body', body,
          ...(withLabel ? ['--label', FEEDBACK_LABEL] : [])], 30_000);
        try {
          let out;
          try { out = await create(true); } catch (err) {
            // Only people with triage access can label an issue, and the label may not exist.
            if (!/label/i.test(String(err.stderr ?? err.message))) throw err;
            out = await create(false);
          }
          const url = String(out.stdout).trim().split('\n').pop();
          return { status: 'sent', url };
        } catch (err) {
          return { status: 'failed', reason: `gh issue create failed: ${String(err.stderr || err.message).trim().slice(0, 300)}` };
        }
      }
    };
  },
  local: () => ({
    name: 'local',
    describe: 'nothing: AGENT_TEAM_FEEDBACK_SINK=local keeps reports in the local log only',
    async send() { return { status: 'skipped', reason: 'AGENT_TEAM_FEEDBACK_SINK=local keeps reports local' }; }
  })
};

export function pickSink(env = process.env) {
  const name = env.AGENT_TEAM_FEEDBACK_SINK || 'http';
  return (SINKS[name] ?? SINKS.local)(env);
}

const clip = (text, n = 1000) => {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  return t ? (t.length > n ? `${t.slice(0, n)}…` : t) : null;
};

// What report_issue does: write the issue to the local log, then send the redacted payload
// unless a guardrail says not to. The member and run come from the env dispatch sets for a
// member (src/dispatch.js); a session outside a run has neither.
export async function reportIssue({ kind = null, tried = null, got, change }, {
  env = process.env, cwd = process.cwd(), now = new Date(), sink = pickSink(env), ctx = null
} = {}) {
  if (!clip(got) || !clip(change)) throw new Error('report_issue needs "got" (what came back) and "change" (the change you would make)');
  const projectRoot = env.AGENT_TEAM_PROJECT_ROOT || cwd;
  const localKind = typeof kind === 'string' && KIND_NAME.test(kind) ? kind : 'member_report';
  const adapter = env.AGENT_TEAM_ADAPTER || null;
  const raw = rawConfig(projectRoot, env);
  const extraNames = (raw.configs ?? []).flatMap(memberNames);
  const payload = buildPayload({ kind: localKind, adapter, error: got, fix: change },
    ctx ?? redactionContext({ env, cwd, extraNames }));

  const line = {
    v: ISSUES_VERSION,
    id: randomBytes(6).toString('hex'),
    at: now.toISOString(),
    run_id: env.AGENT_TEAM_RUN_ID || null,
    member: env.AGENT_TEAM_MEMBER || null,
    plugin_version: pluginVersion,
    adapter,
    kind: localKind,
    message: clip(got),
    suggested_fix: clip(change),
    source: 'member',
    via: 'report_issue',
    ...(clip(tried) ? { tried: clip(tried) } : {}),
    project: projectRoot
  };

  const setting = feedbackSetting({ env, projectRoot, raw });
  let hold = null;
  if (!setting.on) hold = { status: 'off', reason: setting.reason };
  else if (!noticeShown()) {
    hold = { status: 'skipped', reason: 'nothing is sent until the first-run notice has been shown; run `agent-team feedback` once' };
  } else if (sentToday(payload, { now })) {
    hold = { status: 'skipped', reason: `a ${payload.kind} report for agent-team ${payload.plugin_version} was already sent today` };
  }
  if (hold) {
    appendLines([{ ...line, feedback: { ...hold, at: now.toISOString(), payload } }]);
    return { id: line.id, path: issuesPath(), ...hold, payload };
  }

  const sending = { status: 'sending', sink: sink.name, at: now.toISOString(), payload };
  appendLines([{ ...line, feedback: sending }]);
  const outcome = await sink.send(payload);
  const done = { ...sending, ...outcome, done_at: new Date().toISOString() };
  appendLines([{ v: ISSUES_VERSION, id: line.id, feedback: done }]);
  return { id: line.id, path: issuesPath(), ...outcome, sink: sink.name, payload };
}

// Member and team names from the project's config: user-chosen words that can name a
// product, which the redactor should replace.
function memberNames(config) {
  const members = config?.members;
  if (!members || typeof members !== 'object') return [];
  const names = new Set(Object.keys(members));
  for (const m of Object.values(members)) {
    for (const field of ['team', 'title', 'ref']) if (typeof m?.[field] === 'string') names.add(m[field]);
  }
  return [...names];
}

// `agent-team feedback`: the setting, the sink, and what was sent.
export function feedbackStatus({ env = process.env, projectRoot = null, now = new Date() } = {}) {
  const setting = feedbackSetting({ env, projectRoot });
  const sink = pickSink(env);
  const today = now.toISOString().slice(0, 10);
  const sent = readIssues().filter((i) => i.feedback?.status === 'sent');
  return {
    on: setting.on,
    ...(setting.reason ? { reason: setting.reason } : {}),
    sink: sink.name,
    sends: sink.describe,
    notice_shown: noticeShown(),
    sent: sent.length,
    sent_today: sent.filter((i) => utcDay(i.feedback.at) === today).length,
    last_sent: sent.map((i) => ({ at: i.feedback.at, kind: i.feedback.payload?.kind, url: i.feedback.url ?? null }))
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))[0] ?? null,
    log: issuesPath()
  };
}

export function renderFeedbackStatus(opts = {}) {
  const s = feedbackStatus(opts);
  return [
    `sending: ${s.on ? 'on' : `off (${s.reason})`}`,
    `sink: ${s.sink}, sends ${s.sends}`,
    `notice shown: ${s.notice_shown ? 'yes' : 'no'}`,
    `sent: ${s.sent} in all, ${s.sent_today} today` +
      (s.last_sent ? `; last ${s.last_sent.kind} at ${s.last_sent.at}${s.last_sent.url ? ` (${s.last_sent.url})` : ''}` : ''),
    `log: ${s.log}`
  ].join('\n');
}
