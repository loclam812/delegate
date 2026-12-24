#!/usr/bin/env node
// delegate report: merges the delegation log by agent_id, prices it with the current
// table (the log holds tokens only, so a price change never rewrites history), prints
// markdown, and removes session state older than 7 days.
const fs = require('fs');
const path = require('path');
const lib = require('./delegate-lib');
const { usageOf, firstPrompt, CHECK_NAMES } = require('./delegate-transcript');

// $ per million tokens. Longest prefix first: claude-opus-5-5 must not fall into claude-opus-5.
const PRICES = [
  ['claude-opus-5-6', { in: 4, out: 20, cache_read: 0.2, cache_write_5m: 5, cache_write_1h: 8 }],
  ['claude-opus-5-5', { in: 4, out: 20, cache_read: 0.2, cache_write_5m: 5, cache_write_1h: 8 }],
  ['claude-opus-5', { in: 5, out: 25, cache_read: 0.5, cache_write_5m: 6.25, cache_write_1h: 10 }],
  ['claude-opus-4', { in: 5, out: 25, cache_read: 0.5, cache_write_5m: 6.25, cache_write_1h: 10 }],
  ['claude-sonnet-4', { in: 3, out: 15, cache_read: 0.3, cache_write_5m: 3.75, cache_write_1h: 6 }],
  ['claude-fable-5-2', { in: 8, out: 40, cache_read: 0.2, cache_write_5m: 10, cache_write_1h: 16 }],
  ['claude-fable-5-1', { in: 10, out: 50, cache_read: 0.25, cache_write_5m: 12.5, cache_write_1h: 20 }],
  ['claude-fable-5', { in: 10, out: 50, cache_read: 1, cache_write_5m: 12.5, cache_write_1h: 20 }],
  ['claude-sonnet-5-6', { in: 2, out: 10, cache_read: 0.1, cache_write_5m: 2.5, cache_write_1h: 4 }],
  ['claude-sonnet-5-5', { in: 2, out: 10, cache_read: 0.1, cache_write_5m: 2.5, cache_write_1h: 4 }],
  ['claude-sonnet-5', { in: 2, out: 10, cache_read: 0.2, cache_write_5m: 2.5, cache_write_1h: 4 }],
  ['claude-haiku-4-5', { in: 1, out: 5, cache_read: 0.1, cache_write_5m: 1.25, cache_write_1h: 2 }],
  ['claude-haiku-5-5', { in: 0.1, out: 0.5, cache_read: 0.01, cache_write_5m: 0.125, cache_write_1h: 0.2 }],
];
const DAY_MS = 86400000;
const isFullId = (m) => typeof m === 'string' && m.startsWith('claude-');

function priceRow(model) {
  return PRICES.find(([prefix]) => (model || '').startsWith(prefix)) || null;
}

function priceFor(model) {
  const hit = priceRow(model);
  return hit ? hit[1] : null;
}

// A shorter row (claude-fable-5 for claude-fable-5-9) prices a new release at an older rate without saying so.
function pricedByFallback(model) {
  const hit = priceRow(model);
  return Boolean(hit) && !/^(\[.*\]|-\d{8})?$/.test(model.slice(hit[0].length));
}

function costOf(rec) {
  const price = priceFor(rec.model);
  if (!price || !rec.tokens) return null;
  return Object.keys(price).reduce((sum, k) => sum + (rec.tokens[k] || 0) * price[k], 0) / 1e6;
}

function takeMetrics(r, l) {
  r.tokens = l.tokens;
  r.tool_uses = l.tool_uses;
  r.duration_ms = l.duration_ms;
}

function mergeByAgent(lines) {
  const byId = new Map();
  const loose = [];
  for (const l of lines) {
    if (!l.agent_id) {
      loose.push({ ...l, origin: l.origin || 'unrouted' });
      continue;
    }
    if (l.source === 'send_message') {
      // A SendMessage to a session or teammate name matches no spawned agent and is dropped.
      const resumed = byId.get(l.agent_id);
      if (resumed) resumed.resumes = (resumed.resumes || 0) + 1;
      continue;
    }
    const r = byId.get(l.agent_id) || { agent_id: l.agent_id, origin: 'unrouted', model: null, tokens: null, reply_chars: null, parse_error: null, metricsFrom: null };
    r.ts = r.ts || l.ts;
    r.project = r.project || l.project;
    r.session = r.session || l.session;
    r.agent_type = r.agent_type || l.agent_type;
    r.description = r.description || l.description || null;
    if (l.source === 'post_tool') {
      r.origin = l.origin || r.origin;
      if (isFullId(l.model) || !r.model) r.model = l.model;
      if (l.tokens && r.metricsFrom !== 'transcript') { takeMetrics(r, l); r.metricsFrom = 'post_tool'; }
      if (l.brief) Object.assign(r, { brief: l.brief, reviews: l.reviews ?? null, retry_of: l.retry_of ?? null });
    } else {
      if (!isFullId(r.model) && l.model) r.model = l.model;
      if (l.tokens) { takeMetrics(r, l); r.metricsFrom = 'transcript'; }
      r.reply_chars = l.reply_chars ?? null;
      r.parse_error = l.parse_error ?? null;
      r.review = l.review ?? null;
      // A reply sent back for length is rewritten as a short pointer, so the stop that made a claim wins.
      if ((l.claims && l.claims.length) || r.claims == null) {
        r.claims = l.claims ?? null;
        r.unbacked = l.unbacked ?? null;
      }
      // A resumed reviewer stops again with a later verdict; the first one judges the work as handed in.
      if (l.review && !r.first_review) r.first_review = l.review;
    }
    byId.set(l.agent_id, r);
  }
  return [...byId.values(), ...loose];
}

