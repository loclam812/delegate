#!/usr/bin/env node
// PreToolUse(Bash): a subagent may not commit, push, stage or rewrite the working tree
// through git. The brief says so, but a sentence holds nothing; committing, and throwing
// away the user's uncommitted work, stay with the parent session, which asks the user.
const path = require('path');
const lib = require('./delegate-lib');

const WRITES = new Set(['add', 'stage', 'commit', 'push', 'pull', 'reset', 'rebase', 'merge', 'cherry-pick', 'revert', 'restore',
  'clean', 'checkout', 'switch', 'am', 'rm', 'mv', 'update-index', 'update-ref', 'symbolic-ref', 'bisect', 'checkout-index', 'read-tree', 'filter-branch']);
const OPTION_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
const KEYWORDS = ['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{'];
// These run what follows their own options, or a string of shell code.
const RUNNERS = new Set(['env', 'command', 'sudo', 'doas', 'exec', 'time', 'nohup', 'timeout', 'gtimeout', 'nice', 'stdbuf', 'setsid', 'caffeinate',
  'rtk', 'xargs', 'bash', 'sh', 'zsh', 'dash', 'ksh', 'eval']);
const SEARCHERS = new Set(['grep', 'egrep', 'fgrep', 'rg']);
const WORKTREE_WRITES = new Set(['remove', 'prune', 'move']);
const TAG_WRITES = new Set(['-d', '--delete', '-a', '--annotate', '-s', '--sign', '-f', '--force', '-m', '-F']);
const BRANCH_WRITES = new Set(['--delete', '--move', '--copy', '--force', '--set-upstream-to', '--unset-upstream', '--edit-description', '--track']);
const APPLY_READS = new Set(['--check', '--stat', '--numstat', '--summary']);

// After a runner every git word is tried, so the options skipped before a verb and the arguments
// read after it are capped to keep a long line linear.
const ARG_LIMIT = 40;

const isGit = (token) => path.basename(token) === 'git';
const REDIRECT = /^(?:\d*|&)[<>]/;

const WRITES_BY_ARGS = new Map([
  ['stash', (args) => !['list', 'show'].includes(args[0])],
  ['worktree', (args) => WORKTREE_WRITES.has(args[0])],
  ['tag', (args) => !args.some((a) => a === '-l' || a === '--list') && args.some((a) => TAG_WRITES.has(a) || !a.startsWith('-'))],
  ['apply', (args) => args.includes('--apply') || !args.some((a) => APPLY_READS.has(a))],
  ['sparse-checkout', (args) => !['list', 'check-rules', '-h'].includes(args[0])],
  // `--sort -committerdate` is a sort key, not a cluster of flags.
  ['branch', (args) => args.some((a, i) => BRANCH_WRITES.has(a.split('=')[0])
    || (/^-[a-zA-Z]*[dDmMcCfut]/.test(a) && !(args[i - 1] === '--sort' && a.length > 2)))
    || (args.length > 0 && args.every((a) => !a.startsWith('-')))],
]);
const writes = ({ sub, args }) => WRITES.has(sub) || (WRITES_BY_ARGS.has(sub) && WRITES_BY_ARGS.get(sub)(args));

function callAt(tokens, at, limit = Infinity) {
  let i = at + 1;
  while (i < tokens.length && i <= at + limit && (tokens[i].startsWith('-') || REDIRECT.test(tokens[i]))) {
    i += OPTION_WITH_VALUE.has(tokens[i]) || (REDIRECT.test(tokens[i]) && /[<>][&|]?$/.test(tokens[i])) ? 2 : 1;
  }
  // `push>/dev/null` is the verb with a redirect glued on.
  return { sub: tokens[i] && tokens[i].replace(/(?<=.)[<>].*/, ''), args: tokens.slice(i + 1, i + 1 + limit) };
}

