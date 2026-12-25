const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { mkTmpConfig, runNode } = require('./helpers');

const LIB = path.join(__dirname, '..', 'delegate-lib.js');

function freshLib(dir) {
  process.env.CLAUDE_CONFIG_DIR = dir;
  delete require.cache[require.resolve(LIB)];
  return require(LIB);
}

test('paths follow CLAUDE_CONFIG_DIR', () => {
  const dir = mkTmpConfig();
  const lib = freshLib(dir);
  assert.strictEqual(lib.configDir(), dir);
  assert.strictEqual(lib.logPath(), path.join(dir, 'delegation-log.jsonl'));
  assert.strictEqual(lib.statePath('a/b c'), path.join(dir, 'delegate', 'state', 'a_b_c.json'));
});

test('readConfig falls back to defaults and merges a partial file', () => {
  const dir = mkTmpConfig();
  const lib = freshLib(dir);
  assert.deepStrictEqual(lib.readConfig(), { guardMode: 'warn', backstop: false, initialAllowance: 4, allowanceStep: 3, gitGuard: true });
  fs.mkdirSync(path.join(dir, 'delegate'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'delegate', 'config.json'), '{"guardMode":"deny"}');
  assert.strictEqual(lib.readConfig().guardMode, 'deny');
  assert.strictEqual(lib.readConfig().allowanceStep, 3);
});

test('configError is null for a missing or valid config and names the fault in a broken one', () => {
  const dir = mkTmpConfig();
  const lib = freshLib(dir);
  assert.strictEqual(lib.configError(), null);
  fs.mkdirSync(path.join(dir, 'delegate'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'delegate', 'config.json'), '{"guardMode":"deny"}');
  assert.strictEqual(lib.configError(), null);
  fs.writeFileSync(path.join(dir, 'delegate', 'config.json'), '{"guardMode":"deny","backstop":true,}');
  assert.match(lib.configError(), /JSON/);
  assert.strictEqual(lib.readConfig().guardMode, 'warn');
});

test('isOff follows the kill-switch file', () => {
  const dir = mkTmpConfig();
  const lib = freshLib(dir);
  assert.strictEqual(lib.isOff(), false);
  fs.mkdirSync(path.join(dir, 'delegate'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'delegate', 'off'), '');
  assert.strictEqual(lib.isOff(), true);
});

test('originOf reads the delegate tag only at the start', () => {
  const lib = freshLib(mkTmpConfig());
  assert.strictEqual(lib.originOf('[delegate:a11y-batch] impl T1'), 'delegate:a11y-batch');
  assert.strictEqual(lib.originOf('impl [delegate:x]'), 'unrouted');
  assert.strictEqual(lib.originOf(undefined), 'unrouted');
});

test('projectSlug strips credentials and normalises remotes', () => {
  const lib = freshLib(mkTmpConfig());
  const repo = mkTmpConfig();
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://x-access-token:SECRET@github.com/example-org/example-repo.git']);
  assert.strictEqual(lib.projectSlug(repo), 'github.com-example-org-example-repo');
  execFileSync('git', ['-C', repo, 'remote', 'set-url', 'origin', 'git@github.com:acme/castrol-gogoro.git']);
  assert.strictEqual(lib.projectSlug(repo), 'github.com-acme-castrol-gogoro');
  const plain = mkTmpConfig();
  assert.strictEqual(lib.projectSlug(plain), 'path' + plain.replace(/[^A-Za-z0-9._]+/g, '-'));
});

test('withLock waits for a held lock and gives up when it stays held', () => {
  const dir = mkTmpConfig();
  const lib = freshLib(dir);
  const file = path.join(dir, 'x.json');
  fs.writeFileSync(`${file}.lock`, '');
  assert.throws(() => lib.withLock(file, () => 1, { waitMs: 20, delayMs: 5 }), /lock busy/);
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(`${file}.lock`, old, old);
  assert.strictEqual(lib.withLock(file, () => 42, { waitMs: 20, delayMs: 5 }), 42);
  assert.strictEqual(fs.existsSync(`${file}.lock`), false);
});

