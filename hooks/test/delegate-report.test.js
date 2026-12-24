const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { mkTmpConfig, runNode } = require('./helpers');

const CLI = path.join(__dirname, '..', 'delegate-report.js');
function load(dir) {
  process.env.CLAUDE_CONFIG_DIR = dir;
  for (const m of ['../delegate-report', '../delegate-lib']) delete require.cache[require.resolve(m)];
  return require('../delegate-report');
}
const tok = (o) => ({ in: 0, out: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, ...o });

test('priceFor picks the longest matching prefix', () => {
  const r = load(mkTmpConfig());
  assert.strictEqual(r.costOf({ model: 'claude-opus-5-5', tokens: tok({ out: 1e6 }) }), 20);
  assert.strictEqual(r.costOf({ model: 'claude-opus-5', tokens: tok({ out: 1e6 }) }), 25);
  assert.strictEqual(r.costOf({ model: 'claude-haiku-4-5-20251001', tokens: tok({ out: 1e6 }) }), 5);
  assert.strictEqual(r.costOf({ model: 'claude-future-9', tokens: tok({ out: 1e6 }) }), null);
});

test('priceFor covers the older 4.x model families', () => {
  const r = load(mkTmpConfig());
  assert.strictEqual(r.costOf({ model: 'claude-opus-4-8', tokens: tok({ out: 1e6 }) }), 25);
  assert.strictEqual(r.costOf({ model: 'claude-sonnet-4-6', tokens: tok({ out: 1e6 }) }), 15);
  assert.strictEqual(r.costOf({ model: 'claude-opus-5-5', tokens: tok({ out: 1e6 }) }), 20);
  assert.strictEqual(r.costOf({ model: 'claude-opus-5', tokens: tok({ out: 1e6 }) }), 25);
});

test('priceFor prices Fable 5.2 and Sonnet 5.5 cache reads at their own rates', () => {
  const r = load(mkTmpConfig());
  assert.strictEqual(r.costOf({ model: 'claude-fable-5-2', tokens: tok({ in: 1e6, out: 1e6, cache_read: 1e6 }) }), 48.2);
  assert.strictEqual(r.costOf({ model: 'claude-fable-5-1', tokens: tok({ out: 1e6 }) }), 50);
  assert.strictEqual(r.costOf({ model: 'claude-sonnet-5-5', tokens: tok({ cache_read: 1e6 }) }), 0.1);
  assert.strictEqual(r.costOf({ model: 'claude-sonnet-5', tokens: tok({ cache_read: 1e6 }) }), 0.2);
});

test('priceFor prices Opus 5.6, Sonnet 5.6 and Fable 5 at their own rates', () => {
  const r = load(mkTmpConfig());
  const each = tok({ in: 1e6, out: 1e6, cache_read: 1e6, cache_write_5m: 1e6, cache_write_1h: 1e6 });
  assert.strictEqual(r.costOf({ model: 'claude-opus-5-6', tokens: each }).toFixed(2), '37.20');
  assert.strictEqual(r.costOf({ model: 'claude-opus-5-6[1m]', tokens: each }).toFixed(2), '37.20');
  assert.strictEqual(r.costOf({ model: 'claude-sonnet-5-6', tokens: each }).toFixed(2), '18.60');
  assert.strictEqual(r.costOf({ model: 'claude-fable-5', tokens: tok({ cache_read: 1e6 }) }), 1);
  const info = { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 };
  const recs = ['claude-opus-5-6', 'claude-sonnet-5-6'].map((model) => ({ agent_id: model, origin: 'unrouted', project: 'p', model, tokens: each }));
  assert.match(r.buildReport(recs, info), /- Priced by family fallback: none/);
});

test('report names models priced by a family fallback row', () => {
  const r = load(mkTmpConfig());
  const info = { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 };
  const rec = (model) => ({ agent_id: model, origin: 'unrouted', project: 'p', model, tokens: tok({ out: 5 }) });
  const text = r.buildReport([rec('claude-fable-5-9'), rec('claude-opus-5-5[1m]'), rec('claude-sonnet-5-5')], info);
  assert.match(text, /- Priced by family fallback: claude-fable-5-9\n/);
  assert.match(r.buildReport([rec('claude-opus-5-5')], info), /- Priced by family fallback: none/);
});

test('mergeByAgent: transcript metrics win over post_tool metrics, post_tool line first', () => {
  const r = load(mkTmpConfig());
  const merged = r.mergeByAgent([
    { agent_id: 'a1', source: 'post_tool', origin: 'delegate:b1', model: 'haiku', tokens: tok({ out: 270 }), project: 'p', ts: '2026-09-25T00:00:00Z' },
    { agent_id: 'a1', source: 'transcript', origin: null, model: 'claude-haiku-4-5-20251001', tokens: tok({ out: 358 }), reply_chars: 40, parse_error: null },
    { agent_id: 'a2', source: 'transcript', origin: null, model: 'claude-sonnet-5', tokens: tok({ out: 10 }), reply_chars: 9000 },
  ]);
  assert.strictEqual(merged.length, 2);
  const a1 = merged.find((m) => m.agent_id === 'a1');
  assert.strictEqual(a1.origin, 'delegate:b1');
  assert.strictEqual(a1.model, 'claude-haiku-4-5-20251001');
  assert.strictEqual(a1.tokens.out, 358);
  assert.strictEqual(a1.metricsFrom, 'transcript');
  assert.strictEqual(a1.reply_chars, 40);
  assert.strictEqual(merged.find((m) => m.agent_id === 'a2').origin, 'unrouted');
});

test('mergeByAgent: transcript metrics win over post_tool metrics, transcript line first', () => {
  const r = load(mkTmpConfig());
  const merged = r.mergeByAgent([
    { agent_id: 'a1', source: 'transcript', origin: null, model: 'claude-haiku-4-5-20251001', tokens: tok({ out: 358 }), reply_chars: 40, parse_error: null },
    { agent_id: 'a1', source: 'post_tool', origin: 'delegate:b1', model: 'haiku', tokens: tok({ out: 270 }), project: 'p', ts: '2026-09-25T00:00:00Z' },
  ]);
  const a1 = merged.find((m) => m.agent_id === 'a1');
  assert.strictEqual(a1.origin, 'delegate:b1');
  assert.strictEqual(a1.tokens.out, 358);
  assert.strictEqual(a1.metricsFrom, 'transcript');
});

test('mergeByAgent: post_tool metrics are used when the agent has no transcript line', () => {
  const r = load(mkTmpConfig());
  const merged = r.mergeByAgent([
    { agent_id: 'a1', source: 'post_tool', origin: 'delegate:b1', model: 'claude-haiku-4-5-20251001', tokens: tok({ out: 270 }), project: 'p', ts: '2026-09-25T00:00:00Z' },
  ]);
  const a1 = merged.find((m) => m.agent_id === 'a1');
  assert.strictEqual(a1.tokens.out, 270);
  assert.strictEqual(a1.metricsFrom, 'post_tool');
});

test('mergeByAgent takes the latest of two transcript stops for one agent, not the first', () => {
  const r = load(mkTmpConfig());
  const merged = r.mergeByAgent([
    { agent_id: 'a1', source: 'transcript', origin: null, model: 'claude-haiku-4-5-20251001', tokens: tok({ out: 100 }), reply_chars: 40, parse_error: null },
    { agent_id: 'a1', source: 'transcript', origin: null, model: 'claude-haiku-4-5-20251001', tokens: tok({ out: 900 }), reply_chars: 90, parse_error: null },
  ]);
  assert.strictEqual(merged.length, 1);
  assert.strictEqual(merged[0].tokens.out, 900);
});

