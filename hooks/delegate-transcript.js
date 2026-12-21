// Usage totals from a subagent transcript (JSONL). The format is undocumented:
// test/fixtures/transcript-small.jsonl pins the shape seen on Claude Code 2.1.282.
// Streamed entries repeat one message's usage, so each message counts once, at its maximum.
const fs = require('fs');
const os = require('os');

const TOKEN_KEYS = ['in', 'out', 'cache_read', 'cache_write_5m', 'cache_write_1h'];

function usageOf(u) {
  const cc = u.cache_creation || {};
  return {
    in: u.input_tokens || 0,
    out: u.output_tokens || 0,
    cache_read: u.cache_read_input_tokens || 0,
    cache_write_5m: cc.ephemeral_5m_input_tokens ?? (u.cache_creation_input_tokens || 0),
    cache_write_1h: cc.ephemeral_1h_input_tokens || 0,
  };
}

function parseTranscriptUsage(file) {
  const perMessage = new Map();
  let model = null;
  let toolUses = 0;
  const commands = [];
  const written = new Set();
  let first = null;
  let last = null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
    if (!Number.isNaN(ts)) {
      first = first ?? ts;
      last = ts;
    }
    const m = entry.message;
    if (entry.type !== 'assistant' || !m) continue;
    if (m.model && m.model !== '<synthetic>') model = m.model;
    for (const block of m.content || []) {
      if (block.type !== 'tool_use') continue;
      toolUses += 1;
      if (block.name === 'Bash' && block.input && typeof block.input.command === 'string') commands.push(block.input.command);
      if (['Write', 'Edit', 'MultiEdit'].includes(block.name) && block.input && typeof block.input.file_path === 'string') written.add(block.input.file_path);
    }
    const cur = usageOf(m.usage || {});
    const id = m.id || entry.uuid;
    const prev = perMessage.get(id);
    perMessage.set(id, prev ? Object.fromEntries(TOKEN_KEYS.map((k) => [k, Math.max(prev[k], cur[k])])) : cur);
  }
  if (!perMessage.size) throw new Error('no assistant usage entries');
  const tokens = Object.fromEntries(TOKEN_KEYS.map((k) => [k, 0]));
  for (const u of perMessage.values()) for (const k of TOKEN_KEYS) tokens[k] += u[k];
  return { model, tokens, tool_uses: toolUses, duration_ms: first !== null ? last - first : null, commands, written: [...written] };
}

const HEAD_BYTES = 256 * 1024;

function head(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, HEAD_BYTES, 0));
  } finally {
    fs.closeSync(fd);
  }
}

// The prompt the subagent was spawned with: the first user entry of its transcript.
function firstPrompt(transcript) {
  for (const line of head(transcript).split('\n')) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type !== 'user' || !entry.message) continue;
    const { content } = entry.message;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.filter((part) => part && part.type === 'text').map((part) => part.text).join('\n');
  }
  return '';
}