test('withLock gives up by elapsed time, however slow each attempt is', () => {
  const dir = mkTmpConfig();
  const lib = freshLib(dir);
  const file = path.join(dir, 'x.json');
  fs.writeFileSync(`${file}.lock`, '');
  // The test's own clock, moved only by the sleeps, makes each attempt 70 ms slow on any machine.
  const { now } = Date;
  const { wait } = Atomics;
  let clock = now();
  let reads = 0;
  const sleeps = [];
  Date.now = () => {
    reads += 1;
    if (reads > 100) throw new Error('withLock read the clock 100 times without giving up');
    return clock;
  };
  Atomics.wait = (array, index, value, ms) => {
    sleeps.push(ms);
    clock += ms + 70;
    return 'timed-out';
  };
  try {
    assert.throws(() => lib.withLock(file, () => 1, { waitMs: 100, delayMs: 20 }), /lock busy/);
  } finally {
    Date.now = now;
    Atomics.wait = wait;
  }
  assert.deepStrictEqual(sleeps, [20, 10]);
});

test('withLock outlasts a holder that keeps the lock for 1.5 s', () => {
  const dir = mkTmpConfig();
  const lib = freshLib(dir);
  const file = path.join(dir, 'x.json');
  const lock = JSON.stringify(`${file}.lock`);
  const holder = spawn(process.execPath, ['-e', `const fs = require('fs'); fs.writeFileSync(${lock}, ''); setTimeout(() => fs.rmSync(${lock}), 1500)`]);
  try {
    // The holder takes the lock itself, so its start-up time on a loaded machine is not part of the wait.
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 1000 && !fs.existsSync(`${file}.lock`); i += 1) Atomics.wait(pause, 0, 0, 10);
    assert.ok(fs.existsSync(`${file}.lock`), 'the holder never took the lock');
    assert.strictEqual(lib.withLock(file, () => 7), 7);
  } finally {
    holder.kill();
  }
});

test('state round-trips and defaults to the initial allowance', () => {
  const dir = mkTmpConfig();
  const lib = freshLib(dir);
  const cfg = lib.readConfig();
  assert.deepStrictEqual(lib.readState('s1', cfg), { spawned: 0, allowance: 4 });
  lib.writeState('s1', { spawned: 2, allowance: 5 });
  assert.deepStrictEqual(lib.readState('s1', cfg), { spawned: 2, allowance: 5 });
});

function hookScript(dir, body) {
  const f = path.join(dir, 'h.js');
  fs.writeFileSync(f, `require(${JSON.stringify(LIB)}).runHook('t', ${body});`);
  return f;
}

test('runHook: a throwing handler exits 0, prints nothing, logs the error', () => {
  const dir = mkTmpConfig();
  const r = runNode(hookScript(dir, '() => { throw new Error("boom") }'), '{}', { CLAUDE_CONFIG_DIR: dir });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
  assert.match(fs.readFileSync(path.join(dir, 'delegate', 'hook-errors.log'), 'utf8'), /boom/);
});

test('runHook: malformed stdin exits 0 and prints nothing', () => {
  const dir = mkTmpConfig();
  const r = runNode(hookScript(dir, '() => ({ x: 1 })'), 'not json', { CLAUDE_CONFIG_DIR: dir });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
});

test('runHook: the off switch skips the handler', () => {
  const dir = mkTmpConfig();
  fs.mkdirSync(path.join(dir, 'delegate'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'delegate', 'off'), '');
  const r = runNode(hookScript(dir, '() => ({ x: 1 })'), '{}', { CLAUDE_CONFIG_DIR: dir });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
});

test('runHook: a handler result is printed as JSON', () => {
  const dir = mkTmpConfig();
  const r = runNode(hookScript(dir, '() => ({ x: 1 })'), '{}', { CLAUDE_CONFIG_DIR: dir });
  assert.deepStrictEqual(JSON.parse(r.stdout), { x: 1 });
});

test('runHook: output larger than the pipe buffer arrives whole', () => {
  const dir = mkTmpConfig();
  const r = runNode(hookScript(dir, '() => ({ x: "a".repeat(300000) })'), '{}', { CLAUDE_CONFIG_DIR: dir });
  assert.strictEqual(JSON.parse(r.stdout).x.length, 300000);
});

