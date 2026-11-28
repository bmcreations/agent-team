import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, writeFileSync, rmSync, openSync, closeSync, readFileSync,
  readdirSync, rmdirSync, renameSync, statSync, statfsSync, utimesSync
} from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { workspaceCommitSubject } from './diffbase.js';

const git = (dir, ...args) =>
  execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' }).toString();

// Every child_process call that captures output through a pipe is bounded by Node's
// `maxBuffer`, 1 MiB by default. The two failure modes differ, and only one of them is loud:
//
//   execFileSync — throws ENOBUFS. Fails closed (no workspace is built), which is the safe
//                  direction, but the ceiling still makes the boundary unusable on any repo
//                  big enough to cross it.
//   spawnSync    — does NOT throw. It SIGTERMs the child, sets `error.code = 'ENOBUFS'`, and
//                  returns a *truncated* stdout. That is how denied files shipped: the
//                  check-ignore stream below was cut mid-record, every match past the cut was
//                  lost, the deny entry was still booked as matched by the records before the
//                  cut, and `unmatchedDenyPaths` stayed empty. Fails open, silently.
//
// Raising `maxBuffer` is not a fix. Any fixed ceiling is crossed by a big enough repo, so a
// bigger number only widens the window in which the silent variant happens. Redirecting the
// child's stdout to a file removes the ceiling instead of moving it: `stdio: ['pipe', fd,
// 'pipe']` keeps `input:` working for stdin and keeps stderr piped for diagnostics, and the
// output is read back as a Buffer so pathname bytes stay exact (see parseCheckIgnoreOutput).
//
// The result object is then checked, always. An unchecked spawnSync result is the actual
// root cause here — `matched.error` and `matched.status` were both sitting there unread.
// stderr is still piped and so still bounded, but a git command whose *stderr* overflows has
// failed anyway, and that now throws rather than being parsed.
//
// `okStatus` lists the exit codes that are not failures: check-ignore exits 1 to mean
// "nothing matched", which is an ordinary answer rather than an error.
function gitCapture(label, args, { input, okStatus = [0] } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'agent-team-gitout-'));
  let fd;
  try {
    const outPath = join(scratch, 'stdout');
    fd = openSync(outPath, 'w');
    const result = spawnSync('git', args, { input, stdio: ['pipe', fd, 'pipe'] });
    closeSync(fd);
    fd = undefined;
    if (result.error || result.signal || !okStatus.includes(result.status)) {
      throw gitFailure(label, result);
    }
    return readFileSync(outPath);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(scratch, { recursive: true, force: true });
  }
}

// Exported and unit-tested white-box: the residual overflow this translates can only be
// provoked for real by a repo large enough to blow the *stderr* pipe, which is not something
// worth building a fixture for. Calling it directly on a fabricated spawnSync result pins the
// wording instead.
//
// ENOBUFS used to reach the operator verbatim — `ENOBUFS | spawnSync git ENOBUFS`, with a
// megabyte-long buffer dump attached and nothing in it naming the cause. It was raised from
// `ls-files --stage -z`, which adds ~51 bytes of mode/sha/stage per entry and so crossed the
// 1 MiB bound at roughly `N * (51 + avg path length) < 1048576` — about 12,900 tracked files
// at 30-character paths. That is an ordinary app repo, and the only signal it produced was a
// buffer dump. The capture sites no longer have that ceiling; what is left must at least say
// what happened.
export function gitFailure(label, result) {
  if (result.error && result.error.code === 'ENOBUFS') {
    return new Error(
      `agent-team: ${label} produced more output than it could buffer — this repository is ` +
      'larger than the isolation boundary can currently process, so no workspace was built ' +
      'and no files were released to the CLI'
    );
  }
  if (result.error) {
    return new Error(`agent-team: ${label} could not be run (${result.error.message})`);
  }
  if (result.signal) {
    return new Error(`agent-team: ${label} was killed by ${result.signal} before it finished`);
  }
  const stderr = (result.stderr ? result.stderr.toString('utf8') : '').trim();
  return new Error(
    `agent-team: ${label} exited with status ${result.status}${stderr ? `: ${stderr}` : ''}`
  );
}

// check-ignore -v reports the source of whichever rule *wins arbitration* across every
// ignore source present in the tree being checked — it is not limited to the exclude
// file we wrote. Running it against the workspace clone itself (which carries the
// source repo's own tracked ignore files) means a tracked `.gitignore` naming the same
// path as a deny_paths entry — or negating it with `!` — can out-arbitrate our exclude
// file, so the reported source comes back as `.gitignore`, not this one. Filtering on
// source alone in that tree silently drops a real deny_paths hit: the file survives
// into the clone and the entry is reported as unmatched, which is the dangerous
// direction (see docs/superpowers/plans — R9).
//
// So arbitration must not happen anywhere the repo's own ignore files can be present.
// deniedFiles instead builds a throwaway scratch git directory containing *only* the
// deny patterns — never the workspace clone, never the source repo — and asks
// check-ignore to arbitrate there. In that tree the only ignore source that can exist
// is the one this function just wrote, so a match's source is either EXCLUDE_SOURCE or
// proof the isolation this function relies on has broken.
//
// --no-index is still required: without it, check-ignore reports tracked files (which
// the workspace clone's files are) as not ignored. -v -z still reports each match as a
// NUL-separated "<source>\0<linenum>\0<pattern>\0<pathname>\0" quad. Gitignore semantics
// (a bare `credentials` matches the directory at any depth, `*.pem` globs) are what
// deny_paths inherits by going through git's own ignore engine instead of reimplementing
// pattern matching — with one deliberate exception: negation. check-ignore -v -z reports a
// match record for a pattern that negates a match too, and parseCheckIgnoreOutput below
// books every record as a deny hit regardless of a leading `!`, so a `!`-prefixed entry
// does not negate anything here — it deletes rather than exempts, and is booked as matched
// while doing it. src/config.js rejects a `!`-prefixed deny_paths entry at load for exactly
// that reason, rather than making negation actually work.
const EXCLUDE_SOURCE = '.git/info/exclude';

