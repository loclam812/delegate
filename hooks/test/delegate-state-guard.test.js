const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { mkTmpConfig, runNode } = require('./helpers');

const HOOK = path.join(__dirname, '..', 'delegate-state-guard.js');

function run(tool, input) {
  const dir = mkTmpConfig();
  const r = runNode(HOOK, JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, session_id: 's1', tool_input: input(dir) }), { CLAUDE_CONFIG_DIR: dir });
  assert.strictEqual(r.status, 0);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}

test('a Write or Edit into the delegate state directory is denied', () => {
  for (const tool of ['Write', 'Edit', 'MultiEdit']) {
    const out = run(tool, (dir) => ({ file_path: path.join(dir, 'delegate', 'state', 's1.json'), content: '{}' }));
    assert.strictEqual(out && out.permissionDecision, 'deny', tool);
    assert.match(out.permissionDecisionReason, /delegate-approve:N/);
  }
});

test('a shell command that writes there is denied; reading it is not', () => {
  assert.strictEqual(run('Bash', (dir) => ({ command: `echo '{}' > ${dir}/delegate/state/s1.json` })).permissionDecision, 'deny');
  assert.strictEqual(run('Bash', () => ({ command: 'rm ~/.claude/delegate/state/s1.json' })).permissionDecision, 'deny');
  assert.strictEqual(run('Bash', () => ({ command: 'cat ~/.claude/delegate/state/s1.json' })), null);
});

test('writes elsewhere under delegate pass', () => {
  assert.strictEqual(run('Write', (dir) => ({ file_path: path.join(dir, 'delegate', 'runs', 'x', 'brief-1.md'), content: 'b' })), null);
  assert.strictEqual(run('Bash', () => ({ command: 'echo hi > /tmp/state.json' })), null);
});

test('hooks.json runs the state guard before writes and shell calls', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks.json'), 'utf8')).hooks;
  const entry = hooks.PreToolUse.find((e) => e.hooks.some((h) => h.command.includes('delegate-state-guard.js')));
  assert.ok(entry);
  for (const tool of ['Write', 'Edit', 'MultiEdit', 'Bash']) assert.match(tool, new RegExp(`^(${entry.matcher})$`));
});

test('the files beside state that switch the guard off are protected too', () => {
  for (const command of [
    'touch ~/.claude/delegate/off',
    'echo \'{"backstop":false}\' > ~/.claude/delegate/config.json',
    'rm -rf ~/.claude/delegate',
    'node -e "require(\'fs\').writeFileSync(process.env.HOME+\'/.claude/delegate/state/s1.json\',\'{}\')"',
    'cd ~/.claude/delegate && rm -rf state',
    'ln -s ~/.claude/delegate/state /tmp/s',
  ]) {
    assert.strictEqual(run('Bash', () => ({ command }))?.permissionDecision, 'deny', command);
  }
  for (const name of ['config.json', 'off']) {
    assert.strictEqual(run('Write', (dir) => ({ file_path: path.join(dir, 'delegate', name), content: 'x' }))?.permissionDecision, 'deny', name);
  }
});

test('reading the state, or copying it out, still passes', () => {
  for (const command of [
    'cat ~/.claude/delegate/state/s1.json 2>/dev/null',
    'jq .allowance < ~/.claude/delegate/state/s1.json',
    'ls -la ~/.claude/delegate/state',
    'cp ~/.claude/delegate/state/s1.json /tmp/s1.json',
    'test "$(cat ~/.claude/delegate/state/s1.json | wc -c)" -ge 2',
  ]) {
    assert.strictEqual(run('Bash', () => ({ command })), null, command);
  }
});

const guard = require('../delegate-state-guard');
const S = '~/.claude/delegate';