// A reply that says a check passed, against the Bash commands the agent ran. Commands are read per
// segment, without heredoc bodies and without segments that only print, read or search, and a
// word such as `test` counts only as a whole token: `task fe:test:visual` and `bash -c "npm test"`
// run tests, `cat a.test.ts`, `grep -v test` and `git log --grep test` do not.
const TOKEN_END = '(?=$|[\\s;&|):"\'`])';
const TOKEN_START = '(?:^|[\\s;&|(:/"\'`])';
const HEREDOC_BODY = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n[\s\S]*?\n\s*\1\b/g;
const READS_ONLY = /^\s*(echo|printf|grep|rg|cat|ls|find|sed|head|tail|wc|sort|awk|mkdir|cd|which)\b|^\s*git\s/;
const runSegments = (command) => command.replace(HEREDOC_BODY, '').split(/&&|\|\||[;\n|]/).filter((seg) => seg.trim() && !READS_ONLY.test(seg));
// shortcut: any CI read backs every claim, even of a red or unrelated run; narrow it if the report shows it hides claims.
const CI_RESULTS = /\bgh (pr checks|run (view|watch))\b/;
const CHECKS = [
  ['tests', /\b(tests?|suites?)\b|\b\d+\s+specs?\b|\bspecs? pass/i,
    new RegExp(`${TOKEN_START}(test|jest|vitest|mocha|pytest|rspec|phpunit|ctest|tox|nox|e2e)${TOKEN_END}|\\bnpm t${TOKEN_END}|\\b(go|cargo) test\\b|\\bnode --test\\b|\\bplaywright test\\b|-m (pytest|unittest)\\b|\\b(make|gradlew|rake) (check|test|spec)\\b`, 'i')],
  ['types', /\btsc\b|\btype-?check\w*|\b(mypy|pyright)\b/i, /\b(tsc|vue-tsc|mypy|pyright)\b|type-?check/i],
  ['build', /\bbuild\b/i, new RegExp(`${TOKEN_START}(build|compile)${TOKEN_END}|\\b(cargo|go|docker) build\\b|\\bcargo check\\b|${TOKEN_START}make${TOKEN_END}`, 'i')],
  ['lint', /\b(lint\w*|eslint|ruff|biome|clippy)\b/i, new RegExp(`\\b(eslint|ruff|biome|clippy|stylelint|golangci-lint)\\b|\\bprettier --check\\b|\\bgo vet\\b|${TOKEN_START}lint${TOKEN_END}`, 'i')],
];
const CHECK_NAMES = CHECKS.map(([name]) => name);
// "passes the props through" uses pass with an object, which is no claim about a check.
const PASSED = /\b(pass(es|ed|ing)?\b(?!\s+(the|a|an|its|their|this|that|these|those|every|each|it|them|through|along)\b|\s+`)|green\b|succeed(s|ed)?\b|clean\b)/i;
const ZERO_COUNTS = /\b(fail\w*|skip\w*|errors?|warnings?)\s*:?\s*0\b|\b0\s+(fail\w*|skip\w*|errors?|warnings?)\b|\bno (fail\w*|errors?|warnings?|regressions?)\b/gi;
// A hedged or failed clause is no claim: "should pass", "could not run the tests", "build failed".
const NOT_A_CLAIM = /\b(not|never|fail\w*|unable|cannot|can|skip\w*|without|should|would|could|may|might|probably|likely|says|claims?|unverified)\b|\bno\b(?!-)|n't\b/i;
// A review of tests ("10 PASS, 3 REJECT") grades them; it does not say they ran.
const GRADES_TESTS = /\breject\w*/i;

// A sentence claims a check when one of its clauses holding a pass word is not hedged or failed.
function claimedChecks(text) {
  const found = new Set();
  for (const sentence of (typeof text === 'string' ? text : '').split(/\n|(?<=[.;!?])\s+/)) {
    const s = sentence.replace(ZERO_COUNTS, '');
    if (GRADES_TESTS.test(s)) continue;
    const clauses = s.split(/,|\(|\bbut\b/).filter((c) => PASSED.test(c));
    if (!clauses.length || clauses.every((c) => NOT_A_CLAIM.test(c))) continue;
    for (const [name, claim] of CHECKS) if (claim.test(s)) found.add(name);
  }
  return CHECK_NAMES.filter((name) => found.has(name));
}

function unbackedChecks(claims, commands) {
  if (commands.some((c) => CI_RESULTS.test(c))) return [];
  const segments = commands.flatMap(runSegments);
  return claims.filter((name) => !segments.some((seg) => CHECKS.find(([n]) => n === name)[2].test(seg)));
}

// The delegate report contract moves the full result into a report file, so the files the agent
// wrote and its reply names are read too; files it only names (its brief) are not.
function namedReports(reply, written) {
  const home = os.homedir();
  return written.filter((f) => reply.includes(f) || reply.includes(f.replace(home, '~'))).map((f) => {
    try {
      return head(f);
    } catch {
      return '';
    }
  }).join('\n');
}

module.exports = { parseTranscriptUsage, usageOf, firstPrompt, claimedChecks, unbackedChecks, namedReports, CHECK_NAMES };