test('parseReviewLine reads the REVIEW line anywhere in a reply', () => {
  const lib = freshLib(mkTmpConfig());
  assert.deepStrictEqual(lib.parseReviewLine('Status: done\nREVIEW verdict=fix C=0 H=1 M=2 L=13\nreport: /r.md'), { verdict: 'fix', C: 0, H: 1, M: 2, L: 13 });
  assert.strictEqual(lib.parseReviewLine('Verdict: APPROVE. Counts: CRITICAL 0, HIGH 1'), null);
  assert.strictEqual(lib.parseReviewLine('REVIEW verdict=maybe C=0 H=0 M=0 L=0'), null);
  assert.strictEqual(lib.parseReviewLine(undefined), null);
});

test('isReviewer matches agent types that end in reviewer', () => {
  const lib = freshLib(mkTmpConfig());
  for (const t of ['code-reviewer', 'security-reviewer', 'caveman:cavecrew-reviewer']) assert.ok(lib.isReviewer(t), t);
  for (const t of ['general-purpose', 'Explore', undefined]) assert.ok(!lib.isReviewer(t), String(t));
});

test('briefPathIn finds a brief path in a prompt and expands ~', () => {
  const lib = freshLib(mkTmpConfig());
  assert.strictEqual(lib.briefPathIn('Read `/runs/p/2026-12-18-x/brief-4.md` and do it.'), '/runs/p/2026-12-18-x/brief-4.md');
  assert.strictEqual(lib.briefPathIn('Read ~/.claude/delegate/runs/p/r/brief-2.md'), path.join(require('os').homedir(), '.claude/delegate/runs/p/r/brief-2.md'));
  assert.strictEqual(lib.briefPathIn('review src/auth'), null);
  assert.strictEqual(lib.briefPathIn(undefined), null);
});

test('briefLinks reads the Reviews and Retry of lines, null when a line is absent', () => {
  const lib = freshLib(mkTmpConfig());
  assert.deepStrictEqual(lib.briefLinks('# Brief\n\n**Reviews:** brief-1, brief-3\n\n**Requirements:** x'), { reviews: [1, 3], retry_of: null });
  assert.deepStrictEqual(lib.briefLinks('**Retry of:** brief-4 (its H1 and M2)\n'), { reviews: null, retry_of: 4 });
  assert.deepStrictEqual(lib.briefLinks('**Reviews:** whole branch\n'), { reviews: [], retry_of: null });
  assert.deepStrictEqual(lib.briefLinks('**Reviews:** <review briefs only: brief-<n> names>\n**Retry of:** <fix-round briefs only: brief-<n>>\n'), { reviews: null, retry_of: null }, 'an unfilled placeholder is an absent line');
  assert.deepStrictEqual(lib.briefLinks('Fix what report-4.md lists.'), { reviews: null, retry_of: null });
});

test('a Reviews line that points at work without a brief name counts as absent, any other wording links nothing', () => {
  const lib = freshLib(mkTmpConfig());
  for (const line of ['report-1.md', 'task 2', 'Tasks 1 and 3', 'T2', 'brief 3', '1, 3', '']) assert.strictEqual(lib.briefLinks(`**Reviews:** ${line}\n`).reviews, null, line);
  for (const line of ['whole branch', 'the whole-branch diff (tasks 1-4)', 'the full branch diff', 'main...HEAD', 'PR 12', 'n/a', 'none']) assert.deepStrictEqual(lib.briefLinks(`**Reviews:** ${line}\n`).reviews, [], line);
});

test('a blank link line never reads the next line of the brief', () => {
  const lib = freshLib(mkTmpConfig());
  assert.deepStrictEqual(lib.briefLinks('**Reviews:**\n\n**Retry of:**\n\n**Requirements:** same recipe as brief-1\n'), { reviews: null, retry_of: null });
});

test('a temp config directory is removed when the process that made it exits', () => {
  const helpers = JSON.stringify(path.join(__dirname, 'helpers.js'));
  const dir = execFileSync(process.execPath, ['-e', `process.stdout.write(require(${helpers}).mkTmpConfig())`], { encoding: 'utf8' });
  assert.match(dir, /delegate-test-/);
  assert.strictEqual(fs.existsSync(dir), false);
});