function cleanupState(stateDir, nowMs) {
  if (!fs.existsSync(stateDir)) return 0;
  let removed = 0;
  for (const f of fs.readdirSync(stateDir)) {
    const p = path.join(stateDir, f);
    if (nowMs - fs.statSync(p).mtimeMs > 7 * DAY_MS) {
      fs.rmSync(p, { force: true });
      removed += 1;
    }
  }
  return removed;
}

function countGrownSessions(stateDir, config) {
  if (!fs.existsSync(stateDir)) return 0;
  return fs.readdirSync(stateDir).filter((f) => f.endsWith('.json')).filter((f) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(stateDir, f), 'utf8')).allowance > config.initialAllowance;
    } catch {
      return false;
    }
  }).length;
}

function countFixRounds(runsDir) {
  if (!fs.existsSync(runsDir)) return 0;
  let n = 0;
  for (const slug of fs.readdirSync(runsDir)) {
    const slugDir = path.join(runsDir, slug);
    if (!fs.statSync(slugDir).isDirectory()) continue;
    for (const run of fs.readdirSync(slugDir)) {
      const ledger = path.join(slugDir, run, 'ledger.md');
      if (fs.existsSync(ledger)) n += (fs.readFileSync(ledger, 'utf8').match(/fix round/gi) || []).length;
    }
  }
  return n;
}

const SEVERITIES = ['C', 'H', 'M', 'L'];
const noFindings = () => ({ C: 0, H: 0, M: 0, L: 0 });
const TRIAGE_LINE = /triage (\S+?):(\S+) — (.+)$/;

// `<task>: triage <reviewer>:<model> — fixed H1 M2, rejected M1, deferred L3`, written by the
// parent after it triages a review; the model may be a family or a full id.
function parseTriageLine(line) {
  const m = TRIAGE_LINE.exec(line);
  if (!m) return null;
  const t = { key: `${m[1]} ${familyOf(m[2])}`, fixed: noFindings(), rejected: noFindings(), deferred: noFindings() };
  for (const part of m[3].split(',')) {
    const [outcome, ...counts] = part.trim().split(/\s+/);
    if (!t[outcome] || outcome === 'key') continue;
    for (const c of counts) {
      const hit = /^([CHML])(\d+)$/.exec(c);
      if (hit) t[outcome][hit[1]] += +hit[2];
    }
  }
  return t;
}

// Run folders start with their date, which is the window filter.
function readTriage(runsDir, cutoffMs) {
  const sums = new Map();
  if (!fs.existsSync(runsDir)) return sums;
  for (const slug of fs.readdirSync(runsDir)) {
    const slugDir = path.join(runsDir, slug);
    if (!fs.statSync(slugDir).isDirectory()) continue;
    for (const run of fs.readdirSync(slugDir)) {
      const ledger = path.join(slugDir, run, 'ledger.md');
      if (!(Date.parse(run.slice(0, 10)) >= cutoffMs) || !fs.existsSync(ledger)) continue;
      for (const line of fs.readFileSync(ledger, 'utf8').split('\n')) {
        const t = parseTriageLine(line);
        if (!t) continue;
        const s = sums.get(t.key) || { fixed: noFindings(), rejected: noFindings(), deferred: noFindings() };
        for (const o of ['fixed', 'rejected', 'deferred']) for (const k of SEVERITIES) s[o][k] += t[o][k];
        sums.set(t.key, s);
      }
    }
  }
  return sums;
}

// A spawn with no price or no tokens is counted next to the sum, never added to it as $0.
function addCost(g, r) {
  const c = costOf(r);
  if (c === null) g.unpriced += 1;
  else g.cost += c;
  return c;
}
const spend = (g) => `$${g.cost.toFixed(2)}${g.unpriced ? `, ${g.unpriced} n/a` : ''}`;

