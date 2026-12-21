const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { mkTmpConfig } = require('./helpers');
const { claimedChecks, unbackedChecks, parseTranscriptUsage } = require('../delegate-transcript');

test('claimedChecks finds a claim that a check passed', () => {
  assert.deepStrictEqual(claimedChecks('Status: DONE\nAll 132 tests pass.'), ['tests']);
  assert.deepStrictEqual(claimedChecks('Tests: 12 passed, 0 failed'), ['tests']);
  assert.deepStrictEqual(claimedChecks('Verification: tsc --noEmit clean, lint passes'), ['types', 'lint']);
  assert.deepStrictEqual(claimedChecks('The build succeeds.'), ['build']);
  assert.deepStrictEqual(claimedChecks('All 149 tests pass, no regressions'), ['tests']);
  assert.deepStrictEqual(claimedChecks('Tests: 12 passed, no failures'), ['tests']);
  assert.deepStrictEqual(claimedChecks('node --test: pass 12, fail 0, skipped 0'), ['tests']);
  assert.deepStrictEqual(claimedChecks('Checks: `tsc` is clean, vitest passes (7 tests) and `task fmt` applied no fixes.'), ['tests', 'types']);
  assert.deepStrictEqual(claimedChecks('The NoAccess no-access unit tests passed.'), ['tests']);
  assert.deepStrictEqual(claimedChecks('All 12 specs passed.'), ['tests']);
  assert.deepStrictEqual(claimedChecks('Existing browser tests green.'), ['tests']);
  for (const same of ['All tests pass with no failures.', 'Tests: 12 passed 0 failed', 'Suite: pass 12 fail 0']) assert.deepStrictEqual(claimedChecks(same), ['tests'], same);
  assert.deepStrictEqual(claimedChecks('The tests pass on main and in CI.'), ['tests']);
});

test('claimedChecks skips negated, failed and unrun checks', () => {
  for (const reply of [
    'Tests not run: no runner in this repo.',
    'The new test fails without the fix.',
    'build failed on a missing export',
    'I could not run the tests, but they should pass.',
    "Typecheck wasn't run; lint passes would need eslint installed",
    'Status: DONE, files changed: 2',
    'Tests did not pass.',
    'Tests never passed locally.',
    "Tests don't pass yet.",
    'Tests may pass.',
    'Tests pass only when the e2e is skipped.',
    'Unable to get tests passing.',
    'Tests probably pass now.',
    'The build likely passes.',
    'Mutating either probably still passes the kit spec.',
    'Spec compliance: passed.',
    'Task 3 passes the spec checks.',
    'The styled wrapper passes the new props through, and the HelpCenter test proves it.',
    'The test still passes an unused `isExistSVDoctor` value in every case.',
    'The test header comment block is long, but it passes the comments gate.',
    'The report says the tests pass.',
    "I did not re-run any tests, so the report's RED/GREEN output is unverified.",
    '13 tests: 10 PASS, 3 REJECT.',
    '- **Stale row can pass:** `untilSettled` finds the row by name, not by this test.',
    '',
  ]) assert.deepStrictEqual(claimedChecks(reply), [], reply);
  assert.deepStrictEqual(claimedChecks(undefined), []);
});

test('unbackedChecks keeps the claims with no matching command', () => {
  assert.deepStrictEqual(unbackedChecks(['tests', 'types'], ['pnpm exec vitest run src/a.test.ts', 'git diff --stat']), ['types']);
  assert.deepStrictEqual(unbackedChecks(['tests'], ['node --test hooks/test/*.test.js']), []);
  assert.deepStrictEqual(unbackedChecks(['types', 'lint', 'build'], ['pnpm exec tsc --noEmit -p .', 'npx eslint src', 'pnpm build']), []);
  assert.deepStrictEqual(unbackedChecks(['tests'], ['cat src/a.test.ts']), ['tests'], 'reading a test file is not running it');
  assert.deepStrictEqual(unbackedChecks(['tests'], ['task fe:test:visual -- a.browser.test.tsx']), [], 'a task runner target named test');
  assert.deepStrictEqual(unbackedChecks(['build', 'tests'], ['gh pr checks 42']), [], 'CI results back any check');
  assert.deepStrictEqual(unbackedChecks(['tests'], ['node_modules/.bin/vitest run --project mvz']), [], 'a runner called by its path');
  assert.deepStrictEqual(unbackedChecks(['tests'], ['ls src/test/fixtures']), ['tests'], 'a test folder is not a runner');
  for (const cmd of ['grep -v test out.txt | head', 'echo test', 'git log --grep test', 'git commit -m "fix test helper"', 'cd hooks/test; ls',
    "cat > r.md <<'EOF'\nThe new test passes\nEOF", "tee r.md <<'EOF'\nnpm test passes\nEOF"]) {
    assert.deepStrictEqual(unbackedChecks(['tests'], [cmd]), ['tests'], cmd);
  }
  assert.deepStrictEqual(unbackedChecks(['lint'], ['grep eslint package.json']), ['lint']);
  assert.deepStrictEqual(unbackedChecks(['tests'], ["cat > r.md <<'EOF'\nx\nEOF\nnpm test"]), [], 'a runner after a heredoc still counts');
  for (const cmd of ['bash -c "pnpm test"', 'npm t', 'ctest --output-on-failure', './gradlew check', 'bundle exec rake spec', 'cd hooks && node --test test/*.test.js']) {
    assert.deepStrictEqual(unbackedChecks(['tests'], [cmd]), [], cmd);
  }
  assert.deepStrictEqual(unbackedChecks(['lint', 'build'], ['npx prettier --check .', 'go vet ./...', 'cargo check']), []);
});

test('parseTranscriptUsage lists the Bash commands the agent ran', () => {
  const dir = mkTmpConfig();
  const file = path.join(dir, 't.jsonl');
  const msg = (id, content) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-21T10:00:00.000Z', message: { id, model: 'claude-sonnet-5-5', content, usage: { input_tokens: 1, output_tokens: 1 } } });
  fs.writeFileSync(file, [
    msg('m1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }]),
    msg('m2', [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/a' } }]),
    msg('m3', [{ type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'tsc -p .' } }]),
  ].join('\n'));
  assert.deepStrictEqual(parseTranscriptUsage(file).commands, ['npm test', 'tsc -p .']);
});

test('parseTranscriptUsage lists the files the agent wrote or edited', () => {
  const dir = mkTmpConfig();
  const file = path.join(dir, 't.jsonl');
  const msg = (id, content) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-21T10:00:00.000Z', message: { id, model: 'claude-sonnet-5-5', content, usage: { input_tokens: 1, output_tokens: 1 } } });
  fs.writeFileSync(file, [
    msg('m1', [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: '/r/report-1.md', content: 'x' } }]),
    msg('m2', [{ type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/src/a.ts' } }, { type: 'tool_use', id: 't3', name: 'Write', input: { file_path: '/r/report-1.md' } }]),
  ].join('\n'));
  assert.deepStrictEqual(parseTranscriptUsage(file).written, ['/r/report-1.md', '/src/a.ts']);
});