test('an unknown model shows n/a and does not crash the report', () => {
  const r = load(mkTmpConfig());
  const text = r.buildReport([{ agent_id: 'a', origin: 'unrouted', project: 'p', model: 'claude-future-9', tokens: tok({ out: 5 }) }], { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 });
  assert.match(text, /1 n\/a/);
});

test('buildReport classifies an ENOENT record with no agent_type as internal, and excludes it from parse-error counts', () => {
  const r = load(mkTmpConfig());
  const text = r.buildReport([
    { agent_id: 'i1', origin: 'unrouted', agent_type: null, project: 'p', model: null, tokens: null, parse_error: 'ENOENT: no such file' },
    { agent_id: 'r1', origin: 'unrouted', agent_type: 'general-purpose', project: 'p', model: null, tokens: null, parse_error: 'no assistant usage entries' },
  ], { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 });
  assert.match(text, /Transcript parse errors: 1/);
  assert.match(text, /- internal:/m);
});

test('cleanupState removes state older than 7 days and keeps recent state', () => {
  const dir = mkTmpConfig();
  const r = load(dir);
  const stateDir = path.join(dir, 'delegate', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'old.json'), '{}');
  fs.writeFileSync(path.join(stateDir, 'new.json'), '{}');
  const eightDaysAgo = new Date(Date.now() - 8 * 86400000);
  fs.utimesSync(path.join(stateDir, 'old.json'), eightDaysAgo, eightDaysAgo);
  assert.strictEqual(r.cleanupState(stateDir, Date.now()), 1);
  assert.deepStrictEqual(fs.readdirSync(stateDir), ['new.json']);
});

test('CLI: --days filters old lines, counts parse errors and grown allowances', () => {
  const dir = mkTmpConfig();
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 40 * 86400000).toISOString();
  fs.writeFileSync(path.join(dir, 'delegation-log.jsonl'), [
    { ts: now, agent_id: 'a1', source: 'transcript', project: 'p', model: 'claude-sonnet-5', tokens: tok({ out: 1e6 }), parse_error: null },
    { ts: now, agent_id: 'a2', source: 'transcript', project: 'p', agent_type: 'general-purpose', model: null, tokens: null, parse_error: 'no assistant usage entries' },
    { ts: old, agent_id: 'a3', source: 'transcript', project: 'p', model: 'claude-sonnet-5', tokens: tok({ out: 1e6 }), parse_error: null },
  ].map((l) => JSON.stringify(l)).join('\n'));
  fs.mkdirSync(path.join(dir, 'delegate', 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'delegate', 'state', 's1.json'), JSON.stringify({ spawned: 5, allowance: 6 }));
  const r = runNode(CLI, '', { CLAUDE_CONFIG_DIR: dir });
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /Subagents: 2/);
  assert.match(r.stdout, /\$10\.00/);
  assert.match(r.stdout, /Transcript parse errors: 1/);
  assert.match(r.stdout, /Sessions past the initial allowance: 1/);
});

function writeJsonl(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
}

test('compareUsage: per-period cost, streamed max, synthetic ignored, subCount, unpriced, before-days window', () => {
  const dir = mkTmpConfig();
  const r = load(dir);
  const projectsDir = path.join(dir, 'projects');
  const cutoffMs = Date.parse('2026-01-15T00:00:00Z');
  const beforeDays = 14;
  const nowMs = Date.parse('2026-01-20T00:00:00Z');

  writeJsonl(path.join(projectsDir, 'p1', 's1.jsonl'), [
    { type: 'assistant', timestamp: '2025-12-01T00:00:00Z', message: { id: 'too-old', model: 'claude-opus-5-5', usage: { output_tokens: 1000000 } } },
    { type: 'assistant', timestamp: '2026-01-10T00:00:00Z', message: { id: 'm-before', model: 'claude-opus-5-5', usage: { output_tokens: 1000000 } } },
    { type: 'assistant', timestamp: '2026-01-16T00:00:00Z', message: { id: 'm-after', model: 'claude-opus-5-5', usage: { output_tokens: 200000 } } },
    { type: 'assistant', timestamp: '2026-01-16T00:00:01Z', message: { id: 'm-after', model: 'claude-opus-5-5', usage: { output_tokens: 500000 } } },
    { type: 'assistant', timestamp: '2026-01-16T00:00:02Z', message: { id: 'synth', model: '<synthetic>', usage: { output_tokens: 999999 } } },
    { type: 'assistant', timestamp: '2026-01-16T00:00:03Z', message: { id: 'unk-1', model: 'claude-future-9', usage: { output_tokens: 100 } } },
  ]);
  writeJsonl(path.join(projectsDir, 'p1', 's1', 'subagents', 'agent-a.jsonl'), [
    { type: 'assistant', timestamp: '2026-01-17T00:00:00Z', message: { id: 'sub-1', model: 'claude-haiku-4-5-20251001', usage: { output_tokens: 200000 } } },
  ]);

  const result = r.compareUsage(projectsDir, cutoffMs, beforeDays, nowMs);
  assert.strictEqual(result.before.mainCost, 20);
  assert.strictEqual(result.before.subCost, 0);
  assert.strictEqual(result.before.subCount, 0);
  assert.strictEqual(result.before.days, 14);
  assert.strictEqual(result.after.mainCost, 10);
  assert.strictEqual(result.after.subCost, 1);
  assert.strictEqual(result.after.subCount, 1);
  assert.deepStrictEqual(result.after.unpriced, { 'claude-future-9': 1 });
});

test('CLI --compare with no marker file and no date exits 1', () => {
  const dir = mkTmpConfig();
  const r = spawnSync(process.execPath, [CLI, '--compare'], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, encoding: 'utf8' });
  assert.strictEqual(r.status, 1);
});

test('buildReport attributes an unprefixed spawn to delegate when its session also ran a delegate spawn', () => {
  const r = load(mkTmpConfig());
  const text = r.buildReport([
    { agent_id: 'd1', origin: 'delegate:t1', session: 's1', agent_type: 'general-purpose', project: 'p', model: 'claude-sonnet-5-5', tokens: tok({ out: 1e6 }) },
    { agent_id: 'u1', origin: 'unrouted', session: 's1', agent_type: 'general-purpose', project: 'p', model: 'claude-sonnet-5-5', tokens: tok({ out: 1e6 }), reply_chars: 50 },
    { agent_id: 'u2', origin: 'unrouted', session: 's2', agent_type: 'Explore', project: 'p', model: 'claude-sonnet-5-5', tokens: tok({ out: 1e6 }), reply_chars: 70 },
  ], { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 });
  assert.match(text, /^- delegate: 1 agents, \$10\.00$/m);
  assert.match(text, /^- delegate-session: 1 agents, \$10\.00$/m);
  assert.match(text, /^- unrouted: 1 agents, \$10\.00$/m);
  assert.match(text, /- Explore in p: 70 chars/);
  assert.doesNotMatch(text, /general-purpose in p: 50 chars/);
});