function reviewValueLines(recs, triage) {
  const groups = new Map();
  for (const r of recs.filter((x) => x.model && (lib.isReviewer(x.agent_type) || ['review', 're-review'].includes(roleOf(x))))) {
    const key = `${r.agent_type || '?'} ${familyOf(r.model)}`;
    const g = groups.get(key) || { n: 0, cost: 0, unpriced: 0, withLine: 0, found: noFindings() };
    g.n += 1;
    addCost(g, r);
    if (r.review) {
      g.withLine += 1;
      for (const k of SEVERITIES) g.found[k] += r.review[k];
    }
    groups.set(key, g);
  }
  const counts = (o) => SEVERITIES.map((k) => `${k}${o[k]}`).join(' ');
  const total = (o) => SEVERITIES.reduce((s, k) => s + o[k], 0);
  return [...groups.entries()].sort((a, b) => b[1].cost - a[1].cost).map(([key, g]) => {
    const t = triage.get(key);
    const head = `- ${key}: ${g.n} reviews, ${spend(g)}, REVIEW line ${g.withLine}/${g.n}: ${counts(g.found)}`;
    if (!t) return `${head}; no triage`;
    const fixedCHM = t.fixed.C + t.fixed.H + t.fixed.M;
    const perFixed = fixedCHM && g.unpriced < g.n ? `$${(g.cost / fixedCHM).toFixed(2)} per fixed C/H/M` : 'n/a per fixed C/H/M';
    return `${head}; triage fixed ${counts(t.fixed)}, rejected ${total(t.rejected)}, deferred ${total(t.deferred)}; ${perFixed}`;
  });
}

const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

// Links come from the brief's `**Reviews:**` / `**Retry of:**` lines, as the brief reads now; the
// ones logged at spawn count only when it cannot be read. A brief without them is read for the
// report-N.md / brief-N.md names its prose cites: cited by a review, they are the work it reviews; cited by other work, a review's number
// marks a fix round. A citation of the agent's own number resolves to itself, which links nothing.
// A relative brief path (`brief-1.md`) names no run folder, so it would join unrelated runs.
const hasRunBrief = (r) => Boolean(r.brief) && path.isAbsolute(r.brief);

// Only declared links replace `reviews` / `retry_of`, which say what a spawn is: an inferred link
// lists every brief the prose cites. A record that already carries `links` is not read again.
function resolveLinks(recs, read = readText) {
  const declared = (r, reviews, retryOf) => ({
    ...r, reviews: reviews || [], retry_of: retryOf,
    links: { reviews: reviews || [], retryOf: retryOf != null ? [retryOf] : [], source: 'structured' },
  });
  return recs.map((r) => {
    if (r.links !== undefined) return r;
    const text = hasRunBrief(r) ? read(r.brief) : null;
    if (text === null) {
      return Array.isArray(r.reviews) || r.retry_of != null ? declared(r, r.reviews, r.retry_of) : { ...r, links: null };
    }
    const lines = lib.briefLinks(text);
    if (lines.reviews || lines.retry_of != null) return declared(r, lines.reviews, lines.retry_of);
    const cited = [...new Set([...text.matchAll(/(?<![\w-])(?:report|brief)-(\d+)\.md/g)].map((m) => +m[1]))];
    return { ...r, reviews: null, retry_of: null, links: { reviews: cited, retryOf: cited, source: 'inferred' } };
  });
}

// The `[delegate:<slug>]` tag names the run, not the role: a run named review-x has implementers too.
const taskText = (r) => (r.description || '').replace(/^\[delegate:[^\]]*\]\s*/, '');

// The first of these words in a description decides its role: `fix review findings` is work,
// `review fix round 1` is a review. SKILL.md prescribes them for the start of a description.
const ROLE_WORDS = [
  ['re-review', /^re-?review/i],
  ['review', /^(review|audit)/i],
  ['implementer', /^(implement|fix|migrate|apply)/i],
  ['research', /^research/i],
  ['locator', /^(locate|find)/i],
];

function wordRole(r) {
  const word = /\b(re-?review|review|audit|implement|migrate|(fix|apply|research|locate|find)\b)/i.exec(taskText(r));
  return word ? ROLE_WORDS.find(([, re]) => re.test(word[0]))[0] : null;
}

// What the spawn did or declared outranks its description.
function isReviewWork(r) {
  if (r.first_review || lib.isReviewer(r.agent_type)) return true;
  if (r.retry_of != null) return false;
  if (r.reviews && r.reviews.length) return true;
  return ['review', 're-review'].includes(wordRole(r));
}

