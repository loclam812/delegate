const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { mkTmpConfig, runNode } = require('./helpers');

const HOOK = path.join(__dirname, '..', 'delegate-git-guard.js');

function run(command, { agentId = 'a1', config } = {}) {
  const dir = mkTmpConfig();
  if (config) {
    fs.mkdirSync(path.join(dir, 'delegate'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'delegate', 'config.json'), JSON.stringify(config));
  }
  const payload = { hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 's1', tool_input: { command } };
  if (agentId) payload.agent_id = agentId;
  const r = runNode(HOOK, JSON.stringify(payload), { CLAUDE_CONFIG_DIR: dir });
  assert.strictEqual(r.status, 0);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}

test('a subagent may not commit, push, stage or rewrite the working tree through git', () => {
  for (const command of [
    'git commit -m "x"',
    'git push origin main',
    'git add -A',
    'git stash',
    'git reset --hard HEAD',
    'git checkout -- src/a.js',
    'git rebase main',
    'cd repo && git -C sub commit -am x',
    'npm test; git --no-pager push',
  ]) {
    const out = run(command);
    assert.strictEqual(out && out.permissionDecision, 'deny', command);
    assert.match(out.permissionDecisionReason, /subagent/);
  }
});

test('a subagent may still read git state', () => {
  for (const command of ['git status --short', 'git diff --stat', 'git log --oneline -5', 'git show HEAD:a.js', 'echo "git commit later"']) {
    assert.strictEqual(run(command), null, command);
  }
});

test('the main session is not limited', () => {
  assert.strictEqual(run('git commit -m x', { agentId: null }), null);
});

test('gitGuard false in config turns the guard off', () => {
  assert.strictEqual(run('git push', { config: { gitGuard: false } }), null);
});

test('hooks.json runs the git guard before every Bash call', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks.json'), 'utf8')).hooks;
  const bash = hooks.PreToolUse.find((entry) => entry.matcher === 'Bash');
  assert.ok(bash && bash.hooks.some((h) => h.command.includes('delegate-git-guard.js')));
});

test('writes the first guard missed are denied too', () => {
  for (const command of [
    'git pull',
    'git rm src/a.js',
    'git mv a b',
    'git branch -D feature',
    'git update-index --assume-unchanged a.js',
    'git --git-dir .git commit -m x',
    '/usr/bin/git push',
    'git -c user.name=x commit -m y',
    'FOO=1 git stash push',
  ]) {
    const out = run(command);
    assert.strictEqual(out && out.permissionDecision, 'deny', command);
  }
});

test('read-only git and text that only mentions git pass', () => {
  for (const command of [
    'git merge-base main HEAD',
    'git stash list',
    'git stash show -p',
    'git tag -l',
    'git tag',
    'git branch --show-current',
    'git branch -a',
    'echo "git push"',
    "printf 'git commit\\n'",
    'git worktree list',
  ]) {
    assert.strictEqual(run(command), null, command);
  }
});

test('a long command line is checked fast', () => {
  const dir = mkTmpConfig();
  // The hook reports its own processor time as it exits: a clock around the spawn would count the
  // wait for a busy machine as the hook's.
  const reporter = path.join(dir, 'cpu.js');
  fs.writeFileSync(reporter, "process.on('exit', () => { const { user, system } = process.cpuUsage(); require('fs').writeSync(2, `cpu=${user + system}`); });");
  const payload = { hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 's1', agent_id: 'a1', tool_input: { command: `git ${'-c a=b '.repeat(2000)}status` } };
  const r = runNode(HOOK, JSON.stringify(payload), { CLAUDE_CONFIG_DIR: dir, NODE_OPTIONS: `--require ${JSON.stringify(reporter)}` });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
  const micros = Number(/cpu=(\d+)/.exec(r.stderr)?.[1]);
  assert.ok(micros < 3e6, `took ${micros / 1000} ms of processor time: ${r.stderr.slice(0, 200)}`);
});

