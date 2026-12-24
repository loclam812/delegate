const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { mkTmpConfig, runNode } = require('./helpers');

const HOOK = path.join(__dirname, '..', 'delegate-guard.js');

function setup(config) {
  const dir = mkTmpConfig();
  fs.mkdirSync(path.join(dir, 'delegate'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'delegate', 'config.json'), JSON.stringify(config));
  return dir;
}
let toolUseSeq = 0;
const call = (dir, input, session = 's1', toolUseId = `t${(toolUseSeq += 1)}`) => {
  const r = runNode(HOOK, JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: session, tool_use_id: toolUseId, tool_input: input }), { CLAUDE_CONFIG_DIR: dir });
  assert.strictEqual(r.status, 0);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
};
// PostToolUse fires only for a spawn that ran, so an asked spawn reaching it was approved.
const ran = (dir, toolUseId, session = 's1') => {
  const r = runNode(HOOK, JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Agent', session_id: session, tool_use_id: toolUseId, tool_input: withModel, tool_response: {} }), { CLAUDE_CONFIG_DIR: dir });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
};
const state = (dir, s = 's1') => JSON.parse(fs.readFileSync(path.join(dir, 'delegate', 'state', `${s}.json`), 'utf8'));
// The prompt points at a delegate brief, which already carries the report contract.
const withModel = { description: 'x', prompt: 'Read /runs/t/brief-1.md', subagent_type: 'general-purpose', model: 'haiku', effort: 'low' };

test('a call with a model and the backstop off has no opinion', () => {
  const dir = setup({ guardMode: 'deny', backstop: false });
  assert.strictEqual(call(dir, withModel), null);
});

test('warn mode adds the tier table as context when model is missing', () => {
  const dir = setup({ guardMode: 'warn', backstop: false });
  const out = call(dir, { description: 'x', prompt: 'Read /runs/t/brief-1.md' });
  assert.strictEqual(out.permissionDecision, undefined);
  assert.match(out.additionalContext, /pins haiku or sonnet/);
});

test('a fork call has no opinion even without a model, in deny mode with the backstop off', () => {
  const dir = setup({ guardMode: 'deny', backstop: false });
  assert.strictEqual(call(dir, { description: 'x', prompt: 'p', subagent_type: 'fork' }), null);
});

test('deny mode refuses a call without a model and does not reserve a spawn', () => {
  const dir = setup({ guardMode: 'deny', backstop: true });
  const out = call(dir, { description: 'x', prompt: 'p' });
  assert.strictEqual(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /first review of a task: opus/);
  assert.strictEqual(fs.existsSync(path.join(dir, 'delegate', 'state', 's1.json')), false);
});

test('backstop asks on the 4th spawn; approving it raises the allowance by 3, so the 7th asks again', () => {
  const dir = setup({ guardMode: 'deny', backstop: true, initialAllowance: 3 });
  for (let i = 1; i <= 3; i += 1) assert.strictEqual(call(dir, withModel), null, `spawn ${i}`);
  const ask = call(dir, withModel, 's1', 'ask-4');
  assert.strictEqual(ask.permissionDecision, 'ask');
  assert.match(ask.additionalContext, /needed the user's approval \(spawn 4, allowance was 3\)/);
  ran(dir, 'ask-4');
  assert.deepStrictEqual(state(dir), { spawned: 4, allowance: 6, pending: [] });
  assert.strictEqual(call(dir, withModel), null);
  assert.strictEqual(call(dir, withModel), null);
  assert.strictEqual(call(dir, withModel).permissionDecision, 'ask');
});

test('a declined backstop ask raises nothing, so the retry asks again', () => {
  const dir = setup({ guardMode: 'deny', backstop: true, initialAllowance: 3 });
  for (let i = 1; i <= 3; i += 1) call(dir, withModel);
  assert.strictEqual(call(dir, withModel).permissionDecision, 'ask');
  assert.strictEqual(state(dir).allowance, 3);
  assert.strictEqual(call(dir, withModel).permissionDecision, 'ask');
});

test('a spawn that ran without an ask changes nothing on completion', () => {
  const dir = setup({ guardMode: 'deny', backstop: true });
  call(dir, withModel, 's1', 'plain');
  const before = state(dir);
  ran(dir, 'plain');
  assert.deepStrictEqual(state(dir), before);
});

test('warn mode + missing model: an ask combines the tier table and the backstop line', () => {
  const dir = setup({ guardMode: 'warn', backstop: true, initialAllowance: 3 });
  const noModel = { description: 'x', prompt: 'p' };
  for (let i = 1; i <= 3; i += 1) call(dir, noModel);
  const out = call(dir, noModel);
  assert.strictEqual(out.permissionDecision, 'ask');
  assert.match(out.additionalContext, /pins haiku or sonnet/);
  assert.match(out.additionalContext, /needed the user's approval \(spawn 4, allowance was 3\)/);
});

test('a parallel burst of 4 calls produces exactly one ask', async () => {
  const dir = setup({ guardMode: 'deny', backstop: true, initialAllowance: 3 });
  const one = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir } });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('close', () => resolve(out));
    child.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: 's1', tool_use_id: `p${Math.random()}`, tool_input: withModel }));
  });
  const outs = await Promise.all([one(), one(), one(), one()]);
  assert.strictEqual(outs.filter((o) => o.includes('"ask"')).length, 1);
  assert.strictEqual(state(dir).spawned, 3);
  assert.strictEqual(state(dir).pending.length, 1);
});