// core.ignorecase is auto-detected per-filesystem at `git init`/`git clone` time, and
// nothing keeps the scratch dir (under os.tmpdir()) on the same filesystem as the
// workspace clone (under the workspace root, which can be repointed anywhere). When the
// two disagree, a deny pattern that would match against the clone's files does not match
// in the scratch dir that arbitrates for it, the hit is silently dropped, and the file
// ships — the same shadow-drop failure the scratch-dir isolation above exists to prevent,
// reopened through a different mechanism. The deletion happens on the CLONE's filesystem,
// so the clone's setting is the one that must govern arbitration; git sets it explicitly
// at clone time, so reading it back here is exact, not a heuristic.
function cloneIgnoreCase(dir) {
  const result = spawnSync('git', ['-C', dir, 'config', '--type=bool', '--get', 'core.ignorecase']);
  const value = result.status === 0 ? result.stdout.toString().trim() : '';
  // Unset or unparseable defaults to 'true': over-deletion (treating more names as the
  // same name) is the safe direction here — never default to 'false'.
  return value === 'false' ? 'false' : 'true';
}

// Splits a Buffer on NUL bytes, mirroring `string.split('\0')` but without ever decoding
// through a text codec first. A NUL byte cannot occur inside a POSIX filename, so slicing
// on it is exact for -v -z's "<source>\0<linenum>\0<pattern>\0<pathname>\0" records
// regardless of what bytes the surrounding fields hold.
function splitNulBuffer(buf) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0) {
      parts.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < buf.length) parts.push(buf.subarray(start));
  return parts;
}

// Exported and unit-tested white-box: a tracked filename with bytes that are not valid
// UTF-8 is ordinary on Linux ext4/xfs (filenames there are opaque bytes) but cannot be
// created on this machine — APFS rejects it outright. Calling this directly with a
// fabricated Buffer lets the test prove the pathname field survives such bytes untouched,
// which an end-to-end fixture on this filesystem never could.
//
// `raw` must be the check-ignore -v -z output as a Buffer, not a decoded string: decoding
// first (the previous `matched.stdout.toString()`) uses the lossy default 'utf8' codec,
// which replaces any invalid byte sequence with U+FFFD before this function ever sees it.
// A corrupted pathname means the later `rmSync(joinBuffer(dir, rel), { force: true })`
// targets a path that does not exist; `force: true` swallows the resulting ENOENT, and the
// real file silently survives into the commit and ships. `source` and `pattern` are decoded as text
// because they are always git-internal, ASCII-safe strings (a config source path and a
// deny_paths pattern) — `pathname` is kept as a raw Buffer end to end, because it is the
// one field that isn't guaranteed to be valid UTF-8, and it's the one used to build a
// filesystem path afterwards.
export function parseCheckIgnoreOutput(raw) {
  // A truncated stream must never be parsed as if it were complete. `-v -z` emits whole
  // NUL-terminated quads and nothing else, so a stream that does not end on a NUL, or that
  // does not hold a multiple of four fields, was cut short — and what is missing from it is
  // an unknown number of *denied* pathnames, every one of which would otherwise ship. The
  // old `i + 3 < parts.length` bound did the opposite: it discarded the incomplete trailing
  // record and returned the rest, so the caller could not tell a complete answer from a
  // partial one. gitCapture above removes the ceiling that produced the truncation in the
  // first place; these two checks are the second layer, and the one a unit test can reach
  // without generating megabytes.
  if (raw.length > 0 && raw[raw.length - 1] !== 0) {
    throw new Error(
      'deniedFiles: check-ignore output ends mid-field (no trailing NUL) — the stream was ' +
      'truncated, so an unknown number of denied paths is missing from it; refusing to ' +
      'treat a partial answer as a complete one'
    );
  }
  const parts = splitNulBuffer(raw);
  if (parts.length % 4 !== 0) {
    throw new Error(
      `deniedFiles: check-ignore output holds ${parts.length} NUL-separated fields, which ` +
      'is not a whole number of "<source> <linenum> <pattern> <pathname>" records — the ' +
      'stream was truncated; refusing to treat a partial answer as a complete one'
    );
  }

  const denied = [];
  // Despite the name, this is not "patterns that matched something" — check-ignore -v
  // reports only the WINNING pattern per path, so a correct, matching deny_paths entry
  // that a later, more specific entry out-arbitrates for every actual file (e.g.
  // `credentials/**` losing every case to `*.pem`) never appears here at all, and ends up
  // in unmatchedDenyPaths alongside entries that truly matched nothing. This set holds
  // "patterns that won an arbitration" — callers that turn its complement into an operator
  // warning (src/dispatch.js) have to phrase it accordingly, not as "matched nothing".
  const matchedDenyPaths = new Set();
  for (let i = 0; i < parts.length; i += 4) {
    const source = parts[i].toString('utf8');
    const pattern = parts[i + 2].toString('utf8');
    const pathname = parts[i + 3]; // raw bytes — see comment above
    if (source !== EXCLUDE_SOURCE) {
      // The scratch dir contains nothing but the exclude file written above — there
      // is no other ignore source it could legitimately report. An unexpected source
      // means the isolation this function depends on has broken; silently dropping
      // the match here would reproduce the exact shadowing bug the scratch dir exists
      // to prevent, one layer down.
      throw new Error(
        `deniedFiles: unexpected check-ignore source "${source}" for ` +
        `"${pathname.toString('utf8')}" in scratch dir — expected only "${EXCLUDE_SOURCE}"`
      );
    }
    denied.push(pathname);
    matchedDenyPaths.add(pattern);
  }
  return { denied, matchedDenyPaths };
}