// Set lookups stand in for time: the guard spends one on each option it skips, each verb it tries
// and each argument it checks, and their number does not move with the load on the machine the way
// a clock does.
function lookups(budget, fn) {
  const has = Set.prototype.has;
  let count = 0;
  Set.prototype.has = function counted(value) {
    count += 1;
    if (count > budget) throw new Error(`more than ${budget} Set lookups`);
    return has.call(this, value);
  };
  try {
    fn();
  } finally {
    Set.prototype.has = has;
  }
  return count;
}

test('a long run of words after a runner costs a bounded number of lookups', () => {
  const { writingGit: check } = require('../delegate-git-guard');
  // Each of these multiplies the texts the command is read as, and every text repeats the long segment before it.
  const manyTexts = ` ; echo 'c;d' $(e) \\"f;g\\" \\\n h`;
  const started = process.cpuUsage();
  let total = 0;
  for (const [command, expected] of [
    [`xargs git ${'branch '.repeat(24000)}-a`, true],
    [`bash -c "git log ${'branch -a '.repeat(24000)}"`, false],
    [`xargs ${'git branch -a '.repeat(24000)}`, false],
    [`bash -c "git log ${'a '.repeat(100000)}"; git push`, true],
    [`xargs ${'git 2> '.repeat(18000)}`, false],
    [`xargs ${'git -c '.repeat(28000)}`, false],
    [`xargs ${'git branch -a '.repeat(2000)}${manyTexts}`, false],
    [`xargs ${'git --attr-source '.repeat(28000)}`, false],
  ]) {
    let result;
    // The dearest of these inputs, `git branch -a` over and over, costs 27 a word.
    total += lookups(40 * command.split(/\s+/).length, () => { result = check(command); });
    assert.strictEqual(result, expected, command.slice(0, 60));
  }
  assert.ok(total > 1e6, `${total} lookups: the guard no longer works through Set lookups, so the budget above measures nothing`);
  // Processor time covers what lookups do not see, a slow pattern or a copy. Unlike the clock it
  // leaves out the wait for a busy machine; the hook itself has 5 s.
  const { user, system } = process.cpuUsage(started);
  assert.ok(user + system < 3e6, `took ${(user + system) / 1000} ms of processor time`);
});

test('git after a shell keyword, behind a quoted option value, or a ref or worktree write is denied', () => {
  for (const command of [
    'while true; do git add .; done',
    'if true; then git commit -m x; fi',
    '! git push',
    'git -C "my dir" commit -m x',
    "git -c 'user.name=A B' commit -m x",
    'git worktree remove ../wt',
    'git update-ref refs/heads/main HEAD~1',
    'git symbolic-ref HEAD refs/heads/other',
    'git bisect start',
  ]) {
    const out = run(command);
    assert.strictEqual(out && out.permissionDecision, 'deny', command);
  }
  assert.strictEqual(run('git -C "my dir" status'), null);
  assert.strictEqual(run('git worktree list'), null);
});

const { writingGit } = require('../delegate-git-guard');