test('no session_id: no opinion and no state file', () => {
  const dir = setup({ guardMode: 'deny', backstop: true });
  const r = runNode(HOOK, JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: withModel }), { CLAUDE_CONFIG_DIR: dir });
  assert.strictEqual(r.stdout, '');
  assert.strictEqual(fs.existsSync(path.join(dir, 'delegate', 'state')), false);
});

test('no tool_input: no opinion', () => {
  const dir = setup({ guardMode: 'deny', backstop: true });
  const r = runNode(HOOK, JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: 's1' }), { CLAUDE_CONFIG_DIR: dir });
  assert.strictEqual(r.stdout, '');
});

test('a lock that stays held: the backstop asks, keeps the report contract, and logs the error', () => {
  const dir = setup({ guardMode: 'deny', backstop: true });
  fs.mkdirSync(path.join(dir, 'delegate', 'state'), { recursive: true });
  const lock = path.join(dir, 'delegate', 'state', 's1.json.lock');
  fs.writeFileSync(lock, '');
  // Kept fresh so the wait ends on its deadline, not on the stale-lock takeover.
  const keeper = spawn(process.execPath, ['-e', `setInterval(() => { const t = new Date(); require('fs').utimesSync(${JSON.stringify(lock)}, t, t); }, 200)`]);
  try {
    const out = call(dir, { description: 'x', prompt: 'p', subagent_type: 'general-purpose', model: 'sonnet', effort: 'medium' });
    assert.strictEqual(out.permissionDecision, 'ask');
    assert.match(out.permissionDecisionReason, /could not be checked against its allowance/);
    assert.match(out.updatedInput.prompt, /\[report-contract\]/);
    assert.strictEqual(fs.existsSync(path.join(dir, 'delegate', 'state', 's1.json')), false);
    assert.match(fs.readFileSync(path.join(dir, 'delegate', 'hook-errors.log'), 'utf8'), /lock busy/);
  } finally {
    keeper.kill();
  }
});

test('a spawn without a brief gets the report contract appended and auto-allowed', () => {
  const dir = setup({ guardMode: 'deny', backstop: false });
  const input = { description: 'Review auth', prompt: 'review src/auth', subagent_type: 'code-reviewer', model: 'opus' };
  const out = call(dir, input, 'sess-9');
  assert.strictEqual(out.permissionDecision, 'allow');
  assert.strictEqual(out.updatedInput.model, 'opus');
  assert.strictEqual(out.updatedInput.subagent_type, 'code-reviewer');
  assert.ok(out.updatedInput.prompt.startsWith('review src/auth\n'));
  assert.match(out.updatedInput.prompt, /\[report-contract\]/);
  assert.match(out.updatedInput.prompt, new RegExp(`${dir}/delegate/reports/sess-9/t\\d+-Review_auth\\.md`));
});

test('spawns that share a description get separate report files, named by tool use id', () => {
  const dir = setup({ guardMode: 'deny', backstop: false });
  const input = { description: 'Review the accessibility of component group 1', prompt: 'p', subagent_type: 'code-reviewer', model: 'opus', effort: 'high' };
  const reportOf = (id) => /Write your full findings or change log to (\S+)/.exec(call(dir, input, 's1', id).updatedInput.prompt)[1];
  assert.strictEqual(path.basename(reportOf('toolu_01A')), 'toolu_01A-Review_the_accessibility_of_component_gr.md');
  assert.notStrictEqual(reportOf('toolu_01B'), reportOf('toolu_01C'));
});

