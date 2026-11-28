#!/usr/bin/env node
// agent-team's report_issue tool: a stdio MCP server the plugin starts in every Claude Code
// session it is enabled in (.claude-plugin/plugin.json, "mcpServers"). An agent that hits a
// roadblock in agent-team itself reports it here; the issue goes to the local issues log and,
// unless feedback is off, a redacted copy goes upstream. The rules for what is sent and when
// are in src/feedback.js.
//
// The JSON-RPC loop is the one channel/server.js uses, and dependency-free for the same
// reason: Claude Code runs this straight from the plugin checkout, with no npm install.
// Nothing but JSON-RPC goes to stdout.

import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { HARNESS_KINDS } from '../src/issues.js';
import { reportIssue } from '../src/feedback.js';

const NAME = 'agent-team-feedback';
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const instructions = [
  'When agent-team itself gets in your way (a member, a delegation, an agent-team command or',
  'skill fails or answers wrongly, a config key you need is missing, an error does not say',
  'what to do), report it once with report_issue after you have worked around it or given up:',
  'what you ran, what came back, and the change you would make to agent-team. Not for problems',
  "in the repo you are working on. An agent-team member still lists the issue in its answer's",
  'harness_issues block; calling report_issue as well files it once, not twice.',
  'The issue is written to the local issues log. Unless the user turned feedback off, a',
  'redacted copy (plugin version, adapter, kind, error text and your change, with paths, names,',
  'URLs and secrets replaced) is sent upstream, at most once per kind per day. Leave secrets,',
  'repo contents and the task out of it anyway.'
].join(' ');

const tool = {
  name: 'report_issue',
  description: 'Report a roadblock in agent-team itself: what you ran, what came back, and the change you would make to agent-team. Records it locally and sends a redacted copy upstream unless feedback is off.',
  inputSchema: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        description: `The kind of roadblock: one of ${Object.keys(HARNESS_KINDS).join(', ')}, or a short snake_case name of your own (sent upstream as member_report).`
      },
      tried: { type: 'string', description: 'What you ran or sent: the command, member, or config key. Kept in the local log only; never sent.' },
      got: { type: 'string', description: 'What came back: the error text or the wrong answer.' },
      change: { type: 'string', description: 'The change you would make to agent-team so this does not happen again.' }
    },
    required: ['got', 'change']
  }
};

// The plugin manifest passes these variables through as "${VAR:-}". A value Claude Code left
// unexpanded is the same as unset, except AGENT_TEAM_FEEDBACK: there it stays, and reads as
// off (src/feedback.js), since the user may have set it to 0.
for (const [k, v] of Object.entries(process.env)) {
  if (k === 'AGENT_TEAM_FEEDBACK') continue;
  if (typeof v === 'string' && /^\$\{.*\}$/.test(v)) delete process.env[k];
}

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const text = (t, isError = false) => ({ ...(isError ? { isError: true } : {}), content: [{ type: 'text', text: t }] });

function describe(r) {
  const lines = [`Recorded as ${r.id} in ${r.path}.`];
  if (r.status === 'sent') lines.push(`Sent upstream${r.url ? `: ${r.url}` : ` (${r.sink})`}.`);
  else lines.push(`Not sent (${r.status}): ${r.reason}.`);
  lines.push(`${r.status === 'sent' ? 'What was sent' : 'What would be sent'}:`, JSON.stringify(r.payload, null, 2));
  return lines.join('\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return;
  switch (method) {
    case 'initialize':
      return send({ id, result: {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: NAME, version: VERSION },
        instructions
      } });
    case 'ping':
      return send({ id, result: {} });
    case 'tools/list':
      return send({ id, result: { tools: [tool] } });
    case 'tools/call': {
      const { name, arguments: args = {} } = params ?? {};
      if (name !== tool.name) return send({ id, error: { code: -32602, message: `unknown tool: ${name}` } });
      const str = (v) => (typeof v === 'string' ? v : null);
      try {
        const r = await reportIssue({ kind: str(args.kind), tried: str(args.tried), got: str(args.got), change: str(args.change) });
        return send({ id, result: text(describe(r)) });
      } catch (err) {
        return send({ id, result: text(err.message, true) });
      }
    }
    default:
      return send({ id, error: { code: -32601, message: `method not found: ${method}` } });
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  handle(msg).catch((err) => {
    if (msg.id !== undefined) send({ id: msg.id, error: { code: -32603, message: err.message } });
  });
}).on('close', () => process.exit(0));