const DENIED = {
  'every write verb': ['add', 'stage', 'commit', 'push', 'pull', 'reset', 'rebase', 'merge', 'cherry-pick', 'revert', 'restore', 'clean', 'checkout',
    'switch', 'am', 'apply', 'rm', 'mv', 'update-index', 'update-ref', 'symbolic-ref', 'bisect', 'checkout-index', 'read-tree'].map((verb) => `git ${verb} x`),
  stash: ['git stash', 'git stash push', 'git stash pop', 'git stash drop'],
  worktree: ['git worktree add ../wt', 'git worktree add -b topic ../wt main', 'git worktree add>/dev/null ../wt', 'git worktree remove x', 'git worktree prune', 'git worktree move a b'],
  tag: ['git tag v1', ...['-d', '--delete', '-a', '--annotate', '-s', '--sign', '-f', '--force', '-m', '-F'].map((flag) => `git tag ${flag}`)],
  branch: ['git branch new', 'git branch new main', 'git branch -dr origin/x', 'git branch --set-upstream-to=origin/m', 'git branch --track n origin/m',
    ...['-d', '-D', '--delete', '-m', '-M', '--move', '-c', '-C', '--copy', '-f', '--force', '-u', '--set-upstream-to', '--unset-upstream',
      '--edit-description', '-t'].map((flag) => `git branch ${flag}`)],
  separators: ['ls\ngit push', 'ls; git push', 'ls && git push', 'ls || git push', 'ls | git push', 'ls & git push', 'echo $(git push)',
    'echo `git push`', '(git push)', 'echo "$(git push)"', 'echo x"$(git push)"', 'out="$(cd "$DIR" && git push)"'],
  'line continuation': ['git \\\npush origin main', 'git -C . \\\ncommit -m x', 'git pu\\\nsh', 'ls && \\\ngit push'],
  'shell keywords': ['if git push; then :; fi', 'if x; then git push; fi', 'if x; then :; else git push; fi', 'while git push; do :; done',
    'for f in a; do git add f; done', '! git push', '{ git push; }'],
  quoting: ["FOO='a b' git push", 'GIT_EDITOR="vim -f" git commit', 'git "push"', 'git pu"sh"', '\\git push', 'git -c "a b" push'],
  wrappers: ['env git push', 'env -i git push', 'env -u HOME git push', 'env FOO="a b" git push', 'env -S "git push"', 'sudo -u me git push',
    'sudo --chdir d git push', 'timeout 60 git push', 'timeout -s KILL 60 git push', 'nice -n 5 git push', 'time -p git push', 'nohup git push',
    'command git push', 'exec git push', 'echo a.js | xargs git add', 'xargs -n 1 git add', 'xargs --max-args 1 git add', 'xargs -I {} git add {}',
    'sudo timeout 5 env git push'],
  redirects: ['>/dev/null git push', '2>&1 git push', '> out.txt git push', '&>log git push', '<in git commit -F -', 'sudo 2>/dev/null git push',
    'git 2>/dev/null push'],
  'shell strings': ['bash -c "git push"', "sh -c 'git commit -m x'", 'zsh -c "git push"', 'eval "git push"', 'eval git push', 'bash -lc "cd x && git push"',
    'sudo bash -c "git push"', 'xargs sh -c "git add ."', 'bash -c "sh -c \'git push\'"', 'bash -c "bash -c \\"git push\\""',
    'bash -c \'git -C "my dir" commit -m x\'', "timeout 5 git -c 'user.name=A B' push"],
  heredocs: ['bash <<EOF\ngit push\nEOF', "cat <<'EOF' | bash\ngit push\nEOF", 'bash -c "$(cat <<\'EOF\'\ngit push\nEOF\n)"',
    'gh pr create --body "$(cat <<\'EOF\'\nsay "a don\'t b"\nEOF\n)" && git commit -m \'x\''],
  'an escaped quote or space': ["GIT_AUTHOR_NAME=O\\'Brien git push", "git -C /tmp/Bob\\'s push", 'git -c user.name=O\\\'Brien commit -m "don\'t"',
    "GIT_AUTHOR_NAME=O\\'Brien git stage .", 'git -C my\\ dir push'],
  'a newline that does not continue the line': ['# note \\\ngit push', 'echo a\\\\\ngit push', '# note \\\ngit stage .'],
  'a substitution inside the call': ['git -C "$(git rev-parse --show-toplevel)" add .', 'git -C "$(pwd)" push', 'GIT_COMMITTER_DATE="$(date)" git commit -m "x"',
    'GIT_DIR=$(pwd)/.git git commit -m x', 'git -C `pwd` push', 'timeout 60 git -C "$(pwd)" push', 'git -C "$(dirname "$(pwd)")" push'],
  'an & beside a redirect': ['echo \\>& git push', 'echo \\>& git stage .', 'sudo &>/dev/null git push'],
  'more wrappers': ['gtimeout 60 git push', 'dash -c "git push"', 'ksh -c "git push"', 'stdbuf -oL git push', 'caffeinate -i git push', 'setsid git push',
    'doas git push', 'rtk git push', '/bin/bash -c "git push"', '/usr/bin/env git push', "bash -c $'git push'"],
  'a redirect with its target apart': ['git 2> /dev/null push', 'git > out push', '>& /dev/null git push'],
  'more shell keywords': ['if x; then :; elif git push; then :; fi', 'until git push; do :; done'],
  'an option that takes a value': ['--git-dir', '--work-tree', '--namespace', '--config-env'].map((option) => `git ${option} d push`),
  'quoted code that the word count hid': ['sudo -p "" bash -c "git push"', 'bash -c "git push" ""', "bash -c 'git stash' ''", 'bash -c "git add ." "" ""',
    'bash -c "GIT_EDITOR=\\"vim -f\\" git -C \\"my dir\\" commit"', 'eval git "push origin main"'],
  'a separator inside a quoted value': ['GIT_SEQUENCE_EDITOR="sed -i \'s/pick/edit/;s/a/b/\'" git rebase -i HEAD~2', 'git -c user.name="A (B)" commit -m x',
    'git -c user.name="A & B" commit -m x', 'git -C "my dir (1)" push', 'git -C "/tmp/R&D" push', 'bash -c "cd x && git -c user.name=\\"A B\\" commit -m z"'],
  'a redirect glued to the verb': ['git push>/dev/null 2>&1', 'git stash>/dev/null', 'timeout 5 git push>/dev/null', 'bash -c "git push>/dev/null 2>&1"',
    'git >& /dev/null push', 'git &>/dev/null push'],
  'more of the above': ['git -C $(pwd) \\\npush', '# note \\\ngit -C $(pwd) push', 'echo \\>& git -c user.name="A B" commit', 'xargs git add grep', 'bash -c "git branch -a -d x"',
    'git -C $(dirname $(dirname $(pwd))) push', ...['command', 'exec', 'nohup'].map((runner) => `${runner} git -c user.name="A B" commit`)],
  'a quote before or around the call that shifts the pairing': ['# Let\'s squash\nGIT_SEQUENCE_EDITOR="sed -i \'2s/pick/squash/;3s/pick/squash/\'" git rebase -i HEAD~3',
    'bash -c \'git -C "/tmp/a (b)" add -A\'', 'bash -c "git -C \'/tmp/a (b)\' add -A"', 'bash -c \'git -c user.name="A (B)" -c user.email=a@b commit -m x\'',
    'bash -c "git -c user.name=\\"A (B)\\" commit -m x"', "git -C '/a (b)' add .", 'GIT_SEQUENCE_EDITOR="sed -i \'s|pick|edit|\'" git rebase -i HEAD~2',
    'git -C "a(b" push', 'git -C "a)b" push', 'git -C "a\nb" push', 'git commit<msg.txt -F -'],
  'the clobber redirect': ['git >| /dev/null push', '>| out git push'],
  'a path named like a searcher in an assignment': ['timeout 5 env EDITOR=/bin/grep git commit'],
  'a branch flag after --sort': ['git branch --sort -d x', 'git branch --sort -D'],
  'history and sparse checkout': ['git filter-branch --tree-filter x', 'git sparse-checkout set a', 'git sparse-checkout disable'],
  'the last option the cap still reads': [`timeout 5 git ${'-x '.repeat(40)}push`],
  'submodule update': ['git submodule update', 'git submodule update --init --recursive', 'git submodule --quiet update', 'git submodule -q update', 'timeout 60 git submodule update --remote',
    'git submodule update>/dev/null 2>&1'],
  'a verb behind --attr-source and its value': ['git --attr-source HEAD push', 'git --attr-source HEAD -C sub commit -m x', 'timeout 5 git --attr-source HEAD add .',
    'git "--attr-source" HEAD push', 'xargs git --attr-source HEAD add', 'git --no-pager --attr-source HEAD push', 'git --attr-source HEAD stash', 'git --attr-source push status', 'timeout 5 git --attr-source push status',
    "env git --attr-source HEAD grep 'git add'"],
  apply: ['git apply x.patch', 'git apply --index x.patch', 'git apply --check --apply x.patch', 'git apply -R x.patch'],
};