function linkGraph(recs) {
  const linked = recs.filter(hasRunBrief);
  const byBrief = new Map();
  for (const r of linked) byBrief.set(r.brief, [...(byBrief.get(r.brief) || []), r]);
  const at = (r, n) => byBrief.get(path.join(path.dirname(r.brief), `brief-${n}.md`)) || [];
  const push = (m, k, v) => m.set(k, [...(m.get(k) || []), v]);
  const reviewsOf = new Map();
  const retriesOf = new Map();
  const retries = new Set();
  for (const r of linked) {
    const { links } = r;
    if (!links) continue;
    if (isReviewWork(r)) {
      for (const work of links.reviews.flatMap((n) => at(r, n)).filter((x) => !isReviewWork(x))) push(reviewsOf, work.agent_id, { review: r, work, source: links.source });
      continue;
    }
    const answered = links.retryOf.flatMap((n) => at(r, n)).filter(isReviewWork);
    if (answered.length || (links.source === 'structured' && links.retryOf.length)) retries.add(r.agent_id);
    for (const review of answered) push(retriesOf, review.agent_id, r);
  }
  return { reviewsOf, retriesOf, retries };
}

function firstPass(recs, read = readText) {
  const { reviewsOf, retries } = linkGraph(resolveLinks(recs, read));
  const tiers = new Map();
  for (const [workId, links] of reviewsOf) {
    if (retries.has(workId)) continue;
    // shortcut: two reviews of one round (code + security in parallel) resolve to whichever logged first; group by round if that pattern grows.
    const first = links.reduce((a, b) => ((b.review.ts || '') < (a.review.ts || '') ? b : a));
    const verdict = first.review.first_review ? first.review.first_review.verdict : null;
    const version = versionOf(first.work.model);
    const t = tiers.get(version) || { n: 0, approve: 0, fix: 0, block: 0, structured: 0, inferred: 0, noLine: 0 };
    t[first.source] += 1;
    // A later review must not stand in for a first one that gave no verdict.
    if (!verdict) {
      t.noLine += 1;
    } else {
      t.n += 1;
      t[verdict] += 1;
    }
    tiers.set(version, t);
  }
  return tiers;
}

// A change is an implementer that is not itself a fix round, plus every review of it, every fix
// round answering one of those reviews, their reviews, and so on; it is approved when its latest
// review's last verdict is approve. A spawn in several changes (one review of a batch) is split
// evenly between them. Fixes the main session makes itself cost nothing here. Reviews linked to no
// implementer (the final whole-branch review) and the fix rounds answering them are in no change,
// so their spend is returned apart as `outside`. An approved change with a spawn that has no price
// or tokens is counted in `unpriced`: summed without it, it would look cheap and pull the median down.
function changeCosts(recs, read = readText) {
  const resolved = resolveLinks(recs, read);
  const { reviewsOf, retriesOf, retries } = linkGraph(resolved);
  const chains = [];
  for (const [rootId, links] of reviewsOf) {
    if (retries.has(rootId)) continue;
    const members = new Map([[rootId, links[0].work]]);
    const queue = [links[0].work];
    while (queue.length) {
      const x = queue.shift();
      for (const y of [...(reviewsOf.get(x.agent_id) || []).map((l) => l.review), ...(retriesOf.get(x.agent_id) || [])]) {
        if (!members.has(y.agent_id)) {
          members.set(y.agent_id, y);
          queue.push(y);
        }
      }
    }
    chains.push({ root: links[0].work, members: [...members.values()] });
  }
  const share = new Map();
  for (const { members } of chains) for (const m of members) share.set(m.agent_id, (share.get(m.agent_id) || 0) + 1);
  const tiers = new Map();
  for (const { root, members } of chains) {
    const version = versionOf(root.model);
    const t = tiers.get(version) || { approved: [], unpriced: 0, rounds: [], open: 0, noLine: 0 };
    // shortcut: parallel reviews of one round are ordered by spawn time, so a block spawned before an approve reads as approved; group by round if that pattern appears.
    const last = members.filter(isReviewWork).sort((a, b) => (a.ts || '').localeCompare(b.ts || '')).pop();
    if (last && last.review && last.review.verdict === 'approve') {
      if (members.some((m) => costOf(m) === null)) t.unpriced += 1;
      else t.approved.push(members.reduce((sum, m) => sum + costOf(m) / share.get(m.agent_id), 0));
      // Each fix round is checked by a re-review, a new agent or the reviewer resumed by SendMessage.
      t.rounds.push(members.filter(isReviewWork).reduce((sum, m) => sum + 1 + (m.resumes || 0), 0) - 1);
    } else if (last && last.review) {
      t.open += 1;
    } else {
      t.noLine += 1;
    }
    tiers.set(version, t);
  }
  const loose = resolved.filter((r) => hasRunBrief(r) && (isReviewWork(r) || retries.has(r.agent_id)) && !share.has(r.agent_id));
  const outside = { n: loose.length, cost: 0, unpriced: 0 };
  for (const r of loose) addCost(outside, r);
  return { tiers, outside };
}