test('roleOf reads the role from the description and agent type', () => {
  const r = load(mkTmpConfig());
  assert.strictEqual(r.roleOf({ description: '[delegate:x] Re-review Task 5 fix round 1' }), 're-review');
  assert.strictEqual(r.roleOf({ description: '[delegate:x] Review Task 2 (spec + quality)' }), 'review');
  assert.strictEqual(r.roleOf({ description: '[delegate:x] final whole-branch review' }), 'review');
  assert.strictEqual(r.roleOf({ description: 'anything', agent_type: 'code-reviewer' }), 'review');
  assert.strictEqual(r.roleOf({ description: '[delegate:x] Task 3 implementer' }), 'implementer');
  assert.strictEqual(r.roleOf({ description: '[delegate:x] Migrate group G2 forms' }), 'implementer');
  assert.strictEqual(r.roleOf({ description: 'find callers', agent_type: 'Explore' }), 'locator');
  assert.strictEqual(r.roleOf({ description: '[delegate:x] research transcript format' }), 'research');
  assert.strictEqual(r.roleOf({ description: '[delegate:x] paseo backstop 3' }), 'other');
  assert.strictEqual(r.roleOf({ description: '[delegate:x] chat-csv-coverage-map TC-1..35', agent_type: 'general-purpose' }), 'other');
  assert.strictEqual(r.roleOf({ description: '[delegate:x] locate the session store', agent_type: 'general-purpose' }), 'locator');
  assert.strictEqual(r.roleOf({}), null);
});

test('buildReport prints the median per role and model family, needing 5 runs', () => {
  const r = load(mkTmpConfig());
  const review = (i, out) => ({ agent_id: `r${i}`, origin: 'delegate:t', session: 's', agent_type: 'general-purpose', description: `[delegate:t] review task ${i}`, project: 'p', model: 'claude-opus-5-5', tokens: tok({ out }) });
  const recs = [review(1, 5e4), review(2, 5e4), review(3, 6e4), review(4, 7e4), review(5, 7e4),
    { agent_id: 'i1', origin: 'delegate:t', session: 's', agent_type: 'general-purpose', description: '[delegate:t] Task 1 implementer', project: 'p', model: 'claude-sonnet-5-5', tokens: tok({ out: 1e5 }) },
    { agent_id: 'n1', origin: 'unrouted', session: 's', agent_type: 'general-purpose', project: 'p', model: 'claude-sonnet-5-5', tokens: tok({ out: 1e5 }) }];
  const text = r.buildReport(recs, { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 });
  assert.match(text, /^- opus review: \$1\.20 over 5$/m);
  assert.match(text, /^- sonnet implementer: needs 5, has 1$/m);
  assert.match(text, /Spawns with no recorded description: 1/);
});

test('mergeByAgent keeps the REVIEW counts from the transcript line', () => {
  const r = load(mkTmpConfig());
  const [m] = r.mergeByAgent([
    { agent_id: 'a1', source: 'post_tool', origin: 'delegate:t', model: 'opus', tokens: null },
    { agent_id: 'a1', source: 'transcript', model: 'claude-opus-5-5', tokens: tok({ out: 1 }), review: { verdict: 'fix', C: 0, H: 1, M: 0, L: 2 } },
  ]);
  assert.deepStrictEqual(m.review, { verdict: 'fix', C: 0, H: 1, M: 0, L: 2 });
});

test('parseTriageLine reads fixed, rejected and deferred counts per severity', () => {
  const r = load(mkTmpConfig());
  assert.deepStrictEqual(r.parseTriageLine('t3: triage code-reviewer:opus — fixed H1 M2, rejected M1, deferred L3'), {
    key: 'code-reviewer opus',
    fixed: { C: 0, H: 1, M: 2, L: 0 }, rejected: { C: 0, H: 0, M: 1, L: 0 }, deferred: { C: 0, H: 0, M: 0, L: 3 },
  });
  assert.strictEqual(r.parseTriageLine('t3: fix round 1 — H1 in foo.ts'), null);
});

test('readTriage sums the triage lines of runs inside the window', () => {
  const dir = mkTmpConfig();
  const r = load(dir);
  const runs = path.join(dir, 'delegate', 'runs', 'proj');
  for (const [run, text] of [
    ['2026-10-20-a', 't1: triage code-reviewer:claude-opus-5-5 — fixed H1, deferred L2\nt2: triage code-reviewer:opus — fixed M1, rejected M1\n'],
    ['2026-09-01-old', 't1: triage code-reviewer:opus — fixed H9\n'],
  ]) {
    fs.mkdirSync(path.join(runs, run), { recursive: true });
    fs.writeFileSync(path.join(runs, run, 'ledger.md'), text);
  }
  const t = r.readTriage(path.join(dir, 'delegate', 'runs'), Date.parse('2026-10-01'));
  assert.deepStrictEqual(t.get('code-reviewer opus'), {
    fixed: { C: 0, H: 1, M: 1, L: 0 }, rejected: { C: 0, H: 0, M: 1, L: 0 }, deferred: { C: 0, H: 0, M: 0, L: 2 },
  });
});

test('buildReport prints review value per reviewer and model family', () => {
  const r = load(mkTmpConfig());
  const rev = (i, review) => ({ agent_id: `r${i}`, origin: 'delegate:t', session: 's', agent_type: 'code-reviewer', description: `[delegate:t] review task ${i}`, project: 'p', model: 'claude-opus-5-5', tokens: tok({ out: 5e4 }), review });
  const recs = [rev(1, { verdict: 'fix', C: 0, H: 1, M: 2, L: 3 }), rev(2, null),
    { agent_id: 'i1', origin: 'delegate:t', session: 's', agent_type: 'general-purpose', description: '[delegate:t] Task 1 implementer', project: 'p', model: 'claude-sonnet-5-5', tokens: tok({ out: 1e5 }) }];
  const triage = new Map([['code-reviewer opus', { fixed: { C: 0, H: 1, M: 1, L: 0 }, rejected: { C: 0, H: 0, M: 1, L: 0 }, deferred: { C: 0, H: 0, M: 0, L: 3 } }]]);
  const text = r.buildReport(recs, { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0, triage });
  assert.match(text, /^- code-reviewer opus: 2 reviews, \$2\.00, REVIEW line 1\/2: C0 H1 M2 L3; triage fixed C0 H1 M1 L0, rejected 1, deferred 3; \$1\.00 per fixed C\/H\/M$/m);
  assert.doesNotMatch(text, /general-purpose sonnet: /);
});

test('buildReport says n/a per fixed finding when nothing was triaged', () => {
  const r = load(mkTmpConfig());
  const recs = [{ agent_id: 'r1', origin: 'unrouted', session: 's', agent_type: 'general-purpose', description: 'review the diff', project: 'p', model: 'claude-sonnet-5-5', tokens: tok({ out: 1e5 }) }];
  const text = r.buildReport(recs, { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 });
  assert.match(text, /^- general-purpose sonnet: 1 reviews, \$1\.00, REVIEW line 0\/1: C0 H0 M0 L0; no triage$/m);
});

test('mergeByAgent keeps the first REVIEW verdict, the brief links and SendMessage resumes', () => {
  const r = load(mkTmpConfig());
  const [m] = r.mergeByAgent([
    { agent_id: 'a1', source: 'post_tool', origin: 'delegate:t', model: 'opus', tokens: null, brief: '/run/brief-4.md', reviews: [1], retry_of: null },
    { agent_id: 'a1', source: 'transcript', model: 'claude-opus-5-5', tokens: tok({ out: 1 }), review: null },
    { agent_id: 'a1', source: 'transcript', model: 'claude-opus-5-5', tokens: tok({ out: 2 }), review: { verdict: 'fix', C: 0, H: 1, M: 0, L: 0 } },
    { agent_id: 'a1', source: 'send_message', session: 's' },
    { agent_id: 'a1', source: 'transcript', model: 'claude-opus-5-5', tokens: tok({ out: 3 }), review: { verdict: 'approve', C: 0, H: 0, M: 0, L: 0 } },
    { agent_id: 'someone-else', source: 'send_message', session: 's' },
  ]);
  assert.strictEqual(m.first_review.verdict, 'fix');
  assert.strictEqual(m.review.verdict, 'approve');
  assert.strictEqual(m.resumes, 1);
  assert.deepStrictEqual([m.brief, m.reviews, m.retry_of], ['/run/brief-4.md', [1], null]);
  assert.strictEqual(r.mergeByAgent([{ agent_id: 'x', source: 'send_message' }]).length, 0);
});