const PASSED = ['git log', 'git status', 'git diff', 'git -C sub log', 'git stash list', 'git tag -l', 'git branch -a', 'git branch -vv',
  'git branch --show-current', 'git worktree list', 'timeout 5 git log', 'env -i git status', 'xargs grep git', 'echo git push',
  'grep -rn "git push" .', 'bash -c "git log"', 'bash script.sh', 'sudo -u git ls', '>/dev/null git log', 'git log 2>&1', 'ls > git',
  "FOO='git push' ls", 'git \\\nstatus', 'command -v git', 'npm run git-push', 'cat .gitignore',
  "find . -name '*.md' -print0 | xargs -0 grep -l 'git commit'", "git ls-files | xargs grep -ln 'git commit'", "time grep -rn 'git push' .",
  'timeout 60 rg "git add" hooks', 'xargs grep git push', 'time git log --grep add', 'timeout 10 git log --grep merge', 'timeout 30 git log -S checkout',
  'env GIT_PAGER=cat git log -- clean', 'env git help commit', 'rtk git status', 'git apply --check x.patch', 'git apply --stat x.patch',
  "git tag --sort=-creatordate --format='%(refname:short)'", 'git tag --format="%(refname)"', 'timeout 30 git log --format="%h %s" --grep merge',
  'timeout 30 git log --format="%h %s" -S commit', 'time git log --grep "merge branch"', 'rtk git log --grep "add x"', 'time git grep -n "git add"',
  "timeout 10 git grep 'git commit'", "xargs -0 git grep -n 'git add'", 'xargs egrep -l "git add"', 'xargs fgrep -l "git add"', 'xargs /usr/bin/grep -l "git add"',
  'git --work-tree push status', 'git apply --numstat x', 'git apply --summary x', 'git tag --list v1', "git log --grep '(add|commit)' --oneline",
  "timeout 20 git -C /x/y grep -n 'git commit'", 'rtk git -C dir grep -n "git add"', 'rtk git --no-pager grep -n "git push"', 'git stash "list"',
  'bash -c "git stash list"',
  'git branch --sort -committerdate', 'git branch -a --sort -authordate', 'git sparse-checkout list', 'git sparse-checkout check-rules', 'git sparse-checkout -h', 'git log >| out',
  `timeout 5 git ${'-x '.repeat(41)}push`,
  'git submodule status>/dev/null', 'git worktree list>/dev/null', 'git submodule', 'git submodule status', 'git submodule --quiet status', 'git submodule summary', 'git submodule status update',
  'git --attr-source HEAD status', 'git --attr-source HEAD log -- add', 'git --attr-source=HEAD diff', 'timeout 5 git --attr-source HEAD grep -n x',
  "git tag -l 'v*'", 'git -C "$(pwd)" status', 'git -C "$(git rev-parse --show-toplevel)" log', 'git --exec-path'];

test('each write rule and command shape counts as a git write', () => {
  for (const [rule, commands] of Object.entries(DENIED)) {
    for (const command of commands) assert.strictEqual(writingGit(command), true, `${rule}: ${JSON.stringify(command)}`);
  }
});

test('a command the first reading of this guard denied is still denied', () => {
  for (const command of ['do git branch "', "$'/usr/bin/git tag eval commit ", 'then git branch commit  \\-', 'ls >& git push', 'git --exec-path d push']) assert.strictEqual(writingGit(command), true, command);
});

test('reads and near misses are not git writes', () => {
  for (const command of PASSED) assert.strictEqual(writingGit(command), false, JSON.stringify(command));
});

test('the denial says what to do when the command only mentions git in text', () => {
  assert.match(run('cat > r.md <<EOF\ngit push\nEOF').permissionDecisionReason, /Write tool/);
});
