import { directReports } from './org.js';
import { CLOUD_AGENT, SESSION_AGENT } from './config.js';

// claude's own adapters, which take the same model names and effort levels.
const CLAUDE_AGENTS = new Set(['claude', CLOUD_AGENT, SESSION_AGENT]);

export function resolveMember(config, name, { probe, assignments = {} } = {}) {
  if (!Object.prototype.hasOwnProperty.call(config.members, name)) {
    throw new Error(
      `unknown member: ${name} (configured: ${Object.keys(config.members).join(', ')})`
    );
  }
  const member = config.members[name];

  if (typeof probe !== 'function') {
    throw new Error(`member "${name}": resolveMember requires a "probe" function`);
  }

  let agent = member.agent;
  let model = member.model ?? null;
  let effort = member.effort ?? null;
  let warning = null;

  if (!probe(agent)) {
    const fallback = config.defaults?.on_unavailable;
    if (!fallback || !probe(fallback)) {
      throw new Error(
        `member "${name}": agent "${agent}" is unavailable and no usable fallback ` +
        `(on_unavailable: ${fallback ?? 'unset'})`
      );
    }
    // The member's model and effort name the unavailable agent's models and levels: claude
    // run with a codex model fails as an unknown model. Another vendor's fallback agent gets
    // the member's "fallback" block instead, or its own defaults. Between claude's adapters
    // the member's values still apply, unless "fallback" sets them. advisor stays, since only
    // claude reads it.
    const sameModels = CLAUDE_AGENTS.has(agent) && CLAUDE_AGENTS.has(fallback);
    model = member.fallback?.model ?? (sameModels ? model : null);
    effort = member.fallback?.effort ?? (sameModels ? effort : null);
    warning = `agent "${agent}" unavailable; fell back to "${fallback}" ` +
      (model ? `with model "${model}"` : 'with its default model');
    agent = fallback;
  }

  // Checked AFTER fallback: a fallback must not create the self-review
  // that distinct_from exists to prevent.
  const conflicts = (member.distinct_from ?? []).filter((other) => assignments[other] === agent);
  if (conflicts.length > 0) {
    throw new Error(
      `member "${name}": distinct_from forbids "${agent}", already assigned to ` +
      `${conflicts.join(', ')} — refusing to let an agent review its own work` +
      (warning ? ` (reached via fallback: ${warning})` : '')
    );
  }

  return {
    member: name,
    title: member.title ?? name,
    agent,
    model,
    effort,
    advisor: member.advisor ?? null,
    permission_mode: member.permission_mode ?? null,
    allowed_tools: member.allowed_tools ?? [],
    cloud_allow_denied: member.cloud_allow_denied === true,
    session_id: member.session_id ?? null,
    skill: member.skill ?? null,
    charter: member.charter ?? null,
    persona: member.persona ?? null,
    isolation: member.isolation,
    deliverable: member.deliverable,
    output_path: member.output_path ?? null,
    reports_to: member.reports_to ?? null,
    reports: directReports(config.org, name),
    report_details: directReports(config.org, name).map((r) => ({
      name: r, charter: config.members[r].charter ?? null, team: config.members[r].team ?? null,
      isolation: config.members[r].isolation ?? null
    })),
    warning
  };
}