test('the contract is not appended twice, nor to locators, read-only agents or forks', () => {
  const dir = setup({ guardMode: 'deny', backstop: false });
  const base = { description: 'x', model: 'haiku', effort: 'low' };
  assert.strictEqual(call(dir, { ...base, prompt: 'p\n[report-contract] already', subagent_type: 'general-purpose' }), null);
  for (const t of ['Explore', 'caveman:cavecrew-investigator', 'Plan', 'planner', 'architect', 'fork']) {
    assert.strictEqual(call(dir, { ...base, prompt: 'p', subagent_type: t }), null, t);
  }
});

test('a backstop ask keeps ask and still carries the contract', () => {
  const dir = setup({ guardMode: 'deny', backstop: true, initialAllowance: 0 });
  const out = call(dir, { description: 'x', prompt: 'p', subagent_type: 'general-purpose', model: 'sonnet' });
  assert.strictEqual(out.permissionDecision, 'ask');
  assert.match(out.updatedInput.prompt, /\[report-contract\]/);
  assert.match(out.additionalContext, /needed the user's approval/);
});

test('hooks.json runs the guard after an Agent call too, so an approved ask is counted', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks.json'), 'utf8')).hooks;
  const post = hooks.PostToolUse.find((entry) => entry.matcher === 'Agent|Task');
  assert.ok(post.hooks.some((h) => h.command.includes('delegate-guard.js')));
});

test('approving several asks of one burst does not compound the allowance', () => {
  const dir = setup({ guardMode: 'deny', backstop: true, initialAllowance: 3 });
  for (let i = 1; i <= 3; i += 1) call(dir, withModel);
  for (const id of ['b4', 'b5', 'b6']) assert.strictEqual(call(dir, withModel, 's1', id).permissionDecision, 'ask');
  for (const id of ['b4', 'b5', 'b6']) ran(dir, id);
  assert.deepStrictEqual(state(dir), { spawned: 6, allowance: 8, pending: [] });
});

test('a locator on a model other than haiku is denied in deny mode and warned in warn mode', () => {
  const locator = { description: 'find x', prompt: 'p', subagent_type: 'Explore', model: 'sonnet', effort: 'low' };
  const denied = call(setup({ guardMode: 'deny', backstop: false }), locator);
  assert.strictEqual(denied.permissionDecision, 'deny');
  assert.match(denied.permissionDecisionReason, /locator .*haiku/);
  const warned = call(setup({ guardMode: 'warn', backstop: false }), locator);
  assert.strictEqual(warned.permissionDecision, undefined);
  assert.match(warned.additionalContext, /locator .*haiku/);
  assert.strictEqual(call(setup({ guardMode: 'deny', backstop: false }), { ...locator, model: 'haiku' }), null);
});

test('a call without effort gets a reminder but is never denied for it', () => {
  const out = call(setup({ guardMode: 'deny', backstop: false }), { ...withModel, effort: undefined });
  assert.strictEqual(out.permissionDecision, undefined);
  assert.match(out.additionalContext, /no effort/);
  assert.strictEqual(call(setup({ guardMode: 'deny', backstop: false }), { ...withModel, effort: 'medium' }), null);
});

test('a review brief without a Reviews line gets a reminder, never a denial', () => {
  const dir = setup({ guardMode: 'deny', backstop: false });
  const brief = (name, text) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    return { ...withModel, prompt: `Read ${file} and do it.` };
  };
  const out = call(dir, brief('brief-4.md', '# Brief\n\nReply: first line `REVIEW verdict=<approve|fix|block> C=<n> H=<n> M=<n> L=<n>`\n'));
  assert.strictEqual(out.permissionDecision, undefined);
  assert.match(out.additionalContext, /\*\*Reviews:\*\*/);
  assert.match(call(dir, brief('brief-7.md', '**Reviews:** report-1.md\n\nREVIEW verdict=<approve|fix|block>\n')).additionalContext, /has no `\*\*Reviews:\*\*/);
  assert.strictEqual(call(dir, brief('brief-5.md', '**Reviews:** brief-1\n\nREVIEW verdict=<approve|fix|block>\n')), null);
  assert.strictEqual(call(dir, brief('brief-6.md', '**Reviews:** whole branch\n\nREVIEW verdict=<approve|fix|block>\n')), null);
  assert.strictEqual(call(dir, brief('brief-7.md', '# Implementer brief\n')), null);
});