const agent = (id, n, run, extra) => ({ agent_id: id, ts: `2026-12-18T10:0${n}:00Z`, origin: 'delegate:t', session: 's', project: 'p', agent_type: 'general-purpose', description: `[delegate:t] implement ${id}`, model: 'claude-sonnet-5-5', tokens: tok({ out: 1 }), brief: path.join(run, `brief-${n}.md`), ...extra });
const reviewer = (id, n, run, verdict, extra) => agent(id, n, run, { agent_type: 'code-reviewer', description: `[delegate:t] review ${id}`, model: 'claude-opus-5-5', first_review: { verdict, C: 0, H: 0, M: 0, L: 0 }, ...extra });

test('firstPass links a review to its implementers through the declared Reviews line', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-18-x';
  const recs = [
    agent('i1', 1, run, { reviews: null, retry_of: null }),
    agent('i2', 2, run, { reviews: null, retry_of: null, model: 'claude-haiku-5-5' }),
    reviewer('r3', 3, run, 'fix', { reviews: [1, 2], retry_of: null }),
    agent('i4', 4, run, { reviews: null, retry_of: 3 }),
    reviewer('r5', 5, run, 'approve', { reviews: [4], retry_of: null }),
    reviewer('r6', 6, run, 'approve', { reviews: [1], retry_of: null }),
  ];
  const fp = r.firstPass(recs, () => null);
  assert.deepStrictEqual(fp.get('sonnet 5.5'), { n: 1, approve: 0, fix: 1, block: 0, structured: 1, inferred: 0, noLine: 0 });
  assert.deepStrictEqual(fp.get('haiku 5.5'), { n: 1, approve: 0, fix: 1, block: 0, structured: 1, inferred: 0, noLine: 0 });
});

test('firstPass falls back to the report and brief names a brief cites when it declares no links', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-18-y';
  const texts = {
    'brief-3.md': 'Review the work in report-1.md and report-2.md. REVIEW verdict=',
    'brief-4.md': 'Fix each finding in report-3.md.',
    'brief-5.md': 'Check that each finding of report-3.md is fixed, per report-4.md.',
  };
  const recs = [
    agent('i1', 1, run), agent('i2', 2, run),
    reviewer('r3', 3, run, 'approve'),
    agent('i4', 4, run),
    reviewer('r5', 5, run, 'fix'),
  ];
  const fp = r.firstPass(recs, (file) => texts[path.basename(file)] ?? null);
  assert.deepStrictEqual(fp.get('sonnet 5.5'), { n: 2, approve: 2, fix: 0, block: 0, structured: 0, inferred: 2, noLine: 0 });
  assert.deepStrictEqual([...fp.keys()], ['sonnet 5.5'], 'a review cited by a re-review is not implementer work');
});

test('buildReport prints the first-review approve rate per implementer tier', () => {
  const dir = mkTmpConfig();
  const r = load(dir);
  const run = path.join(dir, 'runs', 'p', '2026-12-18-z');
  fs.mkdirSync(run, { recursive: true });
  const recs = [agent('i1', 1, run), agent('i2', 2, run), reviewer('r3', 3, run, 'fix', { reviews: [1] }), reviewer('r4', 4, run, 'approve', { reviews: [2] })];
  const text = r.buildReport(recs, { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 });
  assert.match(text, /^- sonnet 5\.5: 1\/2 approved on first review \(50%\), fix 1, block 0; links 2 declared, 0 inferred$/m);
  const empty = r.buildReport([], { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 });
  assert.match(empty, /## First review of implementer work[^\n]*\n- no review linked to an implementer yet/);
});

test('briefsFromTranscripts fills a missing brief from the first prompt of the subagent transcript', () => {
  const dir = mkTmpConfig();
  const r = load(dir);
  const subs = path.join(dir, 'projects', '-x', 'sess', 'subagents');
  fs.mkdirSync(subs, { recursive: true });
  fs.writeFileSync(path.join(subs, 'agent-a1.jsonl'), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Read /runs/p/r/brief-3.md and do it.' } })}\n`);
  const recs = [
    { agent_id: 'a1', origin: 'delegate:t' },
    { agent_id: 'a2', origin: 'delegate:t' },
    { agent_id: 'a3', origin: 'delegate:t', brief: '/kept/brief-1.md' },
  ];
  r.briefsFromTranscripts(recs, path.join(dir, 'projects'));
  assert.deepStrictEqual(recs.map((x) => x.brief), ['/runs/p/r/brief-3.md', undefined, '/kept/brief-1.md']);
});

test('firstPass ignores the delegate slug, so a run named review-x still has implementers', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-18-s';
  const recs = [agent('i1', 1, run, { description: '[delegate:review-linkage] implement log fields' }),
    reviewer('r2', 2, run, 'approve', { description: '[delegate:review-linkage] review task 1', reviews: [1] })];
  assert.deepStrictEqual(r.firstPass(recs, () => null).get('sonnet 5.5'), { n: 1, approve: 1, fix: 0, block: 0, structured: 1, inferred: 0, noLine: 0 });
});

test('firstPass reads prefixed brief names and cites a report only at a name boundary', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-18-w';
  const texts = { 'review-brief-3.md': 'Review report-3.md; the earlier review-report-1.md is context only.' };
  const recs = [agent('i1', 1, run), agent('i3', 3, run),
    reviewer('r9', 9, run, 'approve', { brief: path.join(run, 'review-brief-3.md') })];
  const fp = r.firstPass(recs, (file) => texts[path.basename(file)] ?? null);
  assert.deepStrictEqual(fp.get('sonnet 5.5'), { n: 1, approve: 1, fix: 0, block: 0, structured: 0, inferred: 1, noLine: 0 });
});

test('firstPass takes the earliest review even without a REVIEW line, and leaves that work out of the rate', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-18-v';
  const recs = [agent('i1', 1, run),
    reviewer('r2', 2, run, 'fix', { first_review: null, reviews: [1] }),
    reviewer('r3', 3, run, 'approve', { reviews: [1] })];
  assert.deepStrictEqual(r.firstPass(recs, () => null).get('sonnet 5.5'), { n: 0, approve: 0, fix: 0, block: 0, structured: 1, inferred: 0, noLine: 1 });
  assert.match(r.buildReport(recs, { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 }), /^- sonnet 5\.5: 0\/0 approved on first review \(n\/a\), fix 0, block 0; links 1 declared, 0 inferred; 1 more whose first review has no REVIEW line$/m);
});

test('firstPass reads a Reviews line added to the brief after the spawn was logged', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-18-u';
  const texts = { 'brief-2.md': '**Reviews:** brief-1\n' };
  const recs = [agent('i1', 1, run), reviewer('r2', 2, run, 'fix')];
  assert.deepStrictEqual(r.firstPass(recs, (file) => texts[path.basename(file)] ?? null).get('sonnet 5.5'), { n: 1, approve: 0, fix: 1, block: 0, structured: 1, inferred: 0, noLine: 0 });
});