function changeCostLines(recs) {
  const { tiers: byVersion, outside } = changeCosts(recs);
  const tiers = [...byVersion.entries()].sort((a, b) => b[1].rounds.length - a[1].rounds.length);
  const outsideLine = outside.n ? [`- review and fix-round spend in no change: ${spend(outside)} over ${outside.n} spawns (final whole-branch reviews, reviews linked to no implementer, and the fix rounds answering them)`] : [];
  if (!tiers.length) return ['- no approved change linked yet', ...outsideLine];
  return [...tiers.map(([version, t]) => {
    const n = t.rounds.length;
    const open = `not approved: ${t.open} ending on fix or block, ${t.noLine} ending on a review with no REVIEW line`;
    if (!n) return `- ${version}: 0 approved; ${open}`;
    const mean = t.approved.reduce((a, b) => a + b, 0) / t.approved.length;
    const cost = t.approved.length ? `median $${median(t.approved).toFixed(2)} per change (mean $${mean.toFixed(2)})${t.unpriced ? `, ${t.unpriced} n/a` : ''}` : 'cost n/a';
    return `- ${version}: ${n} approved, ${cost}, median ${median(t.rounds)} fix rounds; ${open}`;
  }), ...outsideLine];
}

function firstPassLines(recs) {
  const tiers = [...firstPass(recs).entries()].sort((a, b) => b[1].n - a[1].n);
  if (!tiers.length) return ['- no review linked to an implementer yet'];
  return tiers.map(([version, t]) => `- ${version}: ${t.approve}/${t.n} approved on first review (${t.n ? `${Math.round((t.approve / t.n) * 100)}%` : 'n/a'}), `
    + `fix ${t.fix}, block ${t.block}; links ${t.structured} declared, ${t.inferred} inferred`
    + `${t.noLine ? `; ${t.noLine} more whose first review has no REVIEW line` : ''}`);
}

function claimLines(recs) {
  const measured = recs.filter((r) => Array.isArray(r.claims));
  if (!measured.length) return ['- not recorded yet (log lines before 0.1.8 carry no claims)'];
  const claimed = measured.filter((r) => r.claims.length);
  const unbacked = claimed.filter((r) => r.unbacked && r.unbacked.length);
  const perCheck = CHECK_NAMES.map((c) => `${c} ${unbacked.filter((r) => r.unbacked.includes(c)).length}`).join(', ');
  return [`- ${claimed.length} of ${measured.length} measured replies claim a passed check; ${unbacked.length} claim one no Bash command ran: ${perCheck}`,
    ...unbacked.sort((a, b) => (b.ts || '').localeCompare(a.ts || '')).slice(0, 5)
      .map((r) => `- ${r.ts} ${r.agent_type || '?'} ${r.project} ${r.agent_id}: ${r.unbacked.join(', ')}`)];
}

// Spawns logged before the brief was recorded: the brief path is in the subagent's first prompt.
function briefsFromTranscripts(recs, projectsDir) {
  const missing = new Map(recs.filter((r) => !r.brief && isDelegate(r)).map((r) => [`agent-${r.agent_id}.jsonl`, r]));
  if (!missing.size) return;
  for (const file of walkJsonl(projectsDir)) {
    const r = missing.get(path.basename(file));
    if (!r) continue;
    try {
      const brief = lib.briefPathIn(firstPrompt(file));
      if (brief) r.brief = brief;
    } catch {
      // An unreadable transcript leaves the spawn unlinked.
    }
  }
}

function group(records, key) {
  const m = new Map();
  for (const r of records) {
    const k = r[key] || '(none)';
    const g = m.get(k) || { n: 0, cost: 0, unpriced: 0, costs: [] };
    g.n += 1;
    const c = addCost(g, r);
    if (c !== null) g.costs.push(c);
    m.set(k, g);
  }
  return [...m.entries()].sort((a, b) => b[1].cost - a[1].cost);
}

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const isInternal = (r) => !r.agent_type && /ENOENT/.test(r.parse_error || '');
const isDelegate = (r) => String(r.origin || '').startsWith('delegate:');

// Skills such as SDD write their own descriptions, so a spawn without the prefix in a
// session that also ran a prefixed spawn is counted as delegate work, not as a bypass.
function kindOf(records) {
  const delegateSessions = new Set(records.filter((r) => isDelegate(r) && r.session).map((r) => r.session));
  return (r) => {
    if (isInternal(r)) return 'internal';
    if (isDelegate(r)) return 'delegate';
    return delegateSessions.has(r.session) ? 'delegate-session' : 'unrouted';
  };
}

