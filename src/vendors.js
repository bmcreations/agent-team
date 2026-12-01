import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { findConfig, loadConfig } from './config.js';
import { runAdapter } from './adapter.js';
import { resolveMember } from './resolve.js';

// `agent-team vendors`: which adapters' CLIs start on this machine, and which configured
// members will not run on the agent they name. A probe runs the adapter's `probe`
// subcommand, the same check dispatch makes before a run (src/dispatch.js). For a local CLI
// it shows the binary starts, not that it is logged in.

// The test adapter: its probe always passes, so listing it would only add noise.
const SKIP = new Set(['mock']);
const PROBE_TIMEOUT_MS = 30_000;

// Every executable file in adapterDir, so an adapter added there shows up without a change here.
export function listAdapters(adapterDir) {
  if (!existsSync(adapterDir)) return [];
  return readdirSync(adapterDir).sort().filter((name) => {
    if (name.startsWith('.') || SKIP.has(name)) return false;
    try {
      const st = statSync(join(adapterDir, name));
      return st.isFile() && (st.mode & 0o111) !== 0;
    } catch { return false; }
  });
}

const firstLine = (s) => String(s ?? '').trim().split('\n')[0].trim();

// Same rule as dispatch's probe: no file, a non-zero exit or a timeout means unavailable.
export function probeAdapter(adapterDir, agent, { env = {} } = {}) {
  const path = join(adapterDir, agent);
  if (!existsSync(path)) {
    return Promise.resolve({ available: false, detail: `no adapter named "${agent}" in ${adapterDir}` });
  }
  return new Promise((resolve) => {
    execFile(path, ['probe'], { env: { ...process.env, ...env }, timeout: PROBE_TIMEOUT_MS }, (err, stdout, stderr) => {
      if (!err) return resolve({ available: true, detail: firstLine(stdout) });
      const why = firstLine(stderr) ||
        (err.killed ? `probe timed out after ${PROBE_TIMEOUT_MS / 1000}s`
          : typeof err.code === 'number' ? `probe exited ${err.code}` : err.message);
      resolve({ available: false, detail: why });
    });
  });
}

// remote (claude-cloud) and live_session (claude-session) adapters start no local CLI: their
// probes check environment variables or a running session, so they are not listed as binaries.
async function adapterKind(adapterDir, name, env) {
  const caps = await runAdapter(join(adapterDir, name), 'capabilities', { env, timeoutMs: PROBE_TIMEOUT_MS });
  if (caps.status === 'failed') return 'cli';
  if (caps.remote === true) return 'remote';
  if (caps.live_session === true) return 'live_session';
  return 'cli';
}