test('briefsFromTranscripts leaves spawns outside delegate alone', () => {
  const dir = mkTmpConfig();
  const r = load(dir);
  const subs = path.join(dir, 'projects', '-x', 'sess', 'subagents');
  fs.mkdirSync(subs, { recursive: true });
  fs.writeFileSync(path.join(subs, 'agent-a4.jsonl'), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Read /runs/p/r/brief-3.md' } })}\n`);
  const recs = [{ agent_id: 'a4', origin: 'unrouted' }];
  r.briefsFromTranscripts(recs, path.join(dir, 'projects'));
  assert.strictEqual(recs[0].brief, undefined);
});

const usd = (x) => tok({ out: x * 1e5 });
const cents = (xs) => xs.map((x) => Math.round(x * 100));
// usd() prices output at sonnet 5.5 rates, so these reviews run on sonnet.
const sreviewer = (id, n, run, verdict, extra) => reviewer(id, n, run, verdict, { model: 'claude-sonnet-5-5', ...extra });

test('changeCosts sums an implementer, its reviews and its fix rounds, by implementer tier', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-20-a';
  const recs = [
    agent('i1', 1, run, { tokens: usd(1), resumes: 1 }),
    sreviewer('r3', 3, run, 'fix', { tokens: usd(0.5), reviews: [1], review: { verdict: 'fix', C: 0, H: 1, M: 0, L: 0 } }),
    agent('i4', 4, run, { tokens: usd(1), retry_of: 3 }),
    sreviewer('r5', 5, run, 'approve', { tokens: usd(0.2), reviews: [4], review: { verdict: 'approve', C: 0, H: 0, M: 0, L: 0 } }),
    agent('i2', 2, run, { tokens: usd(1) }),
    sreviewer('r6', 6, run, 'fix', { tokens: usd(0.5), reviews: [2], review: { verdict: 'fix', C: 0, H: 0, M: 1, L: 0 } }),
  ];
  const s = r.changeCosts(recs, () => null).tiers.get('sonnet 5.5');
  assert.deepStrictEqual(cents(s.approved), [270]);
  assert.deepStrictEqual(s.rounds, [1], 'one re-review after the first review; the implementer resume is no extra round');
  assert.deepStrictEqual([s.open, s.noLine], [1, 0]);
});

test('changeCosts takes the last verdict of a resumed reviewer, and sets apart a latest review with no REVIEW line', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-20-e';
  const recs = [agent('i1', 1, run, { tokens: usd(1), resumes: 1 }),
    sreviewer('r2', 2, run, 'fix', { tokens: usd(0.5), reviews: [1], resumes: 1, review: { verdict: 'approve', C: 0, H: 0, M: 0, L: 0 } }),
    agent('i3', 3, run, { tokens: usd(1) }),
    sreviewer('r4', 4, run, 'fix', { tokens: usd(0.5), reviews: [3], first_review: null, review: null })];
  const s = r.changeCosts(recs, () => null).tiers.get('sonnet 5.5');
  assert.deepStrictEqual(cents(s.approved), [150]);
  assert.deepStrictEqual(s.rounds, [1]);
  assert.deepStrictEqual([s.open, s.noLine], [0, 1]);
});

test('changeCosts splits a review shared by several changes between them', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-20-b';
  const recs = [agent('i1', 1, run, { tokens: usd(1) }), agent('i2', 2, run, { tokens: usd(1) }),
    sreviewer('r3', 3, run, 'approve', { tokens: usd(0.5), reviews: [1, 2], review: { verdict: 'approve', C: 0, H: 0, M: 0, L: 0 } })];
  const s = r.changeCosts(recs, () => null).tiers.get('sonnet 5.5');
  assert.deepStrictEqual(cents(s.approved), [125, 125]);
  assert.deepStrictEqual(s.rounds, [0, 0]);
});

test('changeCosts follows inferred links and judges a change by its latest review', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-20-c';
  const texts = { 'brief-2.md': 'Review report-1.md.', 'brief-3.md': 'Fix what report-2.md lists.', 'brief-4.md': 'Check report-3.md fixed report-2.md.' };
  const recs = [agent('i1', 1, run, { tokens: usd(1) }),
    sreviewer('r2', 2, run, 'fix', { tokens: usd(0.5), review: { verdict: 'fix', C: 0, H: 1, M: 0, L: 0 } }),
    agent('i3', 3, run, { tokens: usd(1) }),
    sreviewer('r4', 4, run, 'approve', { tokens: usd(0.5), review: { verdict: 'approve', C: 0, H: 0, M: 0, L: 0 } })];
  const s = r.changeCosts(recs, (file) => texts[path.basename(file)] ?? null).tiers.get('sonnet 5.5');
  assert.deepStrictEqual(cents(s.approved), [300]);
  assert.deepStrictEqual(s.rounds, [1]);
  assert.deepStrictEqual([s.open, s.noLine], [0, 0]);
});

test('buildReport prints the cost per approved change per implementer tier', () => {
  const dir = mkTmpConfig();
  const r = load(dir);
  const run = path.join(dir, 'runs', 'p', '2026-12-20-d');
  const recs = [agent('i1', 1, run, { tokens: usd(1) }), sreviewer('r2', 2, run, 'approve', { tokens: usd(0.5), reviews: [1], review: { verdict: 'approve', C: 0, H: 0, M: 0, L: 0 } }),
    agent('i3', 3, run, { tokens: usd(1) }), sreviewer('r4', 4, run, 'fix', { tokens: usd(0.5), reviews: [3], review: { verdict: 'fix', C: 0, H: 1, M: 0, L: 0 } })];
  const text = r.buildReport(recs, { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 });
  assert.match(text, /^## Cost per approved change[^\n]*\n- sonnet 5\.5: 1 approved, median \$1\.50 per change \(mean \$1\.50\), median 0 fix rounds; not approved: 1 ending on fix or block, 0 ending on a review with no REVIEW line$/m);
  const empty = r.buildReport([], { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 });
  assert.match(empty, /## Cost per approved change[^\n]*\n- no approved change linked yet/);
});

test('changeCosts reports the review and fix-round spend that belongs to no change', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-20-f';
  const recs = [agent('i1', 1, run, { tokens: usd(1) }),
    sreviewer('r2', 2, run, 'approve', { tokens: usd(0.5), reviews: [1], review: { verdict: 'approve', C: 0, H: 0, M: 0, L: 0 } }),
    sreviewer('r3', 3, run, 'fix', { tokens: usd(2), reviews: [], review: { verdict: 'fix', C: 0, H: 1, M: 0, L: 0 } }),
    agent('i4', 4, run, { tokens: usd(1), retry_of: 3 })];
  const { tiers, outside } = r.changeCosts(recs, () => null);
  assert.deepStrictEqual(cents(tiers.get('sonnet 5.5').approved), [150]);
  assert.deepStrictEqual([outside.n, Math.round(outside.cost * 100)], [2, 300]);
  const text = r.buildReport(recs, { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 });
  assert.match(text, /^- review and fix-round spend in no change: \$3\.00 over 2 spawns/m);
});

test('changeCosts orders reviews by time, not by log order', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-20-g';
  const recs = [agent('i1', 1, run, { tokens: usd(1) }),
    sreviewer('r3', 3, run, 'approve', { tokens: usd(0.5), reviews: [1], review: { verdict: 'approve', C: 0, H: 0, M: 0, L: 0 } }),
    sreviewer('r2', 2, run, 'fix', { tokens: usd(0.5), reviews: [1], review: { verdict: 'fix', C: 0, H: 1, M: 0, L: 0 } })];
  assert.deepStrictEqual(cents(r.changeCosts(recs, () => null).tiers.get('sonnet 5.5').approved), [200]);
  const flipped = recs.map((x) => (x.agent_id === 'r3' ? { ...x, ts: '2026-12-18T10:01:30Z' } : x));
  assert.strictEqual(r.changeCosts(flipped, () => null).tiers.get('sonnet 5.5').open, 1);
});

