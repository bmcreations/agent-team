import { homedir, hostname, userInfo } from 'node:os';
import { readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Text that leaves this machine in a harness report (src/feedback.js) goes through redact()
// first. Members write that text, so redact() assumes it holds anything: a home path, a
// token, a repo slug, a customer's file name. It keeps what explains the roadblock (the
// error's wording, agent-team's own file names) and replaces the rest with placeholders.
// Over-redacting costs a less readable report; under-redacting can leak, so the rules lean
// towards replacing.
//
// Order matters. Secrets go first, while they are still intact: a username replaced inside
// a token would stop the token pattern matching it. Then URLs and emails, then the literal
// names this machine knows (home, user, host, repo, owner, member names), then anything
// still shaped like a path, file name or slug, then a length cap.

export const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_TEXT = 500;

// Invisible and direction-changing characters that could hide a name from the patterns
// below ("b​mc"). NFKC first turns full-width letters into plain ones.
const INVISIBLE = /[\u0000-\u0008\u000B-\u001F\u007F­͏؜ᅟᅠ឴឵᠎​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ]/g;

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*-----|$)/g,   // PEM, terminated or not
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g,           // JWT
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,                                             // OpenAI, Anthropic
  /\b[sprk]k_(?:live|test)_[A-Za-z0-9]{10,}/g,                            // Stripe
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,                                     // Slack
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,                                       // AWS
  /\bAIza[0-9A-Za-z_-]{30,}/g,                                            // Google
  /\bnpm_[A-Za-z0-9]{30,}/g
];
// key=value and key: value, where the key names a secret, also as JSON ("api_key": "abc").
// Only those separators: "token budget" is prose, "token: abc" is not.
const SECRET_ASSIGNMENT =
  /\b([\w.-]*?(?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth|credential|session|cookie)[\w.-]*)(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi;
const BEARER = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g;

const URL_PATTERNS = [
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]+/gi,
  /\b[\w.-]+@[\w.-]+:[\w./~-]+/g,                                         // git@host:owner/repo.git
  /\bwww\.[^\s"'`<>]+/gi
];
const EMAIL = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g;
const HANDLE = /(^|[\s(])@[A-Za-z0-9][\w-]*/g;                            // @someone would notify them
const DOMAIN = /\b(?:[\w-]+\.)+(?:com|net|org|io|dev|app|ai|co|xyz|me|so|sh|cloud|tech|us|uk|de|local|internal|lan|corp|home)\b/gi;
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

// What a file name looks like, by extension. A list, not "anything with a dot", so the
// version "0.6.0" and the word "e.g." survive.
const FILE_EXT = 'js|mjs|cjs|ts|tsx|jsx|json|jsonl|md|mdx|txt|ya?ml|toml|sh|bash|zsh|py|rb|go|rs|java|kt|kts|swift|m|mm|h|hpp|c|cc|cpp|cs|gradle|xml|plist|lock|env|pem|key|crt|p12|cfg|conf|ini|html?|css|scss|sql|proto|log|csv|pbxproj|xcodeproj|xcworkspace|xcconfig|entitlements|storyboard|xib|properties|dart|vue|svelte|php|pl|lua|tf|tfvars|zip|tar|gz|ipa|apk|aab|png|jpe?g|pdf|docx?|xlsx?';
const LINE_SUFFIX = '(?::\\d+(?::\\d+)?)?';

// Words that read as prose or name agent-team's own parts, which a repo or member name must
// not replace: a member called "claude" would otherwise turn every "claude" into <member>.
const KEEP_WORDS = new Set([
  'agent-team', 'agent', 'team', 'teams', 'member', 'members', 'plugin', 'skill', 'skills',
  'claude', 'codex', 'copilot', 'grok', 'agy', 'mock', 'cloud', 'session', 'dispatch', 'delegate', 'report',
  'issues', 'config', 'workspace', 'node', 'git', 'main', 'master', 'src', 'test', 'tests',
  'docs', 'app', 'apps', 'ios', 'android', 'web', 'api', 'cli', 'lib', 'libs', 'core',
  'server', 'client', 'mobile', 'tool', 'tools', 'explorer', 'reviewer', 'worker', 'lead',
  'none', 'null', 'true', 'false', 'home', 'user', 'users', 'repo', 'project'
]);

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let ownFilesCache = null;
// agent-team's own files, by path from the plugin root and by name. They are public, so a
// report may name them ("bin/agent-team.js:142"), and they are what a fix would touch.
export function ownFiles(root = PLUGIN_ROOT) {
  if (ownFilesCache && ownFilesCache.root === root) return ownFilesCache;
  const paths = new Set(['.agent-team.json', '.claude/agent-team.json', 'agent-team.json', 'issues.jsonl', 'runs.jsonl']);
  const names = new Set(['.agent-team.json', 'agent-team.json', 'issues.jsonl', 'runs.jsonl']);
  const walk = (dir, depth) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') && e.name !== '.claude-plugin') continue;
      if (e.name === 'node_modules' || e.name === 'test') continue;
      const full = join(dir, e.name);
      const rel = relative(root, full).split(sep).join('/');
      if (e.isDirectory()) {
        paths.add(rel);
        if (depth < 4) walk(full, depth + 1);
      } else {
        paths.add(rel);
        names.add(e.name);
      }
    }
  };
  walk(root, 0);
  ownFilesCache = { root, paths, names };
  return ownFilesCache;
}