// The first reading this guard had: words split on spaces, one quote taken off each end. It is
// kept beside the reading below so that the guard never denies less than it did.
const PLAIN_SPLIT = /\n|;|&&|\|\||\||&|\$\(|`|\(|\)/;
const PLAIN_PREFIXES = new Set(['env', 'command', 'sudo', 'exec', 'time', 'nohup', ...KEYWORDS]);
function plainWrites(segment) {
  const tokens = (segment.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((token) => token.replace(/^['"]|['"]$/g, ''));
  let i = 0;
  while (i < tokens.length && (/^\w+=/.test(tokens[i]) || PLAIN_PREFIXES.has(tokens[i]))) i += 1;
  return isGit(tokens[i] || '') && writes(callAt(tokens, i));
}

const bare = (token) => token.replace(/\$(?=['"])|["'\\]/g, '');

// shortcut: split on shell separators, not parsed, so quoting is not understood: text that only
// mentions a git write (a heredoc line, a search pattern with `|`, `echo` after a runner) is denied,
// and git reached through an alias, a script, a variable, `find -exec`, a runner not listed above
// or a `\n` inside `$'...'` is not seen. Upgrade to a shell parser if that bites.
function segmentWrites(segment) {
  // A quote left without its pair by the split stays in its word: `--format='%` is one option.
  const raw = segment.match(/(?:\\.|"[^"]*"|'[^']*'|[^\s"']|["'])+/g) || [];
  let i = 0;
  for (;;) {
    const token = bare(raw[i] || '');
    if (/^\w+=/.test(token) || KEYWORDS.includes(token)) i += 1;
    else if (REDIRECT.test(token)) i += /[<>][&|]?$/.test(token) ? 2 : 1;
    else break;
  }
  const tokens = raw.slice(i).map(bare);
  if (!tokens.length) return false;
  if (isGit(tokens[0])) return writes(callAt(tokens, 0));
  if (!RUNNERS.has(path.basename(tokens[0]))) return false;
  const words = tokens.flatMap((token) => token.split(/\s+/)).filter(Boolean);
  const git = words.findIndex((word) => isGit(word));
  const searching = (word) => !word.includes('=') && SEARCHERS.has(path.basename(word));
  if (git === -1 || callAt(words, git, ARG_LIMIT).sub === 'grep' || words.slice(1, git).some(searching)) return false;
  const called = (list) => list.some((word, at) => isGit(word) && writes(callAt(list, at, ARG_LIMIT)));
  if (called(tokens) || called(words)) return true;
  // Shell code in quotes loses where an option value ends once it is opened into words, so there
  // any write verb after a git word counts.
  const code = tokens.some((token) => /\s/.test(token) && token.split(/\s+/).some(isGit));
  return code && words.some((word, at) => at > git && writes({ sub: word, args: words.slice(at + 1, at + 1 + ARG_LIMIT) }));
}

const SPLIT = /\n|;|&&|\|\||(?<!>)\||(?<![<>])&(?!>)|`|\(|\)/;
const SUBSTITUTION = /\$\([^()]*\)|`[^`]*`/g;
// Quotes are paired over the whole command, and one kind at a time within a line, because an
// apostrophe in a comment or the outer quote of `bash -c "..."` shifts the first pairing.
const QUOTED = [/"[^"]*"|'[^']*'/g, /"[^"\n]*"/g, /'[^'\n]*'/g, /\\"[^"\n]*\\"/g];

// A backslash-newline joins two lines, except after a comment or an escaped backslash; a
// substitution or a quoted value with a separator in it may sit inside the call
// (`git -C "$(pwd)" push`, `git -c user.name="A (B)" commit`); quotes may be escaped inside
// `bash -c "..."`. Which holds is not known without a parser, so the command is read each way.
function texts(command) {
  let out = [command, command.replace(/\\\n/g, '')];
  for (const text of [...out]) {
    let closed = text;
    for (let depth = 0; depth < 5; depth += 1) closed = closed.replace(SUBSTITUTION, 'x');
    out.push(closed);
  }
  out = out.concat(QUOTED.flatMap((quotes) => out.map((text) => text.replace(quotes, (quoted) => (/[;&|()\n]/.test(quoted) ? 'x' : quoted)))));
  return [...new Set(out.concat(out.map((text) => text.replace(/\\(["'])/g, '$1'))))];
}

// The texts share most of their segments; reading each one once keeps a long line inside the hook's timeout.
const writingGit = (command) => command.split(PLAIN_SPLIT).some(plainWrites)
  || [...new Set(texts(command).flatMap((text) => [...text.split(SPLIT), ...text.split(PLAIN_SPLIT)]))].some(segmentWrites);

if (require.main === module) {
  lib.runHook('delegate-git-guard', (p) => {
    const command = p.tool_input && p.tool_input.command;
    if (!p.agent_id || typeof command !== 'string') return null;
    if (!lib.readConfig().gitGuard || !writingGit(command)) return null;
    return lib.preToolDecision('deny', 'delegate: a subagent does not commit, push, pull, stage, stash, reset, check out or delete with git. '
      + 'Leave the change in the working tree and say in the report what to commit; the parent session asks the user. '
      + 'If this command only mentions git in text (a heredoc, a message, a search pattern), write that text with the Write tool instead.');
  });
}

module.exports = { writingGit };