test('changeCosts ends on a cycle between a review and a fix round it also covers', { timeout: 2000 }, () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-20-h';
  const recs = [agent('i1', 1, run, { tokens: usd(1) }),
    sreviewer('r2', 2, run, 'approve', { tokens: usd(0.5), reviews: [1, 3], review: { verdict: 'approve', C: 0, H: 0, M: 0, L: 0 } }),
    agent('i3', 3, run, { tokens: usd(1), retry_of: 2 })];
  assert.deepStrictEqual(cents(r.changeCosts(recs, () => null).tiers.get('sonnet 5.5').approved), [250]);
});

test('linkGraph ignores relative brief paths, which name no run', () => {
  const r = load(mkTmpConfig());
  const recs = [agent('i1', 1, '/runs/p/a', { brief: 'brief-1.md' }),
    reviewer('r2', 2, '/runs/p/b', 'approve', { brief: 'brief-2.md', reviews: [1] })];
  assert.strictEqual(r.firstPass(recs, () => null).size, 0);
});

test('a declared fix round stays out of the roots even when the review it answers is outside the window', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-20-i';
  const recs = [agent('i4', 4, run, { tokens: usd(1), retry_of: 9 }),
    sreviewer('r5', 5, run, 'approve', { tokens: usd(0.5), reviews: [4], review: { verdict: 'approve', C: 0, H: 0, M: 0, L: 0 } })];
  const { tiers, outside } = r.changeCosts(recs, () => null);
  assert.strictEqual(tiers.size, 0);
  assert.strictEqual(outside.n, 2);
  assert.strictEqual(r.firstPass(recs, () => null).size, 0);
});

test('mergeByAgent keeps the latest stop that claims a check, so a reply sent back for length keeps its claims', () => {
  const r = load(mkTmpConfig());
  const stop = (claims, unbacked) => ({ agent_id: 'a1', source: 'transcript', model: 'claude-sonnet-5-5', tokens: tok({ out: 1 }), claims, unbacked });
  const [later] = r.mergeByAgent([stop(['tests'], ['tests']), stop(['tests'], [])]);
  assert.deepStrictEqual([later.claims, later.unbacked], [['tests'], []]);
  const [bounced] = r.mergeByAgent([stop(['tests'], ['tests']), stop([], [])]);
  assert.deepStrictEqual([bounced.claims, bounced.unbacked], [['tests'], ['tests']]);
  const [none] = r.mergeByAgent([stop([], []), stop([], [])]);
  assert.deepStrictEqual([none.claims, none.unbacked], [[], []]);
});

test('buildReport prints check claims no command backs, with the latest cases to sample', () => {
  const r = load(mkTmpConfig());
  const rec = (id, ts, claims, unbacked) => ({ agent_id: id, ts, origin: 'delegate:t', session: 's', project: 'p', agent_type: 'general-purpose', description: '[delegate:t] implement x', model: 'claude-sonnet-5-5', tokens: tok({ out: 1 }), claims, unbacked });
  const recs = [rec('a1', '2026-12-21T10:01:00Z', ['tests', 'types'], ['types']), rec('a2', '2026-12-21T10:02:00Z', ['tests'], []),
    rec('a3', '2026-12-21T10:03:00Z', ['build'], ['build']), rec('a4', '2026-12-21T10:04:00Z', [], [])];
  const text = r.buildReport(recs, { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 });
  assert.match(text, /^## Unbacked check claims[^\n]*\n- 3 of 4 measured replies claim a passed check; 2 claim one no Bash command ran: tests 0, types 1, build 1, lint 0\n- 2026-12-21T10:03:00Z general-purpose p a3: build\n- 2026-12-21T10:01:00Z general-purpose p a1: types$/m);
  const empty = r.buildReport([], { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 });
  assert.match(empty, /## Unbacked check claims[^\n]*\n- not recorded yet \(log lines before 0\.1\.8 carry no claims\)/);
  const old = r.buildReport([{ ...recs[0], claims: undefined, unbacked: undefined }], { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 });
  assert.match(old, /## Unbacked check claims[^\n]*\n- not recorded yet/);
});

test('versionOf names the model family and version', () => {
  const r = load(mkTmpConfig());
  for (const [model, want] of [['claude-opus-5-6', 'opus 5.6'], ['claude-opus-5-5[1m]', 'opus 5.5'], ['claude-sonnet-5', 'sonnet 5'],
    ['claude-haiku-4-5-20251001', 'haiku 4.5'], ['claude-opus-4-20250514', 'opus 4'], ['claude-3-5-sonnet-20241022', 'sonnet'], ['opus', 'opus'], [null, 'other']]) {
    assert.strictEqual(r.versionOf(model), want, String(model));
  }
});

test('first-review rate and cost per approved change keep 5.5 and 5.6 implementers apart', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-22-v';
  const approve = { verdict: 'approve', C: 0, H: 0, M: 0, L: 0 };
  const recs = [agent('i1', 1, run), agent('i2', 2, run, { model: 'claude-sonnet-5-6' }),
    reviewer('r3', 3, run, 'fix', { reviews: [1], review: { ...approve, verdict: 'fix', H: 1 } }),
    reviewer('r4', 4, run, 'approve', { reviews: [2], review: approve })];
  const fp = r.firstPass(recs, () => null);
  assert.deepStrictEqual([fp.get('sonnet 5.5').approve, fp.get('sonnet 5.6').approve], [0, 1]);
  const { tiers } = r.changeCosts(recs, () => null);
  assert.deepStrictEqual([tiers.get('sonnet 5.5').approved.length, tiers.get('sonnet 5.6').approved.length], [0, 1]);
});

test('the role median stays pooled per family and lists each version when there are several', () => {
  const r = load(mkTmpConfig());
  const review = (i, model, out) => ({ agent_id: `r${i}`, origin: 'delegate:t', session: 's', agent_type: 'general-purpose', description: `[delegate:t] review task ${i}`, project: 'p', model, tokens: tok({ out }) });
  const recs = [1, 2, 3, 4, 5].map((i) => review(i, 'claude-opus-5-5', 5e4)).concat(review(6, 'claude-opus-5-6', 1e5));
  const text = r.buildReport(recs, { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0 });
  assert.match(text, /^- opus review: \$1\.00 over 6 \(opus 5\.5: \$1\.00 over 5; opus 5\.6: needs 5, has 1\)$/m);
});

const APPROVE = { verdict: 'approve', C: 0, H: 0, M: 0, L: 0 };
const report = (r, recs, extra) => r.buildReport(recs, { days: 30, backstopSessions: 0, fixRounds: 0, removed: 0, ...extra });

test('a declared fix round described as fixing review findings is work, not a review', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-23-a';
  const recs = [agent('i1', 1, run, { tokens: usd(1) }),
    sreviewer('r2', 2, run, 'fix', { tokens: usd(0.5), reviews: [1], review: { ...APPROVE, verdict: 'fix', H: 1 } }),
    agent('i3', 3, run, { tokens: usd(1), retry_of: 2, description: '[delegate:t] address the review findings' }),
    sreviewer('r4', 4, run, 'approve', { tokens: usd(0.5), reviews: [3], review: APPROVE })];
  const s = r.changeCosts(recs, () => null).tiers.get('sonnet 5.5');
  assert.deepStrictEqual([cents(s.approved), s.rounds, s.open], [[300], [1], 0]);
  assert.strictEqual(r.roleOf(recs[2]), 'implementer');
});

test('a fix round whose Retry of line was added to the brief later is work, not a review', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-23-b';
  const texts = { 'brief-3.md': '**Retry of:** brief-2\n' };
  const recs = [agent('i1', 1, run, { tokens: usd(1) }),
    sreviewer('r2', 2, run, 'fix', { tokens: usd(0.5), reviews: [1], review: { ...APPROVE, verdict: 'fix', H: 1 } }),
    agent('i3', 3, run, { tokens: usd(1), description: '[delegate:t] review findings round 1' }),
    sreviewer('r4', 4, run, 'approve', { tokens: usd(0.5), reviews: [3], review: APPROVE })];
  const s = r.changeCosts(recs, (file) => texts[path.basename(file)] ?? null).tiers.get('sonnet 5.5');
  assert.deepStrictEqual(cents(s.approved), [300]);
});