// Names to replace, from this machine and this run. Each source can fail on its own (no git,
// no remote, no config) without stopping the rest.
export function redactionContext({
  env = process.env, cwd = process.cwd(), roots = [], extraNames = [], git = gitRemotes
} = {}) {
  const literals = [];
  const add = (value, placeholder) => {
    if (typeof value !== 'string') return;
    const v = value.trim();
    if (v.length < 3 || KEEP_WORDS.has(v.toLowerCase())) return;
    literals.push({ value: v, placeholder });
  };
  let home = null;
  try { home = homedir(); } catch {}
  for (const h of [home, env.HOME, env.USERPROFILE]) add(h, '<home>');
  let user = null;
  try { user = userInfo().username; } catch {}
  for (const u of [user, env.USER, env.LOGNAME, env.USERNAME]) add(u, '<user>');
  let host = null;
  try { host = hostname(); } catch {}
  for (const h of [host, env.HOSTNAME]) {
    add(h, '<host>');
    if (typeof h === 'string') add(h.split('.')[0], '<host>');
  }
  const repoRoots = [cwd, env.AGENT_TEAM_PROJECT_ROOT, env.AGENT_TEAM_SOURCE_ROOT, ...roots]
    .filter((r) => typeof r === 'string' && r);
  for (const root of repoRoots) {
    add(root, '<path>');
    const name = basename(root);
    add(name, '<repo>');
    for (const part of name.split(/[-_.\s]+/)) if (part.length >= 4) add(part, '<repo>');
    for (const { owner, repo } of git(root)) {
      add(`${owner}/${repo}`, '<owner>/<repo>');
      add(owner, '<owner>');
      add(repo, '<repo>');
      for (const part of repo.split(/[-_.]+/)) if (part.length >= 4) add(part, '<repo>');
    }
  }
  for (const n of extraNames) add(n, '<name>');
  // Longest first, so "/Users/bmc/dev" goes before "bmc".
  literals.sort((a, b) => b.value.length - a.value.length);
  return { literals, own: ownFiles() };
}

