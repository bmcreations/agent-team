import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { redact, redactionContext } from '../src/redact.js';

// A machine and a run that are not this one: a user "alice" on host "alices-mbp", working in
// two checkouts of acme-corp's flipcash apps, with members named after the product.
const ctx = redactionContext({
  env: {
    HOME: '/Users/alice', USER: 'alice', HOSTNAME: 'alices-mbp.local',
    AGENT_TEAM_PROJECT_ROOT: '/Users/alice/dev/flipcash-ios',
    AGENT_TEAM_SOURCE_ROOT: '/Users/alice/dev/flipcash-android'
  },
  cwd: '/Users/alice/dev/flipcash-ios',
  extraNames: ['ios-lead', 'payments-explorer'],
  git: (root) => (root.endsWith('flipcash-ios') ? [{ owner: 'acme-corp', repo: 'flipcash-ios' }] : [])
});

// Strings that must never survive, whatever the input wraps them in.
const NAMES = [
  'alice', 'acme', 'flipcash', 'alices-mbp', 'ios-lead', 'payments-explorer', 'Client Work',
  'secret-proj', 'secret-app', 'private-thing', 'PaymentService', 'StripeClient', 'hunter2'
];
// Each vendor key is joined at runtime so this file holds no key-shaped literal for a secret
// scanner to flag. None of them is real.
const key = (...parts) => parts.join('');
const TOKENS = {
  github: key('ghp', '_', '1a2B3c4D5e6F7g8H9i0JkLmNoPqRsTuVwX'),
  github_pat: key('github', '_pat_', '11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz'),
  anthropic: key('sk-ant', '-api03-', 'abcDEF123456789xyzXYZ-_abc'),
  aws: key('AKIA', 'IOSFODNN7EXAMPLE'),
  slack: key('xoxb', '-', '1234567890-abcdefghij'),
  stripe: key('sk', '_live_', '4eC39HqLyjWDarjtT1zdp7dc'),
  google: key('AIza', 'SyD-1234567890abcdefghijklmnopqrstu'),
  npm: key('npm', '_', 'abcdefghijklmnopqrstuvwxyz0123456789'),
  jwt: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  bare: '3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c'
};

const HOSTILE = [
  ["a quoted path with spaces", "ENOENT: no such file or directory, open '/Users/alice/Client Work/flipcash ios/App.swift'"],
  ['a git remote', 'git push failed: git@github.com:acme-corp/flipcash-ios.git rejected (non-fast-forward)'],
  ['a Windows path', 'cannot read C:\\Users\\Alice\\repos\\secret-proj\\main.ts:12'],
  ['a Windows path with forward slashes', 'cannot read D:/work/secret-proj/app.kt'],
  ['a UNC share', 'copy failed: \\\\fileserver\\share\\alice\\notes.txt'],
  ['tokens in prose', `gh: Bad credentials (GH_TOKEN=${TOKENS.github}); also tried ${TOKENS.github_pat}`],
  ['vendor keys', `export ANTHROPIC_API_KEY=${TOKENS.anthropic} AWS ${TOKENS.aws} slack ${TOKENS.slack} stripe ${TOKENS.stripe} google ${TOKENS.google} npm ${TOKENS.npm}`],
  ['a JWT', `401 for token ${TOKENS.jwt}`],
  ['a PEM block', key('-----BEGIN OPENSSH ', 'PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ\n-----END OPENSSH ', 'PRIVATE KEY-----')],
  ['an unterminated PEM block', key('key was -----BEGIN RSA ', 'PRIVATE KEY-----\nMIIEpAIBAAKCAQEA75z0xyzabc')],
  ['key=value secrets', 'login failed: password=hunter2 "api_key": "abc123xyz" client_secret: s3cr3t'],
  ['an Authorization header', 'curl -H "Authorization: Bearer abc.def.ghi123456" returned 403'],
  ['a database URL', 'DATABASE_URL=postgres://admin:pw@db.acme.internal:5432/prod refused'],
  ['a URL with a token', 'GET https://ci.acme.internal/job/flipcash?token=abc123 failed'],
  ['an email', 'commit rejected for alice.smith@acme-corp.com'],
  ['a username in any case', 'User ALICE lacks permission; Alice tried again as alice'],
  ['zero-width characters', 'al\u200Bice ran flip\u200Dcash-ios with \uFEFFacme-corp'],
  ['full-width letters', '\uFF41\uFF4C\uFF49\uFF43\uFF45 ran it'],
  ['an owner/repo slug', 'see acme-corp/flipcash-ios#42'],
  ['a slug the context does not know', 'cloned other-org/secret-app into the workspace'],
  ['a home-relative path', 'missing ~/dev/private-thing/.env.production'],
  ['a path inside the project', 'build failed at /Users/alice/dev/flipcash-ios/Sources/Pay.swift:10'],
  ['a relative path', 'error in Sources/Payments/StripeClient.swift:88:4'],
  ['a bare file name', 'PaymentService.swift failed to compile'],
  ['a member name', 'ios-lead timed out; payments-explorer never ran'],
  ['the host name', 'ssh to alices-mbp refused'],
  ['a bare key', `key ${TOKENS.bare} rejected`]
];

