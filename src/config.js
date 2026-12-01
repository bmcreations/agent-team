import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, relative, sep } from 'node:path';
import { buildOrg } from './org.js';
import { parseGithubRepo } from './cloud.js';

// The config sits at the project root so a host other than Claude Code finds it where it
// expects. Projects set up before 0.7 keep theirs under .claude/, which is still read.
export const CONFIG_RELPATH = '.agent-team.json';
export const LEGACY_CONFIG_RELPATH = join('.claude', 'agent-team.json');

// The config file a project uses: the root one, else the legacy one, else null. Both present
// is refused, since an edit to one would silently be ignored.
export function findConfig(projectRoot) {
  const current = join(projectRoot, CONFIG_RELPATH);
  const legacy = join(projectRoot, LEGACY_CONFIG_RELPATH);
  const hasCurrent = existsSync(current);
  if (hasCurrent && existsSync(legacy)) {
    throw new Error(`both ${current} and ${legacy} exist — keep ${CONFIG_RELPATH} and delete the other`);
  }
  if (hasCurrent) return current;
  return existsSync(legacy) ? legacy : null;
}

// The adapter that runs a member as a Managed Agents session instead of a local CLI.
export const CLOUD_AGENT = 'claude-cloud';
export const SESSION_AGENT = 'claude-session';

export const ISOLATIONS = ['none', 'read-only', 'workspace'];
export const DELIVERABLES = ['diff', 'review', 'document', 'decision'];

const DELIVERABLE_FOR = { none: 'document', 'read-only': 'review', workspace: 'diff' };

// What an extension (src/extensions.js) adds to the config, by extension name. `defaults` and
// `keys` map a name to { default, validate(value, path) }: `validate` throws on a bad value,
// and gets the value after `default` was applied.
const CORE_KEYS = ['members', 'deny_paths', 'defaults', 'org', 'config_source'];
const CORE_DEFAULTS = {
  config_source: 'auto',
  on_unavailable: 'claude',
  max_depth: 3,
  max_delegations: 20,
  cloud_max_cost_usd: 5,
  // Whether report_issue may send redacted harness reports upstream (src/feedback.js).
  feedback: true
};
const extensionSchemas = new Map();

function checkEntries(owner, kind, entries, taken) {
  if (entries === undefined) return {};
  if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
    throw new Error(`extension "${owner}": config.${kind} must be an object`);
  }
  for (const [key, spec] of Object.entries(entries)) {
    if (typeof spec?.validate !== 'function') {
      throw new Error(`extension "${owner}": config.${kind}.${key} needs a validate(value, path) function`);
    }
    const clash = taken(key);
    if (clash) throw new Error(`extension "${owner}": config.${kind}.${key} is already taken by ${clash}`);
  }
  return entries;
}

// Registers an extension's extra config. Registering a name again replaces its earlier schema.
export function extendConfig(owner, schema = {}) {
  const unknown = Object.keys(schema).filter((k) => k !== 'defaults' && k !== 'keys');
  if (unknown.length > 0) throw new Error(`extension "${owner}": config has no "${unknown.join('", "')}" (only defaults and keys)`);
  const others = [...extensionSchemas].filter(([name]) => name !== owner);
  const takenBy = (kind) => (key) => {
    if (kind === 'defaults' && key in CORE_DEFAULTS) return 'the core';
    if (kind === 'keys' && CORE_KEYS.includes(key)) return 'the core';
    const other = others.find(([, s]) => key in s[kind]);
    return other ? `extension "${other[0]}"` : null;
  };
  extensionSchemas.set(owner, {
    defaults: checkEntries(owner, 'defaults', schema.defaults, takenBy('defaults')),
    keys: checkEntries(owner, 'keys', schema.keys, takenBy('keys'))
  });
}

export function resetConfigExtensions() {
  extensionSchemas.clear();
}