// check-ignore matches pathname *bytes*, so a deny entry written NFC ("é" as U+00E9) does not
// match a tracked path spelled NFD ("e" + U+0301). They are the same visible name and
// different byte strings. On its own that at least surfaces the entry in unmatchedDenyPaths.
//
// The shape with no signal at all is a repo holding *both* spellings of the same visible
// directory — ordinary when contributors are on mixed platforms (macOS hands NFD to the
// filesystem, Linux and Windows do not) or when files come out of an archive. The NFC sibling
// satisfies the deny entry, so the entry is booked as matched, unmatchedDenyPaths comes back
// empty, and the NFD file ships in silence.
//
// The fold has to happen on what check-ignore *arbitrates over*, not on the answers it gives
// back. deny_paths entries are gitignore patterns, so the leaked file usually shares no
// basename with the denied one — `crédentials/**` denies `crédentials/a.pem` and leaves
// `crédentials/b.pem` (NFD) behind, and comparing those two paths' NFC forms to each other
// never connects them. Offering check-ignore the NFC spelling as well lets the pattern itself
// do the matching, which is the whole reason deny_paths goes through git's ignore engine
// instead of reimplementing globs.
//
// So each tracked path is offered under its own bytes and, when it differs, under its NFC
// form as well. byPathname maps every spelling check-ignore might report back to the real
// tracked path(s) it stands for, so a match on an alias deletes the file that actually exists,
// byte-exact — the alias itself is never treated as a path. This is purely additive: nothing
// that was denied before stops being denied, and the extra hits go in the over-deletion
// direction the rest of this file takes (see cloneIgnoreCase).
//
// One consequence worth naming: a pathname that is not valid UTF-8 decodes to U+FFFD, so two
// such names can share an alias and a denied one can sweep in its neighbour. That deletes one
// file too many, which is the safe side of this boundary.
export function normalisationAliases(trackedRaw) {
  const nul = Buffer.from([0]);
  const lines = [];
  const byPathname = new Map();
  const add = (key, path) => {
    const existing = byPathname.get(key);
    if (!existing) byPathname.set(key, [path]);
    else if (!existing.some((p) => Buffer.compare(p, path) === 0)) existing.push(path);
  };
  for (const path of splitNulBuffer(trackedRaw)) {
    if (path.length === 0) continue;
    lines.push(path, nul);
    add(path.toString('hex'), path);
    const nfc = Buffer.from(path.toString('utf8').normalize('NFC'), 'utf8');
    if (Buffer.compare(nfc, path) === 0) continue;
    lines.push(nfc, nul);
    add(nfc.toString('hex'), path);
  }
  return { stdin: Buffer.concat(lines), byPathname };
}

// Maps check-ignore's reported pathnames back onto real tracked paths, byte-exact. A pathname
// with no entry in byPathname is passed through unchanged so this stays a no-op for every
// caller and every repo where no alias was ever offered. Deduplicated, because a path can be
// reported under both its own spelling and an alias.
export function resolveDeniedPaths(denied, byPathname) {
  const out = [];
  const seen = new Set();
  for (const pathname of denied) {
    for (const path of byPathname.get(pathname.toString('hex')) ?? [pathname]) {
      const key = path.toString('hex');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(path);
    }
  }
  return out;
}

// Joins a directory (a plain string this module controls) with a relative path that may
// hold bytes which are not valid UTF-8, without ever routing that relative path through a
// string codec. node:path's `join` is string-only, so this concatenates Buffers instead.
function joinBuffer(dir, rel) {
  const relBuf = Buffer.isBuffer(rel) ? rel : Buffer.from(rel);
  return Buffer.concat([Buffer.from(dir), Buffer.from('/'), relBuf]);
}

// Byte-exact parent of a relative path, mirroring node:path's dirname without ever routing
// the (possibly not-valid-UTF-8) bytes through a string codec — same reasoning as
// joinBuffer above. Returns null once `rel` has no more "/" in it, i.e. it names something
// directly under the workspace root: there is no denied-tree directory left to remove.
function bufferParentRel(rel) {
  const idx = rel.lastIndexOf(0x2f); // '/'
  return idx === -1 ? null : rel.subarray(0, idx);
}

// Removing a denied FILE (see the rmSync loop in createWorkspace) leaves the directories
// that held it behind — git never tracks an empty directory, so they are absent from the
// commit, but they are still on disk, right where the vendor CLI runs, disclosing the shape
// of the secret tree (`credentials/prod/`, `credentials/staging/`) even once its content is
// gone. Walk from the deleted file's parent upward, removing each directory that the
// deletion left empty, and stop climbing the moment a directory still has something in it
// — nothing above an occupied directory could have been emptied by this file's removal.
//
// Because git does not track empty directories, a fresh orphan-branch working tree can only
// ever contain a directory that holds at least one (denied or undenied) tracked file. So an
// empty directory found here, after the denied files above it are gone, was made empty by
// that removal — never a directory that was "supposed" to stay empty for some other reason.
function removeEmptyAncestors(dir, deniedRel) {
  let relDir = bufferParentRel(deniedRel);
  while (relDir !== null) {
    const absDir = joinBuffer(dir, relDir);
    try {
      if (readdirSync(absDir).length > 0) break; // still holds something — stop climbing
      rmdirSync(absDir);
    } catch (err) {
      // ENOENT: another denied file under the same directory already removed it on its
      // way up. Anything else is a real filesystem error and must propagate.
      if (err.code === 'ENOENT') break;
      throw err;
    }
    relDir = bufferParentRel(relDir);
  }
}