const LOCATOR_TYPES = /^(Explore|caveman:cavecrew-investigator)$/;
// For a description with no role word. "map" is left out: coverage maps and key maps are research,
// and counting them made locators look costly.
const ROLES = [
  ['implementer', /\bport\b|sweep|batch/i],
  ['research', /investigat|analy[sz]/i],
];

// Lines logged before descriptions were recorded have no role and stay out of the role medians.
function roleOf(r) {
  if (!r.description) return null;
  const text = taskText(r);
  if (isReviewWork(r)) return /re-?review/i.test(text) ? 're-review' : 'review';
  if (r.retry_of != null) return 'implementer';
  if (LOCATOR_TYPES.test(r.agent_type || '')) return 'locator';
  const byWord = wordRole(r);
  if (byWord) return byWord;
  const hit = ROLES.find(([, re]) => re.test(text));
  return hit ? hit[0] : 'other';
}

function buildReport(records, info) {
  const kind = kindOf(records);
  const recs = resolveLinks(records).map((r) => {
    const role = roleOf(r);
    return { ...r, originKind: kind(r), version: versionOf(r.model), roleKey: role && r.model ? `${familyOf(r.model)} ${role}` : null };
  });
  const nonInternal = recs.filter((r) => r.originKind !== 'internal');
  const fmt = (g) => `${g.n} agents, ${spend(g)}`;
  const out = [`# Delegate report (last ${info.days} days)`, '', `Subagents: ${recs.length}`, ''];
  for (const [title, key] of [['By project', 'project'], ['By model', 'model'], ['By origin', 'originKind']]) {
    out.push(`## ${title}`);
    for (const [k, g] of group(recs, key)) out.push(`- ${k}: ${fmt(g)}`);
    out.push('');
  }
  out.push('## Largest unrouted replies (context bloat)');
  nonInternal.filter((r) => r.originKind === 'unrouted' && r.reply_chars).sort((a, b) => b.reply_chars - a.reply_chars).slice(0, 5)
    .forEach((r) => out.push(`- ${r.agent_type || '?'} in ${r.project}: ${r.reply_chars} chars`));
  out.push('', '## Median cost per model (section 5 defaults need 5+ runs)');
  const medianOf = ([k, g]) => `${k}: ${g.costs.length >= 5 ? `$${median(g.costs).toFixed(2)} over ${g.costs.length}` : `needs 5, has ${g.costs.length}`}`;
  group(recs, 'model').forEach((e) => out.push(`- ${medianOf(e)}`));
  out.push('', '## Median cost per role (section 5 uses these first)');
  // The skill looks up the pooled `opus review` figure, so versions follow it instead of replacing it.
  for (const e of group(recs.filter((r) => r.roleKey), 'roleKey')) {
    const versions = group(recs.filter((r) => r.roleKey === e[0]), 'version');
    out.push(`- ${medianOf(e)}${versions.length > 1 ? ` (${versions.map(medianOf).join('; ')})` : ''}`);
  }
  out.push('', '## Review value (REVIEW lines from replies, triage lines from run ledgers)');
  out.push(...reviewValueLines(nonInternal, info.triage || new Map()));
  out.push('', '## First review of implementer work (approve on first review, per implementer model version; fix rounds left out)');
  out.push(...firstPassLines(nonInternal));
  out.push('', '## Cost per approved change (implementer + its reviews + fix rounds, per implementer model version; fix rounds are the reviews after the first, re-reviews by SendMessage logged from 0.1.6; a change the main session fixed without a re-review ends on fix)');
  out.push(...changeCostLines(nonInternal));
  out.push('', '## Unbacked check claims (a reply says tests, types, build or lint passed and its transcript ran no matching Bash command; report only: sample the cases below to measure false alarms)');
  out.push(...claimLines(nonInternal));
  const parseErrors = nonInternal.filter((r) => r.parse_error).length;
  const unroutedCost = group(recs, 'originKind').find(([k]) => k === 'unrouted');
  const total = recs.reduce((s, r) => s + (costOf(r) || 0), 0);
  out.push('', '## Health');
  out.push(`- Transcript parse errors: ${parseErrors}`);
  out.push(`- Spawns with no recorded description: ${nonInternal.filter((r) => !r.description).length}`);
  out.push(`- Sessions past the initial allowance: ${info.backstopSessions}`);
  out.push(`- Fix rounds in run ledgers: ${info.fixRounds}`);
  out.push(`- Stale state files removed: ${info.removed}`);
  const fallbackModels = [...new Set(recs.map((r) => r.model).filter((m) => m && pricedByFallback(m)))];
  out.push(`- Priced by family fallback: ${fallbackModels.length ? fallbackModels.join(', ') : 'none'}`);
  out.push('', '## Suggestions');
  if (unroutedCost && total > 0 && unroutedCost[1].cost / total > 0.5) out.push('- Most spend is unrouted: check which skills spawn agents outside delegate.');
  if (nonInternal.length && parseErrors / nonInternal.length > 0.1) out.push('- Over 10% of transcripts failed to parse: the transcript format may have changed; refresh the fixture.');
  return out.join('\n');
}