for (const [what, input] of HOSTILE) {
  test(`redact removes ${what}`, () => {
    const out = redact(input, ctx);
    assert.equal(typeof out, 'string');
    for (const name of NAMES) {
      assert.ok(!out.toLowerCase().includes(name.toLowerCase()), `"${name}" survived: ${out}`);
    }
    for (const [kind, token] of Object.entries(TOKENS)) {
      assert.ok(!out.includes(token), `${kind} token survived: ${out}`);
      assert.ok(!out.includes(token.slice(4, 16)), `part of the ${kind} token survived: ${out}`);
    }
    assert.doesNotMatch(out, /\/Users\/|C:\\|BEGIN|PRIVATE KEY|s3cr3t|abc123|abc\.def/, out);
    assert.doesNotMatch(out, /@acme|@github\.com|https?:\/\//, out);
  });
}

test('redact keeps the words that explain a harness roadblock', () => {
  const out = redact(
    'agent-team 0.6.0: delegation budget exhausted (max_delegations) after 900s; ' +
    'see bin/agent-team.js:142, src/resolve.js:32 and adapter.js. distinct_from compares ' +
    'providers; deny_paths in .claude/agent-team.json matched nothing; `agent-team acp` exited 2.',
    ctx
  );
  for (const kept of ['agent-team 0.6.0', 'max_delegations', '900s', 'bin/agent-team.js:142',
    'src/resolve.js:32', 'adapter.js', 'distinct_from', 'deny_paths', '.claude/agent-team.json',
    "'agent-team acp' exited 2"]) {
    assert.ok(out.includes(kept), `"${kept}" was replaced: ${out}`);
  }
});

test('redact output is one line with no backticks, so it cannot break out of a code fence', () => {
  const out = redact('```\n## injected heading\n```\n<!-- hidden -->', ctx);
  assert.doesNotMatch(out, /`|\n/);
});

test('redact caps the length and rejects non-strings', () => {
  assert.ok(redact('word '.repeat(2000), ctx).length <= 500);
  assert.equal(redact(null, ctx), null);
  assert.equal(redact({ toString: () => 'alice' }, ctx), null);
  assert.equal(redact('   ', ctx), null);
});

test('replaced names become placeholders, not blanks', () => {
  assert.equal(redact('alice ran it on alices-mbp', ctx), '<user> ran it on <host>');
  assert.match(redact('see acme-corp/flipcash-ios', ctx), /<owner>\/<repo>/);
  assert.match(redact(`token ${TOKENS.github}`, ctx), /<secret>/);
});

// The roadblocks that motivated this, as members wrote them up. Each must come out readable:
// the error's own words survive.
test('the seed reports survive redaction with their meaning', () => {
  const { seeds } = JSON.parse(readFileSync(new URL('./fixtures/harness-issues/seeds.json', import.meta.url), 'utf8'));
  const expected = {
    delegation_budget_exhausted: 'max_delegations',
    member_timeout: '900s',
    dropped_symlinks: 'symlinks',
    unmatched_deny_paths: 'deny_paths',
    acp_command_missing: 'acp',
    skill_resolution: 'bin/agent-team.js:142',
    distinct_from_providers: 'src/resolve.js:32',
    branch_naming: 'agent-team/<member>-<id>'
  };
  for (const { report } of seeds) {
    const out = redact(report.blocked, ctx);
    assert.ok(out.includes(expected[report.kind]), `${report.kind}: ${out}`);
  }
});