test('a spawn that declares the work it reviews is a review, whatever its description says', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-23-c';
  const recs = [agent('i1', 1, run), agent('r2', 2, run, { description: '[delegate:t] fix check for task 1', reviews: [1], review: null })];
  assert.strictEqual(r.firstPass(recs, () => null).get('sonnet 5.5').noLine, 1);
  assert.strictEqual(r.roleOf(recs[1]), 'review');
});

test('without declared links the first task word of the description decides, never the run slug', () => {
  const r = load(mkTmpConfig());
  const role = (description, extra) => r.roleOf({ description, agent_type: 'general-purpose', ...extra });
  for (const d of ['implement audit log', '[delegate:t] fix review findings', 'Fix PR #2193 review manifest', 'Implement Task 3: preview fits under print size',
    '[delegate:review-linkage] implement log fields', '[delegate:audit-log] Task 2 implementer', 'fix re-review findings']) assert.strictEqual(role(d), 'implementer', d);
  for (const d of ['Review fix-round test changes', 'test-quality review of fix commit', 'audit and fix decoders', '[delegate:fix-x] review task 1']) assert.strictEqual(role(d), 'review', d);
  for (const d of ['Re-review Task 2 fix round 1', 'scoped re-review of fix wave']) assert.strictEqual(role(d), 're-review', d);
  assert.strictEqual(role('fix task 1', { first_review: APPROVE }), 'review');
  assert.strictEqual(role('[delegate:fix-x] paseo backstop 3'), 'other');
  const run = '/runs/p/2026-12-23-d';
  const recs = [agent('i1', 1, run, { description: '[delegate:t] implement audit log' }), reviewer('r2', 2, run, 'approve', { reviews: [1] })];
  assert.strictEqual(r.firstPass(recs, () => null).get('sonnet 5.5').approve, 1);
});

test('an approved change with a spawn that has no price or tokens stays out of the cost median and is counted', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-23-e';
  const pair = (n, work) => [agent(`i${n}`, n, run, work), sreviewer(`r${n + 1}`, n + 1, run, 'approve', { tokens: usd(0.5), reviews: [n], review: APPROVE })];
  const noTokens = pair(3, { tokens: null });
  const mixed = report(r, [...pair(1, { tokens: usd(1) }), ...noTokens]);
  assert.match(mixed, /^- sonnet 5\.5: 2 approved, median \$1\.50 per change \(mean \$1\.50\), 1 n\/a, median 0 fix rounds; not approved: 0 ending/m);
  assert.match(report(r, noTokens), /^- sonnet 5\.5: 1 approved, cost n\/a, median 0 fix rounds; not approved: 0 ending/m);
});

test('review value and the spend in no change count spawns that have no price', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-23-f';
  const recs = [sreviewer('r1', 1, run, 'approve', { model: 'claude-nova-6', tokens: usd(1), reviews: [], review: APPROVE }),
    sreviewer('r2', 2, run, 'approve', { tokens: usd(1), reviews: [], review: APPROVE }), sreviewer('r3', 3, run, 'approve', { tokens: null, reviews: [], review: APPROVE })];
  const triage = new Map([['code-reviewer other', { fixed: { C: 0, H: 1, M: 0, L: 0 }, rejected: { C: 0, H: 0, M: 0, L: 0 }, deferred: { C: 0, H: 0, M: 0, L: 0 } }]]);
  const text = report(r, recs, { triage });
  assert.match(text, /^- code-reviewer sonnet: 2 reviews, \$1\.00, 1 n\/a, REVIEW line 2\/2/m);
  assert.match(text, /^- code-reviewer other: 1 reviews, \$0\.00, 1 n\/a, REVIEW line 1\/1.*; n\/a per fixed C\/H\/M$/m);
  assert.match(text, /^- review and fix-round spend in no change: \$1\.00, 2 n\/a over 3 spawns/m);
});

test('a link line that says nothing applies is not replaced by the briefs the prose cites', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-23-g';
  const texts = { 'brief-3.md': '**Reviews:** n/a\n\n**Retry of:** n/a\n\nFollow the convention in report-2.md.\n',
    'brief-5.md': '**Reviews:** the full branch diff\n\nRead report-1.md and report-3.md.\n' };
  const recs = [agent('i1', 1, run, { tokens: usd(1) }), sreviewer('r2', 2, run, 'approve', { tokens: usd(1), reviews: [1], review: APPROVE }),
    agent('i3', 3, run, { tokens: usd(1) }), sreviewer('r4', 4, run, 'approve', { tokens: usd(1), reviews: [3], review: APPROVE }),
    sreviewer('r5', 5, run, 'fix', { tokens: usd(1), review: { ...APPROVE, verdict: 'fix', H: 1 } })];
  const read = (file) => texts[path.basename(file)] ?? null;
  assert.strictEqual(r.firstPass(recs, read).get('sonnet 5.5').n, 2);
  assert.deepStrictEqual(cents(r.changeCosts(recs, read).tiers.get('sonnet 5.5').approved), [200, 200]);
});

test('every role word the skill prescribes decides the role when it comes first', () => {
  const r = load(mkTmpConfig());
  const role = (description) => r.roleOf({ description, agent_type: 'general-purpose' });
  const skill = fs.readFileSync(path.join(__dirname, '..', '..', 'skills', 'delegate', 'SKILL.md'), 'utf8');
  const words = [.../then the role word:([^.]*)\./.exec(skill)[1].matchAll(/`([\w-]+)`/g)].map((m) => m[1]);
  const want = { implement: 'implementer', fix: 'implementer', review: 'review', 're-review': 're-review', research: 'research', locate: 'locator' };
  assert.deepStrictEqual(words.sort(), Object.keys(want).sort());
  for (const w of words) assert.strictEqual(role(`[delegate:t] ${w} the review, audit, find and batch page`), want[w], w);
  assert.strictEqual(role('apply review fixes'), 'implementer');
});

test('research that cites a report never counts as a review of it', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-23-h';
  const recs = [agent('i1', 1, run, { tokens: usd(1) }), sreviewer('r2', 2, run, 'approve', { tokens: usd(1), reviews: [1], review: APPROVE }),
    agent('s3', 3, run, { tokens: usd(1), description: '[delegate:t] research how the review page loads' })];
  const read = (file) => (path.basename(file) === 'brief-3.md' ? 'Background: report-1.md.' : null);
  assert.deepStrictEqual(cents(r.changeCosts(recs, read).tiers.get('sonnet 5.5').approved), [200]);
});

test('a brief a review only cites links it but does not turn it into other work', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-23-i';
  const recs = [agent('i1', 1, run), agent('r2', 2, run, { description: '[delegate:t] review task 1' })];
  assert.strictEqual(r.firstPass(recs, () => 'Read report-1.md.').get('sonnet 5.5').noLine, 1);
});

function writeBriefs(dir, briefs) {
  const run = path.join(dir, 'runs', 'p', '2026-12-23-j');
  fs.mkdirSync(run, { recursive: true });
  for (const [n, text] of Object.entries(briefs)) fs.writeFileSync(path.join(run, `brief-${n}.md`), text);
  return run;
}