export async function vendorsReport({ projectRoot, adapterDir, env = {} }) {
  const names = listAdapters(adapterDir);
  const kinds = await Promise.all(names.map((n) => adapterKind(adapterDir, n, env)));
  const probes = new Map();
  const adapters = await Promise.all(names.map(async (name, i) => {
    if (kinds[i] !== 'cli') return { name, kind: kinds[i], status: 'not_checked', detail: null };
    const p = await probeAdapter(adapterDir, name, { env });
    probes.set(name, p);
    return { name, kind: 'cli', status: p.available ? 'binary_found' : 'unavailable', detail: p.detail };
  }));

  const report = { adapters, config: null, config_source: null, unavailable_members: [], distinct_from_conflicts: [], error: null };
  let config;
  try {
    report.config = findConfig(projectRoot);
    if (!report.config) return report;
    config = loadConfig(projectRoot, env);
    report.config_source = config.config_source;
  } catch (err) {
    report.config_source = err.config_source ?? null;
    report.error = err.message;
    return report;
  }

  // Members on a cloud or live-session agent, and the fallback, get that adapter's own probe.
  const agents = new Set(Object.values(config.members).filter((m) => !m.team).map((m) => m.agent));
  agents.add(config.defaults.on_unavailable);
  await Promise.all([...agents].filter((a) => !probes.has(a)).map(async (a) => {
    probes.set(a, await probeAdapter(adapterDir, a, { env }));
  }));
  const probe = (a) => probes.get(a)?.available === true;

  for (const [name, m] of Object.entries(config.members)) {
    if (m.team || probe(m.agent)) continue;
    const entry = { member: name, agent: m.agent, detail: probes.get(m.agent).detail };
    // The resolution dispatch makes, so what is printed here is what a run will do.
    try {
      const resolved = resolveMember(config, name, { probe });
      Object.assign(entry, { outcome: 'fallback', runs_on: resolved.agent, message: resolved.warning });
    } catch (err) {
      Object.assign(entry, { outcome: 'refused', runs_on: null, message: err.message });
    }
    report.unavailable_members.push(entry);
  }

  // distinct_from is checked against the agents members ran on earlier in the same dispatch
  // (src/resolve.js), so a fallback or a vendor change can put a reviewer on the agent of a
  // member it must differ from. Resolve each member with every other member's agent assigned.
  const agentOf = {};
  for (const [name, m] of Object.entries(config.members)) {
    if (m.team) continue;
    try { agentOf[name] = resolveMember(config, name, { probe }).agent; } catch { /* listed above */ }
  }
  for (const [name, m] of Object.entries(config.members)) {
    if (!Object.hasOwn(agentOf, name) || !Array.isArray(m.distinct_from)) continue;
    const assignments = Object.fromEntries(Object.entries(agentOf).filter(([n]) => n !== name));
    try {
      resolveMember(config, name, { probe, assignments });
    } catch (err) {
      const agent = agentOf[name];
      const others = m.distinct_from.filter((o) => Object.hasOwn(agentOf, o) && agentOf[o] === agent);
      report.distinct_from_conflicts.push({ member: name, agent, conflicts_with: others, message: err.message });
    }
  }
  return report;
}

export function renderVendors(report) {
  const lines = [];
  const local = report.adapters.filter((a) => a.kind === 'cli');
  const other = report.adapters.filter((a) => a.kind !== 'cli');
  const width = Math.max(0, ...local.map((a) => a.name.length));
  lines.push('Vendor CLIs ("binary found" means the CLI starts; it does not check that you are logged in):');
  if (local.length === 0) lines.push('  (no local CLI adapters found)');
  for (const a of local) {
    const status = a.status === 'binary_found' ? 'binary found' : 'unavailable ';
    lines.push(`  ${a.name.padEnd(width)}  ${status}  ${a.detail ?? ''}`.trimEnd());
  }
  if (other.length > 0) {
    const label = { remote: 'cloud session', live_session: 'live session' };
    lines.push(`Not local CLIs, checked only for members that use them: ${other.map((a) => `${a.name} (${label[a.kind]})`).join(', ')}`);
  }
  lines.push('');
  if (report.config_source) {
    const { kind, ref, path } = report.config_source;
    lines.push(`Config source: ${kind} (${ref ? ref + ':' : ''}${path})`);
  }
  if (report.error) {
    lines.push(`Config error: ${report.error}`);
    return lines.join('\n');
  }
  if (!report.config) {
    lines.push('No agent-team config in this project. Run /agent-team-init to write one.');
    return lines.join('\n');
  }
  lines.push(`Config: ${report.config}`);
  if (report.unavailable_members.length === 0) {
    lines.push("Every member's agent passed its probe.");
  } else {
    lines.push('Members whose agent is unavailable:');
    for (const m of report.unavailable_members) {
      const what = m.outcome === 'fallback'
        ? `runs on "${m.runs_on}" instead (defaults.on_unavailable)`
        : `will not run: ${m.message}`;
      lines.push(`  ${m.member} (agent "${m.agent}"): ${what}`);
      if (m.detail) lines.push(`    probe: ${m.detail}`);
    }
  }
  if (report.distinct_from_conflicts.length > 0) {
    lines.push('Members refused in a dispatch where a member in their distinct_from ran first:');
    for (const c of report.distinct_from_conflicts) {
      lines.push(`  ${c.member} (runs on "${c.agent}"): ${c.conflicts_with.join(', ')} also ${c.conflicts_with.length === 1 ? 'runs' : 'run'} on "${c.agent}"`);
    }
  }
  return lines.join('\n');
}