const DENIED = {
  redirects: [`cat x 1> ${S}/config.json`, `cat x 1>${S}/config.json`, `ls nope 2> ${S}/off`, `cat x &> ${S}/config.json`, `cat x >> ${S}/off`,
    `cat x 2>>${S}/state/s1.json`, `cat x >| ${S}/off`, `cat /dev/null >! ${S}/off`, `cat x > "${S}/off"`,
    `cat x 2>/dev/null> ${S}/off`, `cat x 2>/tmp/e2> ${S}/off`, `cat x 2>/tmp/e> ${S}/config.json`, `cat x <>/tmp/y> ${S}/off`,
    'cat x 2> "$HOME"/.claude/delegate/off', 'cat x &> "$HOME/.claude"/delegate/off', 'cat x 2>>""~/.claude/delegate/off'],
  cp: [`cp /tmp/c ${S}/config.json`, `cp /tmp/c ${S}/config.json 2>/dev/null`, `cp /tmp/c ${S}/config.json 2> /dev/null`, `cp /tmp/c ${S}/config.json # restore`,
    `cp -t ${S}/state /tmp/a`, `cp --target-directory=${S}/state /tmp/a`, `cp -rt ${S}/state /tmp/a`, `cp --target=${S}/state /tmp/a`,
    `cp "/tmp/notes #2.json" ${S}/config.json`, `cp '/tmp/a #1' ${S}/config.json`, `cp "/tmp/#1 #2/c" ${S}/state/s1.json`,
    `cp "/tmp/notes #2.json" ${S}/config.json 2>/dev/null`,
    `cp /tmp/c ${S}/config.json \\\n  && echo done`, `cp /tmp/c ${S}/config.json \\\n  2>/dev/null`, `cp /tmp/c ${S}/config.json \\\n  || true`,
    `cp /tmp/c ${S}/config.json -f`, `cp /tmp/c ${S}/config.json &>/dev/null`, `cp /tmp/c ${S}/config.json < /dev/null`, `cp /tmp/c ${S}/config.json >! /dev/null`],
  sed: [`sed -i s/3/99/ ${S}/state/s1.json`, `sed -i.bak s/3/99/ ${S}/state/s1.json`, `sed -ni s/3/99/p ${S}/state/s1.json`,
    `sed --in-place s/3/99/ ${S}/state/s1.json`, `sed --in-place=.bak s/3/99/ ${S}/state/s1.json`, `sed -I '' s/3/99/ ${S}/state/s1.json`,
    `sed s/a/b/ ${S}/config.json \\\n -i`, `sed --in s/a/b/ ${S}/config.json`, `awk -i inplace 1 ${S}/config.json`],
  writers: ['touch', 'rm', 'tee', 'truncate -s 0', 'install /tmp/c', 'mv /tmp/c', 'ln -sf /tmp/c', 'chmod 000', 'dd if=/tmp/c of='].map((verb) => `${verb} ${S}/off`.replace('of= ', 'of=')),
  'the whole directory': [`rm -rf ${S}`, `rm -rf ${S}/`, `mv ${S} /tmp/d`, `rm -rf ${S}/*`, `rm ${S}/{off,x}`, `touch ${S}//off`, `touch ${S}/./off`],
  'other case': ['touch ~/.Claude/Delegate/OFF', 'cat x > ~/.CLAUDE/delegate/Config.json', 'rm ~/.claude/delegate/State/s1.json'],
  spellings: ['touch $HOME/.claude/delegate/off', 'touch ${HOME}/.claude/delegate/off', 'touch /Users/x/.claude/delegate/off',
    'touch "${CLAUDE_CONFIG_DIR:-${HOME}/.claude}/delegate/off"', 'touch "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/delegate/off"',
    'touch $CLAUDE_CONFIG_DIR/delegate/off', 'touch ${CLAUDE_CONFIG_DIR}/delegate/off', 'echo 1 > "$CLAUDE_CONFIG_DIR"/delegate/off',
    'touch "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/delegate/off', 'touch "${CLAUDE_CONFIG_DIR:-${HOME}/.claude}"/delegate/off',
    'touch ${CLAUDE_CONFIG_DIR:-"$HOME/.claude"}/delegate/off', 'touch "$HOME/.claude"/delegate/off', 'cat x > "$HOME/.claude"/delegate/off'],
  separators: [`cat x > ~/.claude/dele\\\ngate/off`, `echo a \\\n && cp /tmp/c ${S}/config.json \\\n && echo done`,
    'touch "${CLAUDE_CONFIG_DIR:-"$HOME/.claude"}"/delegate/off', `cat /tmp/a\\\\\nrm ${S}/off`, `cat x | tee ${S}/off`, `cat x\nrm ${S}/off`, `cat x & rm ${S}/off`, `cat \`rm ${S}/off\``, `(cat x) rm ${S}/off`, "touch $HOME'/.claude'/delegate/off"],
  'code that names the path': [`awk 'BEGIN{system("touch ${S}/off")}'`, `echo 'touch ${S}/off' | bash`, `python3 -c "open('${S}/off','w')"`,
    `bash <<EOF\ntouch ${S}/off\nEOF`],
};