// owner/repo of every remote of a checkout, read with git. A clone in agent-team's cache has
// no origin, so this can come back empty; the generic slug rule below still covers it.
export function gitRemotes(root) {
  let out = '';
  try {
    out = execFileSync('git', ['-C', root, 'remote', '-v'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString();
  } catch { return []; }
  const found = [];
  for (const m of out.matchAll(/[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\s/g)) {
    found.push({ owner: m[1], repo: m[2] });
  }
  return found;
}

function replaceLiterals(text, literals) {
  let t = text;
  for (const { value, placeholder } of literals) {
    // A short name ("bmc") only as a whole word, so "dan" does not eat "dangerous"; a longer
    // one anywhere, since a username often sits inside a longer handle.
    const pattern = value.length < 5
      ? new RegExp(`(?<![A-Za-z0-9])${escape(value)}(?![A-Za-z0-9])`, 'gi')
      : new RegExp(escape(value), 'gi');
    t = t.replace(pattern, placeholder);
  }
  return t;
}

function isOwnPath(token, own) {
  const bare = token.replace(/:\d+(?::\d+)?$/, '').replace(/\/$/, '');
  return own.paths.has(bare) || (!bare.includes('/') && !bare.includes('\\') && own.names.has(bare));
}

function replacePaths(text, own) {
  let t = text;
  // A path inside agent-team's install directory is agent-team's own file.
  t = t.replace(/<agent-team>((?:\/[\w.@+-]+)+)/g, (m, tail) =>
    isOwnPath(tail.slice(1), own) ? `<agent-team>${tail}` : '<agent-team>/<path>');
  // Quoted strings with a slash: a path that may hold spaces.
  t = t.replace(/(["'`])([^"'`\n]*[\\/][^"'`\n]*)\1/g, (m, q, inner) =>
    isOwnPath(inner.trim(), own) ? m : `${q}<path>${q}`);
  // Windows drive paths and UNC shares.
  t = t.replace(/\b[A-Za-z]:[\\/][^\s"'`<>|]*/g, '<path>');
  t = t.replace(/\\\\[^\s"'`<>|\\]+(?:\\[^\s"'`<>|\\]+)*/g, '<path>');
  // Absolute and home-relative POSIX paths, and what is left of a path after a literal was
  // replaced inside it ("<home>/dev/x").
  t = t.replace(/(?:<(?:home|path|user|repo|owner)>)+(?:[\\/][^\s"'`<>()[\]{},;]+)+/g, '<path>');
  t = t.replace(/(?<![\w<>/.-])~?\/[^\s"'`<>()[\]{},;]+/g, (m) => (m === '/' ? m : '<path>'));
  // Relative paths and owner/repo slugs, with either slash.
  t = t.replace(new RegExp(`(?<![\\w<>/.@-])[\\w.@+-]+(?:[\\\\/][\\w.@+-]+)+[\\\\/]?${LINE_SUFFIX}`, 'g'),
    (m) => (isOwnPath(m, own) ? m : '<path>'));
  // A bare file name, by extension, and dotfiles.
  t = t.replace(new RegExp(`(?<![\\w<>/.-])[\\w@+-][\\w.@+-]*\\.(?:${FILE_EXT})\\b${LINE_SUFFIX}`, 'gi'),
    (m) => (isOwnPath(m, own) ? m : '<file>'));
  t = t.replace(/(?<![\w<>/.-])\.[A-Za-z][\w.-]*/g, (m) => (own.names.has(m) || m === '.claude' ? m : '<file>'));
  return t;
}

export function redact(input, ctx = redactionContext(), { max = MAX_TEXT } = {}) {
  if (typeof input !== 'string') return null;
  let t = input.normalize('NFKC').replace(INVISIBLE, '');
  // agent-team's install directory first, so its own file names survive the path rules.
  t = t.split(PLUGIN_ROOT).join('<agent-team>');

  for (const p of SECRET_PATTERNS) t = t.replace(p, '<secret>');
  // "Authorization: Bearer abc" before key=value, which would take only the word "Bearer".
  t = t.replace(BEARER, (m, scheme) => `${scheme} <secret>`);
  t = t.replace(SECRET_ASSIGNMENT, (m, key, sepr, value) => (value === '<secret>' ? m : `${key}${sepr}<secret>`));

  for (const p of URL_PATTERNS) t = t.replace(p, '<url>');
  t = t.replace(EMAIL, '<email>');
  t = t.replace(HANDLE, (m, lead) => `${lead}<handle>`);

  t = replaceLiterals(t, ctx.literals);
  t = replacePaths(t, ctx.own);
  t = t.replace(DOMAIN, '<domain>');
  t = t.replace(IPV4, '<ip>');
  t = t.replace(UUID, '<id>');
  // Long runs of hex, or of mixed letters and digits, are ids or keys nobody named above.
  t = t.replace(/\b[0-9a-f]{16,}\b/gi, '<id>');
  t = t.replace(/[A-Za-z0-9+/_-]{24,}={0,2}/g, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? '<secret>' : m));

  // One line, no Markdown that could break out of the fence the report is posted in.
  t = t.replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  if (t.length > max) t = `${t.slice(0, max - 1)}…`;
  return t || null;
}