// Member names are interpolated into a filesystem path (workspace.js joins them as
// <cache root>/agent-team/workspaces/<repo hash>/<name>-<id>, and path.join happily
// normalizes ../ segments) and
// into a git branch name (agent-team/<name>-<id>). One shape check keeps both safe:
// no path traversal, no whitespace/NUL/newline, no leading dash, no slash.
const MEMBER_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/i;
const MEMBER_NAME_MAX_LENGTH = 64;

// Shared shape check for anything that gets interpolated into a filesystem path the same
// way a member name does (currently: member names themselves, `skill`, which dispatch.js
// joins as skillsDir/<skill>/SKILL.md, and `agent`/`defaults.on_unavailable`, which
// dispatch.js's adapterPath joins as adapterDir/<agent>). One regex, one length cap, one
// message shape — `subject` supplies the noun phrase so each caller's error reads naturally.
function validateNameShape(value, subject, path) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MEMBER_NAME_MAX_LENGTH ||
    !MEMBER_NAME_RE.test(value)
  ) {
    throw new Error(
      `${path}: ${subject} ${JSON.stringify(value)} is invalid — must start with a letter ` +
      `or digit and contain only letters, digits, "_" or "-" (matching ${MEMBER_NAME_RE}), ` +
      `at most ${MEMBER_NAME_MAX_LENGTH} characters`
    );
  }
}

function validateMemberName(name, path) {
  validateNameShape(name, 'member name', path);
}

// title/charter/persona pass through untouched into the brief's prompt text — a non-string
// still "works" but renders as JSON-ish garbage (e.g. an array joined into a sentence).
function validateStringField(value, name, field, path) {
  if (typeof value !== 'string') {
    throw new Error(
      `${path}: member "${name}": "${field}" must be a string — got ${JSON.stringify(value)}`
    );
  }
}

// output_path is a path a member writes to (relative to its workspace), so unlike
// title/charter/persona it also gets the traversal treatment: no absolute path, no ".."
// segment that could walk it out of the workspace directory.
function validateOutputPath(value, name, path) {
  validateStringField(value, name, 'output_path', path);
  if (value === '') {
    throw new Error(`${path}: member "${name}": "output_path" must be a non-empty string`);
  }
  const segments = value.split('/');
  if (value.startsWith('/') || segments.includes('..') || segments.includes('.')) {
    throw new Error(
      `${path}: member "${name}": "output_path" ${JSON.stringify(value)} must be a relative ` +
      `path with no ".." or "." segments and no leading "/"`
    );
  }
}

// A non-number maxDepth makes `depth < maxDepth` in src/brief.js false forever, silently
// turning every manager with reports into a non-manager — no thrown error, no warning, the
// run still reports status: ok. Number.isInteger rules out NaN, 1.5 and Infinity, which
// `typeof v === 'number'` would let straight through.
// Read only when a vendor CLI is actually unavailable (src/resolve.js:19), so a wrong type here
// stays invisible until an outage and then surfaces as "no usable fallback" — blaming the outage
// rather than the typo that made the fallback unreachable. Check it at load, like the rest.
function validateFallbackAgent(value, path) {
  if (typeof value !== 'string' || value === '') {
    throw new Error(
      `${path}: "defaults.on_unavailable" must be a non-empty string naming an agent — ` +
      `got ${JSON.stringify(value)}`
    );
  }
  validateNameShape(value, '"defaults.on_unavailable"', path);
}

function validateBoundedInteger(value, field, minimum, path) {
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(
      `${path}: "defaults.${field}" must be an integer >= ${minimum} — got ${JSON.stringify(value)}`
    );
  }
}