function readLog() {
  if (!fs.existsSync(lib.logPath())) return [];
  return fs.readFileSync(lib.logPath(), 'utf8').split('\n').filter(Boolean).flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
}

// --compare walks the raw Claude Code transcripts instead of the delegation log,
// because "before the workflow" predates the log entirely.
function walkJsonl(dir, depth = 0) {
  if (depth > 5) return [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files.push(...walkJsonl(p, depth + 1));
    else if (e.isFile() && e.name.endsWith('.jsonl')) files.push(p);
  }
  return files;
}

function parseFileMessages(file) {
  const perMessage = new Map();
  let firstTs = null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
    if (firstTs === null && !Number.isNaN(ts)) firstTs = ts;
    const m = entry.message;
    if (entry.type !== 'assistant' || !m || !m.usage || !m.model || m.model === '<synthetic>' || !m.id) continue;
    const out = m.usage.output_tokens || 0;
    const prev = perMessage.get(m.id);
    if (!prev || out > prev.outputTokens) perMessage.set(m.id, { id: m.id, model: m.model, usage: m.usage, timestamp: ts, outputTokens: out });
  }
  return { messages: [...perMessage.values()], firstTs };
}

function familyOf(model) {
  const m = model || '';
  if (m.includes('opus')) return 'opus';
  if (m.includes('sonnet')) return 'sonnet';
  if (m.includes('haiku')) return 'haiku';
  if (m.includes('fable')) return 'fable';
  return 'other';
}

// claude-opus-5-5[1m] is `opus 5.5`; a dated id (claude-opus-4-20250514) keeps its date out of the version.
function versionOf(model) {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?!\d)/.exec(model || '');
  return m ? `${m[1]} ${m[2]}${m[3] ? `.${m[3]}` : ''}` : familyOf(model);
}

function emptyPeriod(days) {
  return { days, mainCost: 0, subCost: 0, subCount: 0, subCosts: [], subCostByFamily: {}, mainCostByFamily: {}, unpriced: {} };
}

function addFamily(byFamily, family, cost) {
  byFamily[family] = (byFamily[family] || 0) + cost;
}

function periodFor(ts, cutoffMs, beforeStartMs) {
  if (Number.isNaN(ts)) return null;
  if (ts >= cutoffMs) return 'after';
  if (ts >= beforeStartMs) return 'before';
  return null;
}

function compareUsage(projectsDir, cutoffMs, beforeDays, nowMs) {
  const beforeStartMs = cutoffMs - beforeDays * DAY_MS;
  const periods = { before: emptyPeriod(beforeDays), after: emptyPeriod((nowMs - cutoffMs) / DAY_MS) };
  // A resumed session and a fork start with the messages of the session before them, and a subagent
  // file can sit under two sessions. A message is billed once, so each id counts once, at the largest
  // output any file holds, and for the main session when a main file holds it.
  const unique = new Map();
  const subagents = new Map();
  for (const file of walkJsonl(projectsDir)) {
    const isSub = file.includes(`${path.sep}subagents${path.sep}`);
    const { messages, firstTs } = parseFileMessages(file);
    for (const msg of messages) {
      const held = unique.get(msg.id);
      const kept = !held || msg.outputTokens > held.outputTokens ? msg : held;
      unique.set(msg.id, { ...kept, isSub: isSub && (!held || held.isSub) });
    }
    // The file name carries the agent id: the same name under two sessions is one subagent, read from its longest copy.
    const known = subagents.get(path.basename(file));
    if (isSub && (!known || messages.length > known.ids.length)) subagents.set(path.basename(file), { firstTs, ids: messages.map((msg) => msg.id) });
  }
  const costs = new Map([...unique.values()].map((msg) => [msg.id, costOf({ model: msg.model, tokens: usageOf(msg.usage) })]));
  for (const msg of unique.values()) {
    const period = periodFor(msg.timestamp, cutoffMs, beforeStartMs);
    if (!period) continue;
    const p = periods[period];
    const cost = costs.get(msg.id);
    if (cost === null) {
      p.unpriced[msg.model] = (p.unpriced[msg.model] || 0) + 1;
      continue;
    }
    if (msg.isSub) { p.subCost += cost; addFamily(p.subCostByFamily, familyOf(msg.model), cost); } else { p.mainCost += cost; addFamily(p.mainCostByFamily, familyOf(msg.model), cost); }
  }
  for (const { firstTs, ids } of subagents.values()) {
    const period = periodFor(firstTs, cutoffMs, beforeStartMs);
    if (!period) continue;
    periods[period].subCount += 1;
    // shortcut: a fork of a subagent still carries its parent's messages in its own figure; only what the main session holds is taken out. Upgrade if forks of subagents grow common.
    const own = ids.filter((id) => unique.get(id).isSub).map((id) => costs.get(id));
    // A partly priced total would understate the subagent, so it is left out like an unpriced one.
    if (own.length && !own.includes(null)) periods[period].subCosts.push(own.reduce((a, b) => a + b, 0));
  }
  return periods;
}