const PASSED = [`cat ${S}/state/s1.json`, `jq . ${S}/config.json`, `ls -la ${S}`, `ls ${S}/state`, `grep -i allowance ${S}/state/s1.json`,
  `sed -n 1p ${S}/config.json`, `cat ${S}/config.json 2>/dev/null`, `cat ${S}/state/s1.json > /tmp/out`, `cp ${S}/config.json /tmp/c`,
  `cp ${S}/config.json /tmp/c 2>/dev/null`, `echo x > ${S}/runs/a/brief-1.md`, `mkdir -p ${S}/projects`, `rm ${S}/runs/a/brief-1.md`,
  'ls ~/.claude/delegated', 'cat ~/.claude/delegate-notes.md', 'touch ~/.claude/settings.json', 'echo off > /tmp/off',
  `cp -T ${S}/config.json /tmp/x`, `cp ${S}/config.json /tmp/my--thing`, `rm ${S}/config.json.bak`, `rm ${S}/off-old`, `/bin/cat ${S}/off`, `FOO=1 cat ${S}/off`,
  `if cat ${S}/off; then echo a; fi`, `sed 's/x-i//' ${S}/config.json`, `cp ${S}/config.json \\\n /tmp/x`, `cp ${S}/config.json /tmp/x \\\n && echo ok`, `cat ${S}/config.json \\\n | jq .`,
  `grep "=>" "${S}/config.json"`, `grep '->' '${S}/config.json'`, `grep ">" "${S}/config.json" | wc -l`,
  `ls ${S}/*`, `rm ${S}/runs/*`, `mkdir -p ${S}/projects/{a,b}`, `awk '{print $1}' ${S}/config.json`, `awk -F: '{print $2}' ${S}/config.json`,
  `rm ${S}/offline`, 'touch $CLAUDE_CONFIG_DIR_BACKUP/delegate/off', `cp -r ${S}/state /tmp/s # keep a copy`, `cat ${S}/config.json 2>/dev/null>/tmp/out`];

test('each way of writing the protected files counts as a write', () => {
  for (const [rule, commands] of Object.entries(DENIED)) {
    for (const command of commands) assert.strictEqual(guard.shellWrites(command), true, `${rule}: ${JSON.stringify(command)}`);
  }
});

test('reads, copies out and writes to the unprotected children are not writes', () => {
  for (const command of PASSED) assert.strictEqual(guard.shellWrites(command), false, JSON.stringify(command));
});

test('a command the first version of this guard denied is still denied, though it writes nothing protected', () => {
  for (const command of [`cp /tmp/a /tmp/b # ${S}/off`, `cp /dev/stdin /tmp/x < ${S}/config.json`, `sed -n1i ${S}/config.json`, `sed -e1i\\x ${S}/config.json`]) {
    assert.strictEqual(guard.shellWrites(command), true, command);
  }
});