function validateDenyPath(entry, path) {
  if (typeof entry !== 'string' || entry === '') {
    throw new Error(
      `${path}: "deny_paths" entries must be non-empty strings — got ${JSON.stringify(entry)}`
    );
  }
  if (entry.startsWith('./') || entry.startsWith('../')) {
    const suggestion = entry.replace(/^\.{1,2}\//, '');
    throw new Error(
      `${path}: "deny_paths" entry ${JSON.stringify(entry)} can never match — a leading "./" or ` +
      `"../" is inert under gitignore semantics; write ${JSON.stringify(suggestion)}, not ` +
      `${JSON.stringify(entry)}`
    );
  }
  // One member short of the "./"/"../" class above: once this entry is written into
  // src/workspace.js's exclude file, an unescaped leading "#" starts a gitignore comment
  // and the whole line does nothing — silently, since the entry is simply absent from
  // arbitration rather than reported as a syntax error. "\#" escapes it into an ordinary
  // pattern matching a literal "#" (verified end to end in test/workspace.test.js).
  if (entry.startsWith('#')) {
    const suggestion = `\\${entry}`;
    throw new Error(
      `${path}: "deny_paths" entry ${JSON.stringify(entry)} can never match — a leading "#" ` +
      `starts a comment under gitignore semantics; write ${JSON.stringify(suggestion)} to mean ` +
      `it literally, not ${JSON.stringify(entry)}`
    );
  }
  // Not "can never match" — the opposite problem. "!" negation is not implemented here:
  // check-ignore -v reports a match record for a pattern that negates a match too, and
  // src/workspace.js's parser books every record it gets back as a deny hit regardless of
  // the pattern's leading "!". So a "!"-prefixed entry does not exempt a path — it deletes
  // it, silently, since it is also booked as matched and never reaches unmatchedDenyPaths.
  // The direction (over-deletion, not under) is safe, which is why this is a rejection
  // rather than something to make actually work — but a member expecting an exemption and
  // getting a deletion instead deserves a loud error, not a quiet surprise.
  if (entry.startsWith('!')) {
    throw new Error(
      `${path}: "deny_paths" entry ${JSON.stringify(entry)} is refused — a leading "!" looks ` +
      `like gitignore negation, but negation is not supported here: the entry would be ` +
      `booked as an ordinary deny hit and silently DELETE the path it names, not exempt it`
    );
  }
}

// A member with "team" stands for another project's agent-team: delegating to it dispatches
// that project's entry member under that project's own config, deny_paths included. Only
// the fields that describe it to a manager here are accepted; everything that says how a
// member runs belongs to the other team's config, so it is refused rather than ignored.
const BRANCH_RE = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
const TEAM_FIELDS = new Set(['team', 'member', 'ref', 'reports_to', 'title', 'charter']);
// What a member's "fallback" block may set for the on_unavailable agent.
const FALLBACK_FIELDS = ['model', 'effort'];

function validateTeamMember(m, name, path) {
  if (typeof m.team !== 'string' || m.team === '') {
    throw new Error(
      `${path}: member "${name}": "team" must be a non-empty string naming a project ` +
      `directory — got ${JSON.stringify(m.team)}`
    );
  }
  // A GitHub repository instead of a path makes it a cloud team: it has no checkout here,
  // and its entry member runs as one claude-cloud session (see src/dispatch.js).
  const remote = parseGithubRepo(m.team);
  if (!remote && /^(github:|https?:\/\/|git@)/.test(m.team)) {
    throw new Error(
      `${path}: member "${name}": "team" ${JSON.stringify(m.team)} looks like a URL but is not ` +
      'a GitHub repository — write "github:owner/repo" or a local path'
    );
  }
  // "ref" is the branch the team starts from: a GitHub team runs it, and a local team's members
  // are snapshotted from its head on origin rather than from whatever the checkout has.
  if (m.ref !== undefined && m.ref !== null) {
    if (typeof m.ref !== 'string' || !BRANCH_RE.test(m.ref) || /\.\.|@\{|\.lock$|\/$|^(origin|refs)\//.test(m.ref)) {
      throw new Error(
        `${path}: member "${name}": "ref" must be a branch name such as "main", without the remote — ` +
        `got ${JSON.stringify(m.ref)}`
      );
    }
  }
  const extra = Object.keys(m).filter((k) => !TEAM_FIELDS.has(k));
  if (extra.length > 0) {
    throw new Error(
      `${path}: member "${name}": a "team" member only takes ${[...TEAM_FIELDS].join(', ')} — ` +
      `${extra.join(', ')} belong in that team's own config`
    );
  }
  if (m.member !== undefined && m.member !== null) {
    validateNameShape(m.member, `member "${name}": "member"`, path);
  }
  for (const field of ['title', 'charter']) {
    if (m[field] !== undefined && m[field] !== null) validateStringField(m[field], name, field, path);
  }
  if (m.reports_to !== undefined && m.reports_to !== null &&
      (typeof m.reports_to !== 'string' || m.reports_to === '')) {
    throw new Error(
      `${path}: member "${name}": "reports_to" must be a string naming another member — ` +
      `got ${JSON.stringify(m.reports_to)}`
    );
  }
  return { ...m };
}

// Use only locally available remote-tracking refs. Pin the selected commit so a concurrent
// fetch cannot move it between merge-base and show. :./path also works for nested projects.
function baseConfig(projectRoot, rel, bytes) {
  const git = (...args) => execFileSync('git', args, {
    cwd: projectRoot, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' }
  });
  try {
    const prefix = 'refs/remotes/origin/';
    const candidates = ['HEAD', 'main', 'master'].map(name => prefix + name);
    const refs = git('for-each-ref', '--format=%(refname) %(objectname) %(symref)', ...candidates)
      .toString().trimEnd().split('\n').map(line => line.split(' '));
    const match = candidates.map(name => refs.find(([ref]) => ref === name)).find(Boolean);
    if (!match) return null;
    const [name, commit, target] = match;
    git('ls-files', '--error-unmatch', '--', rel);
    if (git('status', '--porcelain', '--', rel).length) return null;
    const ancestor = git('merge-base', 'HEAD', commit).toString().trim();
    if (ancestor === commit || !git('show', `${ancestor}:./${rel}`).equals(bytes)) return null;
    const base = git('show', `${commit}:./${rel}`);
    if (base.equals(bytes)) return null;
    const ref = (target || name).replace(/^refs\/remotes\//, '');
    return { bytes: base, source: { kind: 'base_branch', ref, path: rel } };
  } catch {
    return null;
  }
}

// Feedback also reads these two versions, without applying extension schemas or logging.
export function readConfig(projectRoot, path, env = process.env, onBase) {
  const rel = relative(projectRoot, path).split(sep).join('/');
  const bytes = readFileSync(path);
  let workingRaw;
  let parseError;
  try { workingRaw = JSON.parse(bytes); } catch (err) { parseError = err; }
  const setting = env.AGENT_TEAM_CONFIG_SOURCE ?? process.env.AGENT_TEAM_CONFIG_SOURCE;
  const base = setting === 'working_tree' || workingRaw?.defaults?.config_source === 'working_tree'
    ? null : baseConfig(projectRoot, rel, bytes);
  const source = base?.source ?? { kind: 'working_tree', path: rel };
  const label = base ? `${source.ref}:${rel}` : path;
  if (base) onBase?.(label);
  try {
    if (!base && parseError) throw parseError;
    const raw = base ? JSON.parse(base.bytes) : workingRaw;
    return { raw, workingRaw, source, label };
  } catch (err) {
    throw Object.assign(new Error(`${label}: ${err.message}`), { config_source: source });
  }
}

export function loadConfig(projectRoot, env = process.env) {
  const path = findConfig(projectRoot);
  if (!path) {
    throw new Error(`no agent-team config at ${join(projectRoot, CONFIG_RELPATH)} — run /agent-team-init`);
  }
  const { raw, source, label } = readConfig(projectRoot, path, env,
    from => console.warn(`agent-team: using config from ${from}`));
  try {
    return { ...parseConfig(raw, label), config_source: source };
  } catch (err) {
    throw Object.assign(err, { config_source: source });
  }
}

// Validates an already-parsed config. `path` only labels errors, so a cloud team's config
// read through the GitHub API (src/cloud.js) goes through the same checks as a local one.
export function parseConfig(raw, path) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${path}: the config must be a JSON object`);
  }
  if (!raw.members || typeof raw.members !== 'object' || Array.isArray(raw.members)) {
    throw new Error(`${path}: "members" is required and must be an object`);
  }
  if (!Array.isArray(raw.deny_paths) || raw.deny_paths.length === 0) {
    throw new Error(
      `${path}: "deny_paths" is required and must be a non-empty array — ` +
      `a rival CLI runs in this tree and ships context to a third party`
    );
  }
  for (const entry of raw.deny_paths) {
    validateDenyPath(entry, path);
  }
  if (raw.defaults !== undefined && raw.defaults !== null) {
    if (typeof raw.defaults !== 'object' || Array.isArray(raw.defaults)) {
      throw new Error(`${path}: "defaults" must be an object — got ${JSON.stringify(raw.defaults)}`);
    }
  }

  const memberNames = new Set(Object.keys(raw.members));

  const members = {};
  for (const [name, m] of Object.entries(raw.members)) {
    validateMemberName(name, path);
    // A string/number/boolean member value already lands on the "agent" is required message
    // below (property access on a primitive returns undefined, it doesn't throw). Only null
    // and arrays need a guard here: null throws reading .agent off it, and an array's .agent
    // is silently undefined too, but calling that out explicitly beats a misleading
    // "agent is required" for a value that was never going to have one.
    if (m === null || Array.isArray(m)) {
      throw new Error(`${path}: member "${name}" must be an object — got ${JSON.stringify(m)}`);
    }
    if (m.team !== undefined && m.team !== null) {
      members[name] = validateTeamMember(m, name, path);
      continue;
    }
    if (typeof m.agent !== 'string' || m.agent === '') {
      throw new Error(`${path}: member "${name}": "agent" is required`);
    }
    validateNameShape(m.agent, `member "${name}": "agent"`, path);
    if (m.skill !== undefined && m.skill !== null) {
      validateNameShape(m.skill, `member "${name}": "skill"`, path);
    }
    if (m.title !== undefined && m.title !== null) {
      validateStringField(m.title, name, 'title', path);
    }
    if (m.charter !== undefined && m.charter !== null) {
      validateStringField(m.charter, name, 'charter', path);
    }
    if (m.persona !== undefined && m.persona !== null) {
      validateStringField(m.persona, name, 'persona', path);
    }
    if (m.output_path !== undefined && m.output_path !== null) {
      validateOutputPath(m.output_path, name, path);
    }
    // src/org.js reads reports_to and uses it as an object key, so a single-element array
    // like ["boss"] stringifies to "boss" and resolves — the chart builds "correctly" but
    // parentOf/resolved.reports_to end up holding the array, not the string, and anything
    // that later compares reports_to === 'boss' is silently wrong.
    if (m.reports_to !== undefined && m.reports_to !== null) {
      if (typeof m.reports_to !== 'string' || m.reports_to === '') {
        throw new Error(
          `${path}: member "${name}": "reports_to" must be a string naming another member — ` +
          `got ${JSON.stringify(m.reports_to)}`
        );
      }
    }
    // model is handed to the vendor CLI's spawnSync verbatim (see adapters/codex,
    // adapters/grok: `if (brief.model) args.push('-m', brief.model)`), which stringifies
    // whatever it's given — an object arg becomes the literal argument "[object Object]".
    // That spends a real API call asking the vendor for a model by that name instead of
    // failing here, for free, before anything is spawned.
    if (m.model !== undefined && m.model !== null) {
      if (typeof m.model !== 'string' || m.model === '') {
        throw new Error(
          `${path}: member "${name}": "model" must be a non-empty string — got ${JSON.stringify(m.model)}`
        );
      }
    }
    // effort reaches the vendor CLI the same way, for the same reason. Only its type is
    // checked: the accepted levels differ per vendor and per model (grok also takes
    // per-model menu ids), so an allowlist here would be wrong for someone.
    if (m.effort !== undefined && m.effort !== null) {
      if (typeof m.effort !== 'string' || m.effort === '') {
        throw new Error(
          `${path}: member "${name}": "effort" must be a non-empty string — got ${JSON.stringify(m.effort)}`
        );
      }
    }
    // Both native advisorModel and dispatcher consultations take a Claude model name.
    // The local CLI resolves aliases and checks model availability when it runs.
    if (m.advisor !== undefined && m.advisor !== null) {
      if (typeof m.advisor !== 'string' || m.advisor === '') {
        throw new Error(
          `${path}: member "${name}": "advisor" must be a non-empty string — got ${JSON.stringify(m.advisor)}`
        );
      }
    }
    // fallback replaces model and effort when on_unavailable swaps the member's agent
    // (src/resolve.js), so its values reach the fallback agent's CLI the same way and get the
    // same check. An unknown key is refused: a typo such as "modle" would otherwise run the
    // fallback agent on its default model without saying so.
    if (m.fallback !== undefined && m.fallback !== null) {
      if (typeof m.fallback !== 'object' || Array.isArray(m.fallback)) {
        throw new Error(
          `${path}: member "${name}": "fallback" must be an object with "model" and/or "effort" — ` +
          `got ${JSON.stringify(m.fallback)}`
        );
      }
      const extra = Object.keys(m.fallback).filter((k) => !FALLBACK_FIELDS.includes(k));
      if (extra.length > 0) {
        throw new Error(
          `${path}: member "${name}": "fallback" only takes ${FALLBACK_FIELDS.join(', ')} — ` +
          `got ${extra.join(', ')}`
        );
      }
      for (const field of FALLBACK_FIELDS) {
        const value = m.fallback[field];
        if (value !== undefined && value !== null && (typeof value !== 'string' || value === '')) {
          throw new Error(
            `${path}: member "${name}": "fallback.${field}" must be a non-empty string — ` +
            `got ${JSON.stringify(value)}`
          );
        }
      }
    }
    // src/resolve.js does `(member.distinct_from ?? []).filter(...)`, which throws a raw
    // "distinct_from.filter is not a function" for any non-array — including the single
    // most natural way to write one exclusion, distinct_from: "reviewer". A typo'd member
    // name inside the array is also refused (not silently accepted): it would otherwise
    // disable the self-review guard distinct_from exists to enforce.
    if (m.distinct_from !== undefined && m.distinct_from !== null) {
      if (!Array.isArray(m.distinct_from)) {
        const suggestion = typeof m.distinct_from === 'string'
          ? ` — did you mean ${JSON.stringify([m.distinct_from])}?`
          : '';
        throw new Error(
          `${path}: member "${name}": "distinct_from" must be an array of member names — ` +
          `got ${JSON.stringify(m.distinct_from)}${suggestion}`
        );
      }
      for (const other of m.distinct_from) {
        if (typeof other !== 'string' || other === '') {
          throw new Error(
            `${path}: member "${name}": "distinct_from" entries must be non-empty strings — ` +
            `got ${JSON.stringify(other)}`
          );
        }
        if (!memberNames.has(other)) {
          throw new Error(
            `${path}: member "${name}": "distinct_from" names "${other}", which is not a ` +
            `configured member`
          );
        }
        // A team member runs no agent here, so the check could never fire against it.
        if (raw.members[other]?.team != null) {
          throw new Error(
            `${path}: member "${name}": "distinct_from" names "${other}", which is another ` +
            `team — distinct_from only compares agents within one team`
          );
        }
      }
    }
    const isolation = m.isolation ?? 'read-only';
    if (!ISOLATIONS.includes(isolation)) {
      throw new Error(
        `${path}: member "${name}": isolation "${isolation}" is not one of ${ISOLATIONS.join(', ')}`
      );
    }
    // permission_mode becomes adapters/claude's --permission-mode for a workspace member
    // (auto when unset). Only its type is checked, since the CLI's list of modes changes.
    // Read-only and "none" members always run in dontAsk with the editing tools removed, so
    // setting it there is refused
    // rather than silently ignored. Non-Claude members may carry it for
    // the on_unavailable fallback to claude.
    if (m.permission_mode !== undefined && m.permission_mode !== null) {
      if (typeof m.permission_mode !== 'string' || m.permission_mode === '') {
        throw new Error(
          `${path}: member "${name}": "permission_mode" must be a non-empty string — got ` +
          `${JSON.stringify(m.permission_mode)}`
        );
      }
      if (isolation !== 'workspace') {
        throw new Error(
          `${path}: member "${name}": "permission_mode" only applies to isolation "workspace"; ` +
          `an isolation "${isolation}" member always runs read-only (dontAsk, no editing tools)`
        );
      }
    }
    // allowed_tools becomes adapters/claude's --allowedTools: permission rules such as
    // "Bash(npm test:*)" that let a read-only reviewer run a command dontAsk would refuse.
    // The editing tools stay removed for a read-only member, so naming one is refused, and an
    // isolation "none" member has no clone for a command to run in.
    if (m.allowed_tools !== undefined && m.allowed_tools !== null) {
      if (!Array.isArray(m.allowed_tools) ||
          m.allowed_tools.some((t) => typeof t !== 'string' || t.trim() === '')) {
        throw new Error(
          `${path}: member "${name}": "allowed_tools" must be a list of non-empty strings — got ` +
          `${JSON.stringify(m.allowed_tools)}`
        );
      }
      if (isolation === 'none') {
        throw new Error(
          `${path}: member "${name}": "allowed_tools" needs a clone to run in; isolation "none" has none`
        );
      }
      const editing = m.allowed_tools.filter((t) => /^(Edit|Write|NotebookEdit)\b/.test(t.trim()));
      if (isolation === 'read-only' && editing.length > 0) {
        throw new Error(
          `${path}: member "${name}": "allowed_tools" names ${editing.join(', ')}, but a ` +
          'read-only member never gets the editing tools — use isolation "workspace"'
        );
      }
      // A bare "Bash" (or "Bash(*)"/"Bash(:*)") allows every command, writes included, so a
      // read-only member would be read-only in name only. Name the commands instead.
      const anyBash = m.allowed_tools.filter((t) => /^Bash\s*(\(\s*:?\*\s*\))?$/.test(t.trim()));
      if (isolation === 'read-only' && anyBash.length > 0) {
        throw new Error(
          `${path}: member "${name}": "allowed_tools" names ${anyBash.join(', ')}, which allows ` +
          'every command, writes included — name the commands, e.g. "Bash(npm test:*)"'
        );
      }
    }
    // A cloud session has no local directory to stand for "none", and its clone is the repo.
    if (m.agent === CLOUD_AGENT && isolation === 'none') {
      throw new Error(
        `${path}: member "${name}": a "${CLOUD_AGENT}" member works in a clone of the repo, so ` +
        'isolation "none" has no meaning for it — use "read-only" or "workspace"'
      );
    }
    // Pins a claude-session member to one running session; without it the member uses the
    // only session running in the project.
    if (m.session_id !== undefined && m.session_id !== null) {
      if (m.agent !== SESSION_AGENT) {
        throw new Error(`${path}: member "${name}": "session_id" only applies to a "${SESSION_AGENT}" member`);
      }
      if (typeof m.session_id !== 'string' || m.session_id === '') {
        throw new Error(`${path}: member "${name}": "session_id" must be a non-empty string — got ${JSON.stringify(m.session_id)}`);
      }
    }
    // The only way past the refusal in src/dispatch.js when deny_paths matches a file the
    // cloud will clone. Strictly true, so a stray "yes" or 1 cannot switch it on.
    if (m.cloud_allow_denied !== undefined && m.cloud_allow_denied !== null &&
        typeof m.cloud_allow_denied !== 'boolean') {
      throw new Error(
        `${path}: member "${name}": "cloud_allow_denied" must be true or false — got ` +
        `${JSON.stringify(m.cloud_allow_denied)}`
      );
    }
    const deliverable = m.deliverable ?? DELIVERABLE_FOR[isolation];
    if (!DELIVERABLES.includes(deliverable)) {
      throw new Error(
        `${path}: member "${name}": deliverable "${deliverable}" is not one of ${DELIVERABLES.join(', ')}`
      );
    }
    members[name] = { ...m, isolation, deliverable };
  }

  // Throws on an unknown manager or a cycle. Doing it here means a broken chart
  // is a config error, not something discovered three delegations deep.
  const org = buildOrg(members);

  // A team member is a leaf here: the other team's own config decides who works under it.
  for (const [name, m] of Object.entries(members)) {
    if (m.reports_to && members[m.reports_to].team) {
      throw new Error(
        `${path}: member "${name}": reports_to "${m.reports_to}", which is another team — ` +
        `add "${name}" to that team's own config instead`
      );
    }
  }

  const schemas = [...extensionSchemas.values()];
  const defaults = {
    ...Object.fromEntries(schemas.flatMap((s) => Object.entries(s.defaults).map(([k, v]) => [k, structuredClone(v.default ?? null)]))),
    ...CORE_DEFAULTS,
    ...(raw.defaults ?? {})
  };
  // Checked after the merge, not on raw.defaults, so a bad value baked into the hardcoded
  // default would be caught too — not just a bad override. max_depth's floor is 0, not 1:
  // 0 is a real, intentional setting meaning "no delegation at all" (see test/dispatch.test.js
  // "max_depth stops a manager from delegating past the limit"), so it must stay legal.
  // max_delegations has no such use for 0 — it would exhaust the run budget before the root
  // member's first call, which is never a usable configuration.
  validateBoundedInteger(defaults.max_depth, 'max_depth', 0, path);
  validateBoundedInteger(defaults.max_delegations, 'max_delegations', 1, path);
  validateFallbackAgent(defaults.on_unavailable, path);
  if (!['auto', 'working_tree'].includes(defaults.config_source)) {
    throw new Error(`${path}: "defaults.config_source" must be "auto" or "working_tree"`);
  }
  // Every cloud session is created with this as its hard spend cap (the Managed Agents
  // session budget), so a run left going cannot keep billing past it.
  if (typeof defaults.cloud_max_cost_usd !== 'number' || !Number.isFinite(defaults.cloud_max_cost_usd) ||
      defaults.cloud_max_cost_usd <= 0) {
    throw new Error(
      `${path}: "defaults.cloud_max_cost_usd" must be a positive number of dollars — got ` +
      `${JSON.stringify(defaults.cloud_max_cost_usd)}`
    );
  }
  // A string "false" would read as on to anything that tests truthiness. The report_issue
  // server treats a non-boolean value as off; a run refuses it outright.
  if (typeof defaults.feedback !== 'boolean') {
    throw new Error(
      `${path}: "defaults.feedback" must be true or false — got ${JSON.stringify(defaults.feedback)}`
    );
  }

  // An extension's keys are checked after the core's, so a core error is never masked.
  const extra = {};
  for (const s of schemas) {
    for (const [key, spec] of Object.entries(s.defaults)) spec.validate(defaults[key], path);
    for (const [key, spec] of Object.entries(s.keys)) {
      extra[key] = raw[key] ?? structuredClone(spec.default ?? null);
      spec.validate(extra[key], path);
    }
  }

  return {
    members,
    org,
    deny_paths: raw.deny_paths,
    ...extra,
    defaults
  };
}