function familyShare(byFamily) {
  const total = Object.values(byFamily).reduce((s, v) => s + v, 0);
  if (!total) return 'n/a';
  return Object.entries(byFamily).sort((a, b) => b[1] - a[1]).map(([fam, c]) => `${fam} ${((c / total) * 100).toFixed(0)}%`).join(', ');
}

function renderCompare(result) {
  const header = '| period | days | main $/day | subagent $/day | subagent share % | subagents/day | median $/subagent | subagent spend by family % |';
  const sep = '|---|---|---|---|---|---|---|---|';
  const rows = ['before', 'after'].map((key) => {
    const p = result[key];
    const total = p.mainCost + p.subCost;
    const med = median(p.subCosts);
    return `| ${key} | ${p.days.toFixed(1)} | $${(p.mainCost / p.days).toFixed(2)} | $${(p.subCost / p.days).toFixed(2)} | ${total ? ((p.subCost / total) * 100).toFixed(0) : '0'}% | ${(p.subCount / p.days).toFixed(2)} | ${med === null ? 'n/a' : `$${med.toFixed(2)}`} | ${familyShare(p.subCostByFamily)} |`;
  });
  const unpriced = [...new Set([...Object.keys(result.before.unpriced), ...Object.keys(result.after.unpriced)])];
  const samples = ['before', 'after'].map((key) => `${key} ${result[key].subCosts.length} (${result[key].subCount - result[key].subCosts.length} left out)`);
  const lines = [header, sep, ...rows, ''];
  lines.push(`Median $/subagent samples: ${samples.join(', ')}. A subagent with no recorded usage of its own, or with a message from an unpriced model, is left out.`);
  lines.push(unpriced.length ? `Unpriced models seen: ${unpriced.join(', ')}` : 'Unpriced models seen: none');
  lines.push('', 'Caveat: not a controlled comparison — workload differs between periods; read it as a trend.');
  return lines.join('\n');
}

function runCompare(argv) {
  const compareArg = argv.find((a) => a === '--compare' || a.startsWith('--compare='));
  const dateStr = compareArg.includes('=') ? compareArg.slice(compareArg.indexOf('=') + 1) : null;
  const beforeDaysArg = argv.find((a) => a.startsWith('--before-days='));
  const beforeDays = beforeDaysArg ? Number(beforeDaysArg.split('=')[1]) : 14;
  let cutoffMs;
  if (dateStr) {
    cutoffMs = Date.parse(dateStr);
  } else {
    const markerPath = path.join(lib.configDir(), 'skills', 'delegate', '.delegate-installed');
    if (!fs.existsSync(markerPath)) {
      process.stderr.write('delegate report --compare: no install marker found; pass --compare=<ISO date>\n');
      process.exit(1);
    }
    cutoffMs = fs.statSync(markerPath).mtimeMs;
  }
  const projectsDir = path.join(lib.configDir(), 'projects');
  const result = compareUsage(projectsDir, cutoffMs, beforeDays, Date.now());
  process.stdout.write(`${renderCompare(result)}\n`);
}

function main(argv) {
  if (argv.some((a) => a === '--compare' || a.startsWith('--compare='))) {
    runCompare(argv);
    return;
  }
  const days = Number((argv.find((a) => a.startsWith('--days=')) || '--days=30').split('=')[1]);
  const cutoff = Date.now() - days * DAY_MS;
  const records = mergeByAgent(readLog().filter((l) => Date.parse(l.ts) >= cutoff));
  briefsFromTranscripts(records, path.join(lib.configDir(), 'projects'));
  const stateDir = path.join(lib.delegateDir(), 'state');
  const backstopSessions = countGrownSessions(stateDir, lib.readConfig());
  const removed = argv.includes('--no-cleanup') ? 0 : cleanupState(stateDir, Date.now());
  const fixRounds = countFixRounds(path.join(lib.delegateDir(), 'runs'));
  const triage = readTriage(path.join(lib.delegateDir(), 'runs'), cutoff);
  process.stdout.write(`${buildReport(records, { days, backstopSessions, fixRounds, removed, triage })}\n`);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { priceFor, costOf, versionOf, mergeByAgent, roleOf, firstPass, changeCosts, briefsFromTranscripts, parseTriageLine, readTriage, cleanupState, buildReport, compareUsage, main };