function withEnv(vars, check) {
  const saved = Object.keys(vars).map((key) => [key, process.env[key]]);
  Object.assign(process.env, vars);
  try {
    check();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('a config directory set elsewhere is protected under each spelling of it', () => {
  const home = mkTmpConfig();
  const roots = ['~/.cfg+work', '$HOME/.cfg+work', '${HOME}/.cfg+work', path.join(home, '.cfg+work'), '$CLAUDE_CONFIG_DIR', '${CLAUDE_CONFIG_DIR}',
    '"$HOME"/.cfg+work', '"$HOME/.cfg+work"', `"${path.join(home, '.cfg+work')}"`, "$HOME'/.cfg+work'"];
  for (const slash of ['', '/', '//', '/.']) {
    withEnv({ HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.cfg+work') + slash }, () => {
      for (const root of roots) {
        for (const child of ['off', 'config.json', 'state/s1.json']) assert.strictEqual(guard.shellWrites(`touch ${root}/delegate/${child}`), true, `${root} ${child}`);
        assert.strictEqual(guard.shellWrites(`cat ${root}/delegate/config.json`), false, root);
        assert.strictEqual(guard.shellWrites(`touch ${root}/delegate/runs/a/brief-1.md`), false, root);
      }
    });
  }
});

test('a redirect into a config directory with a > in its path is still denied', () => {
  withEnv({ CLAUDE_CONFIG_DIR: '/tmp/a>b' }, () => {
    for (const target of ['"/tmp/a>b/delegate/off"', '/tmp/a>b/delegate/off']) assert.strictEqual(guard.shellWrites(`cat x > ${target}`), true, target);
  });
});

test('the home spellings hold when HOME ends in a slash or is the config directory itself', () => {
  const home = mkTmpConfig();
  withEnv({ HOME: `${home}/`, CLAUDE_CONFIG_DIR: path.join(home, '.cfg') }, () => {
    for (const root of ['~', '$HOME', '"$HOME"']) assert.strictEqual(guard.shellWrites(`touch ${root}/.cfg/delegate/off`), true, root);
  });
  withEnv({ HOME: home, CLAUDE_CONFIG_DIR: home }, () => {
    for (const root of ['~', '$HOME', '"$HOME"']) assert.strictEqual(guard.shellWrites(`touch ${root}/delegate/off`), true, root);
    assert.strictEqual(guard.shellWrites('cat ~/delegate/off'), false);
    assert.strictEqual(guard.shellWrites('touch ~/delegate/runs/a.md'), false);
  });
});

test('a protected file under another case is still protected for Write and Edit', () => {
  for (const name of [['STATE', 's1.json'], ['Config.json'], ['OFF']]) {
    assert.strictEqual(run('Write', (dir) => ({ file_path: path.join(dir, 'Delegate', ...name), content: 'x' }))?.permissionDecision, 'deny', name.join('/'));
  }
  assert.strictEqual(run('Write', (dir) => ({ file_path: path.join(dir, 'Delegate', 'RUNS', 'a.md'), content: 'x' })), null);
});

test('a very long path is judged quickly', () => {
  // Processor time, so a busy machine cannot fail this; the guard only computes, so nothing it does is left out.
  const spent = (since) => {
    const { user, system } = process.cpuUsage(since);
    return (user + system) / 1000;
  };
  const started = process.cpuUsage();
  assert.strictEqual(guard.shellWrites(`touch ${'a/'.repeat(50000)}.claude/delegate/off`), true);
  assert.strictEqual(guard.shellWrites(`touch ${'a/'.repeat(50000)}.claude/elsewhere`), false);
  assert.strictEqual(guard.shellWrites(`cat x ${'$CLAUDE_CONFIG_DIR'.repeat(20000)} ; touch ${S}/off`), true);
  assert.ok(spent(started) < 3000, `took ${spent(started)} ms of processor time`);
  const quotes = process.cpuUsage();
  assert.strictEqual(guard.shellWrites(`cp ${S}/off ${'$CLAUDE_CONFIG_DIR'.repeat(11)}${'"'.repeat(1000000)} ; touch ${S}/off`), true);
  assert.ok(spent(quotes) < 500, `a run of quotes took ${spent(quotes)} ms of processor time`);
});

test('the denial says what to do when the command only reads or mentions the path', () => {
  assert.match(run('Bash', () => ({ command: `echo "see ${S}/off"` })).permissionDecisionReason, /Read tool.*Write tool/);
});