test('role medians and review value see links added to the brief after the spawn', () => {
  const dir = mkTmpConfig();
  const r = load(dir);
  const run = writeBriefs(dir, { 1: 'Do it.', 2: '**Reviews:** brief-1\n', 3: '**Retry of:** brief-2\n' });
  const recs = [agent('i1', 1, run),
    agent('r2', 2, run, { description: '[delegate:t] check task 1', model: 'claude-opus-5-5' }),
    agent('i3', 3, run, { description: '[delegate:t] review findings round 1', model: 'claude-haiku-5-5' })];
  const text = report(r, recs);
  assert.match(text, /^- opus review: needs 5, has 1$/m);
  assert.match(text, /^- haiku implementer: needs 5, has 1$/m);
  assert.match(text, /^- general-purpose opus: 1 reviews/m);
  assert.doesNotMatch(text, /^- general-purpose haiku: /m);
});

test('a readable brief overrides the links logged at spawn time', () => {
  const r = load(mkTmpConfig());
  const run = '/runs/p/2026-12-23-k';
  const texts = { 'brief-2.md': '**Reviews:** report-1.md\n', 'brief-3.md': '**Reviews:**\n\n**Requirements:** same recipe as brief-1\n' };
  const read = (file) => texts[path.basename(file)] ?? null;
  const stale = [agent('i1', 1, run), reviewer('r2', 2, run, 'approve', { reviews: [] })];
  assert.strictEqual(r.firstPass(stale, read).get('sonnet 5.5').approve, 1);
  const swallowed = [agent('i3', 3, run, { reviews: [1], retry_of: null }), reviewer('r4', 4, run, 'approve', { reviews: [3] })];
  assert.strictEqual(r.firstPass(swallowed, read).get('sonnet 5.5').approve, 1);

  const retryTexts = { 'brief-1.md': '**Retry of:**\n\n**Requirements:** same recipe as brief-9\n', 'brief-3.md': '**Reviews:** brief-1\n', 'brief-6.md': 'see report-5.md' };
  const readRetry = (file) => retryTexts[path.basename(file)] ?? null;
  const staleRetry = [agent('i1', 1, run, { retry_of: 9 }), agent('r3', 3, run, { description: '[delegate:t] check', retry_of: 9, review: null })];
  assert.strictEqual(r.firstPass(staleRetry, readRetry).get('sonnet 5.5').noLine, 1);
  const inferred = [agent('i5', 5, run), agent('r6', 6, run, { retry_of: 9, description: '[delegate:t] review a', review: null })];
  assert.strictEqual(r.firstPass(inferred, readRetry).get('sonnet 5.5').inferred, 1);
});

test('compareUsage leaves a subagent with no known price out of the per-subagent costs', () => {
  const dir = mkTmpConfig();
  const r = load(dir);
  const projectsDir = path.join(dir, 'projects');
  const msg = (id, model) => ({ type: 'assistant', timestamp: '2026-01-17T00:00:00Z', message: { id, model, usage: { output_tokens: 200000 } } });
  const sub = (name, lines) => writeJsonl(path.join(projectsDir, 'p1', 's1', 'subagents', `agent-${name}.jsonl`), lines);
  sub('a', [msg('a1', 'claude-haiku-4-5')]);
  sub('b', [msg('b1', 'claude-future-9')]);
  sub('c', [msg('c1', 'claude-future-9')]);
  sub('d', [msg('d1', 'claude-haiku-4-5'), msg('d2', 'claude-future-9')]);
  sub('e', [{ type: 'user', timestamp: '2026-01-17T00:00:00Z', message: { role: 'user', content: 'x' } }]);
  const { after } = r.compareUsage(projectsDir, Date.parse('2026-01-15'), 14, Date.parse('2026-01-20'));
  assert.deepStrictEqual([after.subCosts, after.subCost], [[1], 2]);
  assert.deepStrictEqual(after.unpriced, { 'claude-future-9': 3 });
});

test('compareUsage counts a message once when a second file repeats it', () => {
  const dir = mkTmpConfig();
  const r = load(dir);
  const projectsDir = path.join(dir, 'projects');
  const msg = (id, out) => ({ type: 'assistant', timestamp: '2026-01-17T00:00:00Z', message: { id, model: 'claude-haiku-4-5', usage: { output_tokens: out } } });
  const main = (session, lines) => writeJsonl(path.join(projectsDir, 'p1', `${session}.jsonl`), lines);
  const sub = (session, name, lines) => writeJsonl(path.join(projectsDir, 'p1', session, 'subagents', `agent-${name}.jsonl`), lines);
  // A resumed session starts with the messages of the one before; the first copy of m1 holds less of it.
  main('s1', [msg('m1', 200000)]);
  main('s2', [msg('m1', 400000), msg('m2', 200000)]);
  main('s3', [msg('m1', 200000), msg('m2', 200000)]);
  // One subagent under four sessions, cut short in the first and the last.
  sub('s0', 'a', [msg('a1', 200000)]);
  sub('s1', 'a', [msg('a1', 200000), msg('a2', 200000)]);
  sub('s2', 'a', [msg('a1', 200000), msg('a2', 200000)]);
  sub('s9', 'a', [msg('a1', 200000)]);
  // A fork starts with its parent's messages: of the main session (listed before it and after it, the later one with more of m2), of subagent a,
  // and of subagent z, which has nothing after the fork.
  sub('s1', 'f', [msg('m1', 200000), msg('f1', 200000)]);
  sub('s9', 'g', [msg('m2', 600000), msg('g1', 200000)]);
  sub('s2', 'b', [msg('a1', 200000), msg('b1', 200000)]);
  sub('s0', 'y', [msg('z1', 200000), msg('y1', 200000)]);
  sub('s1', 'z', [msg('z1', 200000)]);
  const { after } = r.compareUsage(projectsDir, Date.parse('2026-01-15'), 14, Date.parse('2026-01-20'));
  assert.deepStrictEqual([after.mainCost, after.subCost, after.subCount], [5, 7, 6]);
  // The order follows the directory listing, which is not sorted everywhere.
  assert.deepStrictEqual([...after.subCosts].sort(), [1, 1, 1, 2, 2, 2]);
});

test('CLI --compare says how many subagents each median is over and how many it leaves out', () => {
  const dir = mkTmpConfig();
  const msg = (id, model, timestamp) => ({ type: 'assistant', timestamp, message: { id, model, usage: { output_tokens: 200000 } } });
  const sub = (name, lines) => writeJsonl(path.join(dir, 'projects', 'p1', 's1', 'subagents', `agent-${name}.jsonl`), lines);
  const [before, after] = ['2026-01-10T00:00:00Z', '2026-01-17T00:00:00Z'];
  sub('a', [msg('a1', 'claude-haiku-4-5', before)]);
  sub('a2', [msg('a2', 'claude-haiku-4-5', before)]);
  sub('a3', [msg('a3', 'claude-future-9', before)]);
  sub('b', [msg('b1', 'claude-haiku-4-5', after)]);
  sub('c', [msg('c1', 'claude-future-9', after)]);
  sub('d', [msg('d1', 'claude-haiku-4-5', after), msg('d2', 'claude-future-9', after)]);
  sub('e', [{ type: 'user', timestamp: after, message: { role: 'user', content: 'x' } }]);
  const r = spawnSync(process.execPath, [CLI, '--compare=2026-01-15'], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, encoding: 'utf8' });
  assert.match(r.stdout, /^Median \$\/subagent samples: before 2 \(1 left out\), after 1 \(3 left out\)\. A subagent with no recorded usage of its own, or with a message from an unpriced model, is left out\.$/m);
});