// Exported and unit-tested white-box, same reasoning as cloneArgs below: the
// core.ignorecase divergence this function guards against cannot be forced on this
// machine without a second, deliberately-differently-cased filesystem (see the test).
// Calling this directly on a fabricated clone dir instead lets the test force the clone's
// core.ignorecase to each value and assert that value — not tmpdir's — governs.
export function deniedFiles(dir, denyPaths) {
  // Through gitCapture, not execFileSync: this list is what gets offered to check-ignore, so
  // a tracked path that falls off the end of a truncated buffer is never arbitrated and so
  // can never be denied. execFileSync threw on overflow rather than truncating, so this end
  // failed closed — but it failed closed at 1 MiB, which is a repo of only ~12k files.
  const tracked = gitCapture('git ls-files (tracked-file scan)', ['-C', dir, 'ls-files', '-z']);
  const trackedCount = tracked.length === 0
    ? 0
    : tracked.toString().split('\0').filter(Boolean).length;
  if (trackedCount === 0) return { denied: [], trackedCount, matchedDenyPaths: new Set() };
  return { ...arbitrateDenyPaths(tracked, denyPaths, cloneIgnoreCase(dir)), trackedCount };
}

// The deny_paths arbitration itself, over a NUL-separated list of tracked paths. Split out of
// deniedFiles so src/cloud.js can run the same check over the file list of a commit the
// cloud will clone, which has no local checkout to ls-files. `ignoreCase` is the filesystem
// the paths will land on: the clone's own core.ignorecase locally, false for a cloud container.
export function arbitrateDenyPaths(tracked, denyPaths, ignoreCase) {
  if (tracked.length === 0) return { denied: [], matchedDenyPaths: new Set() };
  const { stdin, byPathname } = normalisationAliases(tracked);

  const scratch = mkdtempSync(join(tmpdir(), 'agent-team-denyscratch-'));
  try {
    execFileSync('git', ['init', '-q', scratch], { stdio: 'pipe' });
    // Truncating write: this also means a global init.templateDir that seeds a fresh
    // repo's info/exclude cannot leak an extra pattern in here.
    writeFileSync(join(scratch, '.git', 'info', 'exclude'), `${denyPaths.join('\n')}\n`);

    // core.excludesFile=/dev/null is required, not decoration: without it, a user's
    // global excludes file (set via $HOME/.config/git/ignore or GIT_CONFIG_GLOBAL) is
    // still consulted by check-ignore in the scratch dir and can report matches sourced
    // from it — deleting files deny_paths never named.
    //
    // core.ignorecase=<clone's value> is equally load-bearing: without it the scratch dir
    // auto-detects case sensitivity from whatever filesystem os.tmpdir() lands on, which
    // has no relationship to the clone's filesystem — see cloneIgnoreCase above.
    //
    // This is the call that shipped denied files. It ran through a bare `spawnSync` whose
    // result object was never inspected, so a stdout over `maxBuffer` came back silently
    // truncated (see gitCapture) and every match past the cut was lost. gitCapture writes
    // the stream to a file instead of a pipe, so there is no ceiling to cross, and checks
    // `error`/`signal`/`status` so a failure throws instead of returning a partial answer.
    // exit 1 means nothing matched, which is not an error.
    //
    // The captured stream stays a Buffer: decoding it first (the older
    // `matched.stdout.toString()`) uses the lossy default 'utf8' codec, which mangles a
    // pathname that isn't valid UTF-8. Parsing the Buffer directly keeps every pathname
    // byte-exact through to the rmSync call below.
    const matched = gitCapture('git check-ignore (deny_paths arbitration)',
      ['-C', scratch,
        '-c', 'core.excludesFile=/dev/null',
        '-c', `core.ignorecase=${ignoreCase}`,
        'check-ignore', '--no-index', '-v', '-z', '--stdin'],
      { input: stdin, okStatus: [0, 1] });
    const { denied, matchedDenyPaths } = parseCheckIgnoreOutput(matched);
    return { denied: resolveDeniedPaths(denied, byPathname), matchedDenyPaths };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function otherBranches(dir, keep) {
  return git(dir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/')
    .split('\n')
    .map((s) => s.trim())
    .filter((b) => b && b !== keep);
}

// Exported and unit-tested white-box, same reasoning as parseCheckIgnoreOutput: a tracked
// path holding bytes that are not valid UTF-8 is ordinary on Linux but cannot be created on
// this machine, so the parser is driven directly on fabricated Buffers instead.
//
// dropSymlinks and dropSubmodules both used to end their `ls-files --stage -z` read in
// `.toString()` — the same lossy default 'utf8' decode already fixed in deniedFiles, left in
// place in the two functions that run right after it. A symlink or gitlink whose name decodes
// to something else is then never actually removed: `rmSync(..., { force: true })` swallows
// the ENOENT and `git rm --cached --ignore-unmatch` no-ops, so the entry survives into the
// commit while droppedSymlinks reports the mangled name as dropped — the signal lies.
//
// The record format is "<mode> <sha> <stage>\t<path>", not check-ignore's NUL-separated quad,
// so the tab that ends the header is located by byte index. The header is git-internal and
// ASCII-safe, so decoding it is fine; the path is the field that isn't guaranteed to be valid
// UTF-8 and the one that goes on to build a filesystem path, so it stays raw bytes.
export function parseLsFilesStage(raw) {
  // Same guarantee as parseCheckIgnoreOutput: every record is NUL-terminated, so a stream not
  // ending on a NUL was cut short — and a half-read record's real path is unknowable, which
  // would silently leave a symlink or submodule in place.
  if (raw.length > 0 && raw[raw.length - 1] !== 0) {
    throw new Error(
      'workspace: git ls-files --stage output ends mid-record (no trailing NUL) — the stream ' +
      'was truncated, so an unknown number of tracked entries is missing from it'
    );
  }
  const entries = [];
  for (const record of splitNulBuffer(raw)) {
    if (record.length === 0) continue;
    const tab = record.indexOf(0x09);
    if (tab === -1) {
      throw new Error(
        'workspace: malformed git ls-files --stage record with no tab separating ' +
        '"<mode> <sha> <stage>" from the path'
      );
    }
    entries.push({
      mode: record.subarray(0, tab).toString('utf8').split(' ')[0],
      path: record.subarray(tab + 1)
    });
  }
  return entries;
}

// `git rm` takes its pathspec as an argv element, and argv elements are strings — routing a
// path that is not valid UTF-8 back through argv would undo the byte-exact parse above.
// --pathspec-from-file=- with --pathspec-file-nul feeds it over stdin as bytes instead
// (git 2.25+), so the index entry removed is exactly the one ls-files reported.
function gitRmCached(dir, relPath, { recursive = false } = {}) {
  const args = ['-C', dir, 'rm', '-q', '-f', '--cached', '--ignore-unmatch'];
  if (recursive) args.push('-r');
  args.push('--pathspec-from-file=-', '--pathspec-file-nul');
  gitCapture('git rm --cached', args, {
    input: Buffer.concat([Buffer.isBuffer(relPath) ? relPath : Buffer.from(relPath), Buffer.from([0])])
  });
}

// Submodules are a hole in deny_paths: deniedFiles only ever inspects the superproject's
// `git ls-files`, so a denied path living inside a submodule is invisible to it, and
// .gitmodules survives the clone with real URLs — `git submodule update --init` can
// re-fetch content deny_paths tried to exclude. Drop both by default. A member that
// genuinely needs submodule content is a feature request, not something granted here.
function dropSubmodules(dir) {
  // Through gitCapture for the same reason as deniedFiles' ls-files: `--stage` adds ~51 bytes
  // of mode/sha/stage to every entry, so this is the stream that crosses the 1 MiB pipe bound
  // first — at roughly 12,900 tracked files at 30-character paths. execFileSync threw there,
  // so it failed closed, but it failed closed on an ordinary app repo and said only ENOBUFS.
  const staged = gitCapture('git ls-files --stage (submodule scan)',
    ['-C', dir, 'ls-files', '--stage', '-z']);
  const gitlinks = parseLsFilesStage(staged)
    .filter((entry) => entry.mode === '160000')
    .map((entry) => entry.path);
  for (const rel of gitlinks) {
    // `rel` is a raw Buffer, so the path is built by concatenating Buffers rather than through
    // the string-only path.join — same reasoning as the denied-file removal in createWorkspace.
    rmSync(joinBuffer(dir, rel), { recursive: true, force: true });
    gitRmCached(dir, rel, { recursive: true });
  }
  rmSync(join(dir, '.gitmodules'), { force: true });
  gitRmCached(dir, '.gitmodules');
}

// A symlink is a hole in deny_paths for the same reason a submodule is: deniedFiles
// matches a tracked path's own *name* against the deny patterns and never looks at what
// the entry actually resolves to, so a name-based boundary cannot bound it. Two distinct
// confirmed shapes: (1) a symlink whose name deny_paths never mentions can point anywhere
// the process can read — an arbitrary-file-read primitive with no name for deny_paths to
// ever catch, and no warning, since unmatchedDenyPaths only reports entries that were
// *expected* to match something; (2) a symlink whose name IS a deny_paths entry can still
// survive: a trailing-slash directory-only pattern (`credentials/`) does not match a
// symlink entry, because git's directory-only glob semantics require the entry to actually
// be a directory in the tracked tree, which a symlink is not. Resolving targets and
// matching the resolved path is racy and still misses shape (1), whose target is not named
// in deny_paths at all; dropping only symlinks that escape the workspace root closes (1)
// but not (2). Drop every tracked symlink, unconditionally — same policy as
// dropSubmodules, and for the same reason: a member that genuinely needs one is a feature
// request, not something granted here.
function dropSymlinks(dir) {
  const staged = gitCapture('git ls-files --stage (symlink scan)',
    ['-C', dir, 'ls-files', '--stage', '-z']);
  const links = parseLsFilesStage(staged)
    .filter((entry) => entry.mode === '120000')
    .map((entry) => entry.path);
  for (const rel of links) {
    // rmSync on a symlink path removes the link itself, never what it points to — even
    // when the link targets a directory (fs never follows the symlink to decide what to
    // remove), so this cannot reach outside the workspace clone.
    rmSync(joinBuffer(dir, rel), { force: true });
    gitRmCached(dir, rel);
  }
  // The deletions above used the raw bytes; this is the operator-facing report, so it decodes.
  // A name that is not valid UTF-8 renders with U+FFFD here — but the link it names is now
  // genuinely gone, which is what the report previously got wrong.
  return links.map((rel) => rel.toString('utf8'));
}

// Where workspaces live. AGENT_TEAM_WORKSPACE_ROOT overrides for tests and for anyone who
// wants workspaces somewhere specific; XDG_CACHE_HOME and ~/.cache are the ordinary
// fallbacks. A stable cache location (not os.tmpdir()) matters because a workspace kept
// after a failed adapter run is evidence the user inspects later, and tmpdir gets reaped.
export function cacheRoot() {
  return process.env.AGENT_TEAM_WORKSPACE_ROOT || process.env.XDG_CACHE_HOME
    || join(homedir(), '.cache');
}

// A short, stable key per repo so two different projects' workspaces never collide once
// workspaces move out of the repository they protect and into a shared cache directory.
function repoKey(repoRoot) {
  return createHash('sha256').update(resolve(repoRoot)).digest('hex').slice(0, 12);
}

// One JSON line per top-level dispatch, read by `agent-team report`. It sits beside the
// workspaces, outside the repo, for the same reason they do. It is keyed by the repository,
// not the checkout: the shared git dir is the same from a subdirectory and from every
// worktree, so delegations started in a desktop-app worktree show up in a report run from
// the main checkout.
// The main checkout of the repository holding projectDir: the same directory for a
// subdirectory and for every linked worktree. Null outside a git repository.
export function mainCheckoutRoot(projectDir) {
  const common = spawnSync('git', ['-C', resolve(projectDir), 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  return common.status === 0 && common.stdout.trim() ? dirname(common.stdout.trim()) : null;
}

export function runLogPath(projectDir) {
  const key = mainCheckoutRoot(projectDir) ?? resolve(projectDir);
  return join(cacheRoot(), 'agent-team', 'runs', `${repoKey(key)}.jsonl`);
}

// Workspaces must not live inside the repository they are protecting. The brief hands a
// member its cwd and relative deny_paths, and only adapters/claude passes repoRoot on (as
// REFLECT_ROOT, from source_root) — nesting the workspace inside the repo made repoRoot
// trivially derivable as `../../..` (or reachable with a bare `cat ../../../<secret>`), and
// let a stray `git add -A` in the real repo sweep up an entire workspace. This only keeps the
// workspace path from disclosing where the repo is; it does not stop a CLI that already
// knows repoRoot from reading it directly.
function workspacePath(repoRoot, member, id) {
  return join(cacheRoot(), 'agent-team', 'workspaces', repoKey(repoRoot), `${member}-${id}`);
}

// Exported and unit-tested white-box: dropping either flag still produces a clone that
// looks fine to every black-box test in this file, but silently loses the isolation
// property it exists for.
//
// file:// forces the transport path: no hardlinked objects and no
// objects/info/alternates pointing back at the parent repository.
// --depth 1 keeps history out of the clone — without it the clone carries the whole
// history, including any commit deny_paths ever removed a secret from.
export function cloneArgs(repoRoot, dir) {
  return [
    'clone', '-q', '--depth', '1', '--single-branch', '--no-hardlinks',
    `file://${repoRoot}`, dir
  ];
}

export function createWorkspace(repoRoot, member, denyPaths, isolation) {
  const id = randomBytes(3).toString('hex');

  if (isolation === 'none') {
    return {
      dir: mkdtempSync(join(tmpdir(), `agent-team-${member}-`)),
      branch: null, id, kind: 'none'
    };
  }

  const dir = workspacePath(repoRoot, member, id);
  const branch = `agent-team/${member}-${id}`;
  mkdirSync(dirname(dir), { recursive: true });

  // Where the filesystem can clone files, the filtered tree is built once per (commit,
  // deny_paths) and each member gets a copy-on-write clone of it (see the snapshot section
  // below). Anywhere else, or if the copy fails, the workspace is built from scratch.
  const snapshot = snapshotsEnabled() ? findOrBuildSnapshot(repoRoot, member, denyPaths) : null;
  if (snapshot && cloneSnapshot(snapshot, dir, member, branch)) {
    const { unmatchedDenyPaths, droppedSymlinks } = snapshot;
    return { dir, branch, id, kind: isolation, unmatchedDenyPaths, droppedSymlinks };
  }
  const { unmatchedDenyPaths, droppedSymlinks } =
    buildFiltered(repoRoot, dir, member, denyPaths, branch, workspaceCommitSubject(member));
  return { dir, branch, id, kind: isolation, unmatchedDenyPaths, droppedSymlinks };
}

// Clones repoRoot's HEAD into dir and filters it: denied files, submodules and symlinks
// removed, committed as a parentless commit with the given subject on the given branch, and
// the cloned commit's objects pruned. Returns the commit the clone checked out. With no
// subject (a snapshot), the filtered tree is held by SNAPSHOT_TREE_REF instead of a commit.
function buildFiltered(repoRoot, dir, member, denyPaths, branch, subject) {
  // Everything past this point can throw (including the clone itself, and the
  // every-file-denied guard right below). A partial build is an unredacted clone of the
  // repo, not evidence worth keeping — remove it before propagating the failure so
  // nothing readable is left behind. The clone used to sit above this block, which meant
  // a clone interrupted partway (disk full, a signal, a network hiccup on a large repo)
  // left exactly what this block exists to prevent: a partial, unfiltered clone, with no
  // removal and no warning.
  let unmatchedDenyPaths;
  let droppedSymlinks;
  let sha;
  try {
    execFileSync('git', cloneArgs(repoRoot, dir), { stdio: 'pipe' });

    git(dir, 'config', 'user.email', 'agent-team@localhost');
    git(dir, 'config', 'user.name', 'agent-team');
    git(dir, 'config', 'commit.gpgsign', 'false');

    // An unborn branch (a repo with zero commits) clones without error, but everything past
    // this point assumes a HEAD: the later orphan commit has no parent-less special case for
    // "there was never a commit to begin with" and fails with a raw
    // `Command failed: git -C … commit -q -m workspace: qa`, several steps downstream of the
    // real cause. Fail here instead, the same way the every-file-denied guard below fails
    // clearly on its own similar path.
    try {
      execFileSync('git', ['-C', dir, 'rev-parse', '--verify', '-q', 'HEAD'], { stdio: 'pipe' });
    } catch {
      throw new Error(
        `workspace for member "${member}": "${repoRoot}" has no commits yet — there is ` +
        `nothing to clone into a workspace`
      );
    }
    sha = git(dir, 'rev-parse', 'HEAD').trim();

    const { denied, trackedCount, matchedDenyPaths } = deniedFiles(dir, denyPaths);
    if (trackedCount > 0 && denied.length === trackedCount) {
      throw new Error(
        `workspace for member "${member}": deny_paths excluded every tracked file ` +
        `(${trackedCount} of ${trackedCount}) — nothing left to commit`
      );
    }
    for (const rel of denied) {
      // `rel` is a raw Buffer (see parseCheckIgnoreOutput) — path.join is string-only and
      // would force a lossy decode right back in here, so the path is built by
      // concatenating Buffers instead. rmSync accepts a Buffer path directly.
      rmSync(joinBuffer(dir, rel), { force: true });
      // The file is gone; the directories that held it are not, until this removes the
      // ones the deletion left empty (see removeEmptyAncestors above).
      removeEmptyAncestors(dir, rel);
    }
    // A config's deny_paths commonly outlives the specific repo it's used on (the same
    // config is reused across projects); an entry matching nothing here is expected, not
    // an error. Report it on the workspace instead of throwing.
    unmatchedDenyPaths = denyPaths.filter((p) => !matchedDenyPaths.has(p));

    dropSubmodules(dir);
    droppedSymlinks = dropSymlinks(dir);

    // The orphan commit is what does the work. A plain `git rm` commit leaves the
    // secret readable at HEAD~1; an orphan root commit makes the cloned commit
    // unreachable so gc can prune its blobs.
    git(dir, 'checkout', '-q', '--orphan', branch);
    git(dir, 'add', '-A');
    if (subject) git(dir, 'commit', '-q', '-m', subject);
    else git(dir, 'update-ref', SNAPSHOT_TREE_REF, git(dir, 'write-tree').trim());
    for (const stale of otherBranches(dir, branch)) git(dir, 'branch', '-q', '-D', stale);
    git(dir, 'remote', 'remove', 'origin');
    // `remote remove` deletes the origin remote's config but leaves refs/remotes/origin/HEAD
    // behind as a symref with nothing to point at (git never wrote it as a real ref,
    // just a pointer into a remote that no longer exists) — reflog expire and gc both
    // leave it alone, and `git fsck --full` reports it as an invalid sha1 pointer.
    rmSync(join(dir, '.git', 'refs', 'remotes'), { recursive: true, force: true });
    rmSync(join(dir, '.git', 'logs', 'refs', 'remotes'), { recursive: true, force: true });
    git(dir, 'reflog', 'expire', '--expire=now', '--all');
    git(dir, 'gc', '-q', '--prune=now');
  } catch (err) {
    // force: true only suppresses ENOENT — a real removal failure (a read-only parent,
    // an immutable file) throws here too. That must never replace the original error:
    // losing "deny_paths excluded every tracked file" behind an unrelated ENOTEMPTY
    // would leave the operator with no idea what actually went wrong. Swallow the
    // cleanup failure, but not silently — a leftover directory is an unredacted clone,
    // and silence about it is worse than the extra noise.
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (cleanupErr) {
      console.warn(
        `agent-team: could not remove workspace directory "${dir}" after a build failure ` +
        `(${cleanupErr.message}) — remove it manually`
      );
    }
    throw err;
  }

  return { sha, unmatchedDenyPaths, droppedSymlinks };
}

// Snapshots. Every workspace of the same commit with the same deny_paths holds the same
// filtered tree, so it is built once into .snapshots/<sha>-<denyKey>/tree and each member gets
// a copy-on-write clone of it (clonefile on APFS, a reflink on btrfs or XFS). Files no member
// changes then share disk blocks: cloning a 2.9 GB workspace this way used 33 MB. A clone is an
// independent copy, not a link, so a workspace still shares nothing with the unfiltered repo
// (the property cloneArgs exists for); it shares blocks only with a tree that went through
// the same filtering. Keyed by commit, not repoKey: a run on a chosen base builds from a
// temporary worktree, and the same commit and deny set filter to the same tree from any
// checkout.
//
// Bump SNAPSHOT_FORMAT whenever buildFiltered's filtering changes, so a snapshot built under
// the old rules is never reused under the new ones.
const SNAPSHOT_FORMAT = 1;
// A snapshot holds its filtered tree by this ref rather than by a commit, so a workspace
// cloned from it carries no extra commit: its only commit is the member's root.
const SNAPSHOT_TREE_REF = 'refs/agent-team/snapshot-tree';
// A snapshot nobody has cloned for this long is removed. It holds no work, so removing one
// too early only costs a rebuild.
const SNAPSHOT_MAX_IDLE_MS = 24 * 60 * 60 * 1000;

export function snapshotRoot() {
  return join(cacheRoot(), 'agent-team', 'workspaces', '.snapshots');
}

// AGENT_TEAM_WORKSPACE_SNAPSHOTS=off builds every workspace from scratch; =on uses snapshots
// even where cloning isn't detected (each clone is then a full copy).
function snapshotsEnabled() {
  const mode = process.env.AGENT_TEAM_WORKSPACE_SNAPSHOTS;
  if (mode === 'off') return false;
  if (mode === 'on') return true;
  return canClone();
}

// Neither `cp -c` (macOS) nor `cp --reflink=auto` (Linux) fails where the filesystem can't
// clone: both quietly make a full copy, and a snapshot would then cost an extra copy instead
// of saving one. So the filesystem is probed once per process. `cp --reflink=always` does fail,
// so Linux answers directly; macOS has no such flag, so the probe clones a 32 MB file and
// checks that free space barely moved.
const cloneProbes = new Map();
function canClone() {
  const root = snapshotRoot();
  if (cloneProbes.has(root)) return cloneProbes.get(root);
  let ok = false;
  let probe;
  try {
    mkdirSync(root, { recursive: true });
    probe = mkdtempSync(join(root, '.probe-'));
    const a = join(probe, 'a');
    if (process.platform === 'linux') {
      writeFileSync(a, 'probe');
      ok = spawnSync('cp', ['--reflink=always', a, join(probe, 'b')]).status === 0;
    } else if (process.platform === 'darwin') {
      const size = 32 << 20;
      writeFileSync(a, Buffer.alloc(size, 1));
      spawnSync('sync');
      const free = () => { const s = statfsSync(probe); return s.bavail * s.bsize; };
      const before = free();
      ok = spawnSync('cp', ['-c', a, join(probe, 'b')]).status === 0;
      spawnSync('sync');
      ok = ok && before - free() < size / 2;
    }
  } catch {
    ok = false;
  } finally {
    if (probe) rmSync(probe, { recursive: true, force: true });
  }
  cloneProbes.set(root, ok);
  return ok;
}

function denyKey(denyPaths) {
  return createHash('sha256')
    .update(JSON.stringify([SNAPSHOT_FORMAT, [...denyPaths].sort()]))
    .digest('hex').slice(0, 16);
}

// A snapshot directory exists only once it is complete (it is renamed into place), so a
// readable meta.json means a usable tree. Reading one marks it used for pruneSnapshots.
function readSnapshot(dir) {
  let meta;
  try {
    meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
  } catch {
    return null;
  }
  const now = new Date();
  try { utimesSync(dir, now, now); } catch { /* pruned meanwhile; the clone falls back */ }
  return { tree: join(dir, 'tree'), ...meta };
}

// git repack (including the `gc --auto` a member's git may run) rewrites every pack without a
// .keep file into new blocks, which would quietly undo the sharing.
function keepPacks(tree) {
  const packs = join(tree, '.git', 'objects', 'pack');
  for (const name of readdirSync(packs)) {
    if (name.endsWith('.pack')) writeFileSync(join(packs, name.replace(/\.pack$/, '.keep')), '');
  }
}

function findOrBuildSnapshot(repoRoot, member, denyPaths) {
  const head = spawnSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '-q', 'HEAD'], { encoding: 'utf8' });
  // No commits yet: the full build reports that clearly.
  if (head.status !== 0) return null;
  const root = snapshotRoot();
  mkdirSync(root, { recursive: true });
  pruneSnapshots();
  const deny = denyKey(denyPaths);
  const found = readSnapshot(join(root, `${head.stdout.trim()}-${deny}`));
  if (found) return found;

  const tmp = mkdtempSync(join(root, '.build-'));
  let built;
  try {
    built = buildFiltered(repoRoot, join(tmp, 'tree'), member, denyPaths, 'agent-team/snapshot', null);
    keepPacks(join(tmp, 'tree'));
    const { unmatchedDenyPaths, droppedSymlinks } = built;
    writeFileSync(join(tmp, 'meta.json'), JSON.stringify({ unmatchedDenyPaths, droppedSymlinks }));
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  // Keyed by the commit the clone checked out, which differs from the HEAD read above if a
  // commit landed in between.
  const dir = join(root, `${built.sha}-${deny}`);
  try {
    renameSync(tmp, dir);
  } catch {
    // Another member built the same snapshot first; use theirs.
    rmSync(tmp, { recursive: true, force: true });
  }
  return readSnapshot(dir);
}

// Clones the snapshot into dir and makes it this member's: the member's root commit over the
// snapshot's tree, on its own branch. commit-tree leaves the index (already that tree) alone,
// and there is no gc, since a gc would rewrite the shared pack into new blocks. Returns
// false, with nothing left at dir, if any step fails.
function cloneSnapshot(snapshot, dir, member, branch) {
  try {
    const args = process.platform === 'darwin' ? ['-a', '-c'] : ['-a', '--reflink=auto'];
    execFileSync('cp', [...args, snapshot.tree, dir], { stdio: 'pipe' });
    // Every cloned file has a new inode and ctime, so the index's stat data no longer matches
    // and the member's first `git status` would rehash the whole tree (3.4 s on a 1.3 GB
    // Android repo). Refreshing here moves that cost into the build. A non-zero exit means
    // some entry differs, which the member's own git will report; it is not a failure here.
    spawnSync('git', ['-C', dir, 'update-index', '-q', '--refresh'], { stdio: 'ignore' });
    git(dir, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`);
    const commit = git(dir, 'commit-tree', SNAPSHOT_TREE_REF, '-m', workspaceCommitSubject(member)).trim();
    git(dir, 'update-ref', 'HEAD', commit);
    git(dir, 'update-ref', '-d', SNAPSHOT_TREE_REF);
    git(dir, 'reflog', 'expire', '--expire=now', '--all');
    return true;
  } catch (err) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* reported below */ }
    console.warn(`agent-team: cloning the workspace snapshot failed (${err.message.split('\n')[0]}); building from scratch`);
    return false;
  }
}

// Removes snapshots nobody has cloned for maxIdleMs, and build or probe directories a crashed
// process left behind. Workspaces never depend on a snapshot, so this can't break one.
export function pruneSnapshots({ now = Date.now(), maxIdleMs = SNAPSHOT_MAX_IDLE_MS } = {}) {
  const root = snapshotRoot();
  let names;
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const removed = [];
  for (const name of names) {
    const path = join(root, name);
    try {
      if (now - statSync(path).mtimeMs < maxIdleMs) continue;
      rmSync(path, { recursive: true, force: true });
      removed.push(path);
    } catch { /* gone already, or not removable now; try again next time */ }
  }
  return removed;
}

export function pruneWorkspace(workspace) {
  rmSync(workspace.dir, { recursive: true, force: true });
}
