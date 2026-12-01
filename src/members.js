import { chmodSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { findConfig, parseConfig } from './config.js';

// `agent-team member add|set|remove`: edits one entry under "members" in the project's config.
// Every write validates the whole result with parseConfig, the check dispatch runs, and leaves
// the file as it was if that fails.

// CLI flag -> member field. cloud_allow_denied is left out on purpose: it is the only way past
// the deny_paths refusal for cloud members, so setting it stays a hand edit. Nothing here
// edits deny_paths or any other top-level key.
export const MEMBER_FIELDS = {
  agent: 'agent',
  model: 'model',
  effort: 'effort',
  advisor: 'advisor',
  'reports-to': 'reports_to',
  charter: 'charter',
  isolation: 'isolation',
  deliverable: 'deliverable',
  title: 'title',
  persona: 'persona',
  skill: 'skill',
  'output-path': 'output_path',
  'permission-mode': 'permission_mode',
  'session-id': 'session_id',
  'allowed-tools': 'allowed_tools',
  'distinct-from': 'distinct_from'
};
const LIST_FLAGS = new Set(['allowed-tools', 'distinct-from']);

// parseArgs specs for the flags above, plus --unset. A list field takes its flag once per entry.
export const MEMBER_OPTIONS = {
  ...Object.fromEntries(Object.keys(MEMBER_FIELDS).map((f) => [f, LIST_FLAGS.has(f) ? { type: 'string', multiple: true } : { type: 'string' }])),
  unset: { type: 'string', multiple: true }
};

// The member fields set on the command line, keyed by config field, in flag order.
export function fieldsFromValues(values) {
  const fields = {};
  for (const [flag, field] of Object.entries(MEMBER_FIELDS)) {
    if (values[flag] !== undefined) fields[field] = values[flag];
  }
  return fields;
}

// --unset takes a flag name (reports-to) or a field name (reports_to).
export function unsetFields(names = []) {
  const known = new Set(Object.values(MEMBER_FIELDS));
  return names.map((n) => {
    const field = MEMBER_FIELDS[n] ?? (known.has(n) ? n : null);
    if (!field) throw new Error(`--unset ${n}: not a member field this command edits (${Object.keys(MEMBER_FIELDS).join(', ')})`);
    return field;
  });
}

function rewrite(projectRoot, apply) {
  const path = findConfig(projectRoot);
  if (!path) throw new Error(`no agent-team config in ${projectRoot} — run /agent-team-init`);
  const text = readFileSync(path, 'utf8');
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${path}: ${err.message}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) ||
      raw.members === null || typeof raw.members !== 'object' || Array.isArray(raw.members)) {
    throw new Error(`${path}: the config must be an object with a "members" object`);
  }

  const next = structuredClone(raw);
  const message = apply(next.members, path);

  // Only "members" may change: deny_paths, defaults, org and extension keys stay as they were.
  for (const key of new Set([...Object.keys(raw), ...Object.keys(next)])) {
    if (key !== 'members' && JSON.stringify(raw[key]) !== JSON.stringify(next[key])) {
      throw new Error(`${path}: refusing to write a change to "${key}"`);
    }
  }
  parseConfig(next, path);

  const out = JSON.stringify(next, null, 2) + (text.endsWith('\n') ? '\n' : '');
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, out);
    chmodSync(tmp, statSync(path).mode & 0o777);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  return { path, message };
}

export function addMember(projectRoot, name, fields) {
  return rewrite(projectRoot, (members, path) => {
    if (Object.hasOwn(members, name)) {
      throw new Error(`${path}: member "${name}" already exists — use \`member set ${name}\` to change it`);
    }
    // defineProperty, not assignment: `members.__proto__ = x` sets the prototype and adds no
    // key, so the write would report success and change nothing. As an own key, parseConfig
    // refuses the name like any other bad one.
    Object.defineProperty(members, name, { value: { ...fields }, enumerable: true, writable: true, configurable: true });
    return `added member "${name}" to ${path}`;
  });
}

export function setMember(projectRoot, name, fields, unset = []) {
  if (Object.keys(fields).length === 0 && unset.length === 0) {
    throw new Error(`member set ${name}: nothing to change — pass at least one field flag or --unset`);
  }
  const both = unset.filter((f) => Object.hasOwn(fields, f));
  if (both.length > 0) throw new Error(`member set ${name}: ${both.join(', ')} both set and unset`);
  return rewrite(projectRoot, (members, path) => {
    if (!Object.hasOwn(members, name)) throw new Error(`${path}: no member "${name}"`);
    const m = members[name];
    if (m === null || typeof m !== 'object' || Array.isArray(m)) {
      throw new Error(`${path}: member "${name}" must be an object — got ${JSON.stringify(m)}`);
    }
    Object.assign(m, fields);
    for (const f of unset) delete m[f];
    return `updated member "${name}" in ${path}`;
  });
}

export function removeMember(projectRoot, name) {
  return rewrite(projectRoot, (members, path) => {
    if (!Object.hasOwn(members, name)) throw new Error(`${path}: no member "${name}"`);
    const others = Object.entries(members).filter(([n]) => n !== name);
    const reports = others.filter(([, m]) => m?.reports_to === name).map(([n]) => n);
    if (reports.length > 0) {
      throw new Error(
        `${path}: ${reports.join(', ')} ${reports.length === 1 ? 'reports' : 'report'} to "${name}" — ` +
        'move or remove them first'
      );
    }
    const guarded = others.filter(([, m]) => Array.isArray(m?.distinct_from) && m.distinct_from.includes(name)).map(([n]) => n);
    if (guarded.length > 0) {
      throw new Error(`${path}: "${name}" is named in distinct_from of ${guarded.join(', ')} — change that first`);
    }
    delete members[name];
    return `removed member "${name}" from ${path}`;
  });
}
