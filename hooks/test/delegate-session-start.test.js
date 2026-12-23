const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { mkTmpConfig, runNode } = require('./helpers');

const HOOK = path.join(__dirname, '..', 'delegate-session-start.js');
const start = (dir) => runNode(HOOK, JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's1', source: 'startup' }), { CLAUDE_CONFIG_DIR: dir });

test('session start injects the delegate trigger as additional context', () => {
  const r = start(mkTmpConfig());
  assert.strictEqual(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(out.hookSpecificOutput.additionalContext, /invoke the `delegate:delegate` skill first/);
});

test('a config.json that does not parse is reported to the user, and a valid or missing one is not', () => {
  const dir = mkTmpConfig();
  assert.strictEqual(JSON.parse(start(dir).stdout).systemMessage, undefined);
  fs.mkdirSync(path.join(dir, 'delegate'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'delegate', 'config.json'), '{"guardMode":"deny","backstop":true,}');
  const out = JSON.parse(start(dir).stdout);
  assert.match(out.systemMessage, /config\.json does not parse/);
  assert.match(out.systemMessage, /guardMode warn, backstop off/);
  assert.match(out.hookSpecificOutput.additionalContext, /invoke the `delegate:delegate` skill first/);
  fs.writeFileSync(path.join(dir, 'delegate', 'config.json'), '{"guardMode":"deny"}');
  assert.strictEqual(JSON.parse(start(dir).stdout).systemMessage, undefined);
});

test('the off switch silences session start', () => {
  const dir = mkTmpConfig();
  fs.mkdirSync(path.join(dir, 'delegate'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'delegate', 'off'), '');
  const r = start(dir);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
});

test('the trigger is injected on every way a session starts, resume included', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks.json'), 'utf8')).hooks;
  const sources = hooks.SessionStart[0].matcher.split('|');
  for (const source of ['startup', 'resume', 'clear', 'compact']) assert.ok(sources.includes(source), source);
});
