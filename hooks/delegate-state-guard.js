#!/usr/bin/env node
// PreToolUse(Write|Edit|MultiEdit|Bash): the session never writes the backstop state, the config or
// the off switch. Only the hooks move the allowance; a model that raised it, turned the backstop off
// in config.json or touched `off` would approve its own spawns. runs/ and projects/ stay writable.
const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('./delegate-lib');

const REASON = 'delegate: the backstop state, config.json and the off switch are changed only by the hooks or by the user. '
  + 'To get more spawns, ask the user with an AskUserQuestion option carrying [delegate-approve:N]. '
  + 'If this command only reads or mentions these paths, read them with the Read tool, and put text that names them into a file with the Write tool.';
const PROTECTED_CHILDREN = ['state', 'config.json', 'off'];
const READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'jq', 'ls', 'grep', 'rg', 'stat', 'wc', 'file', 'test', '[', 'diff', 'sed', 'awk']);
const PREFIXES = new Set(['env', 'command', 'sudo', 'time', 'nohup', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{']);

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A delegate directory named by its configured path, by that path under a spelling of the home or
// config directory, or by the usual `.claude/delegate`, either alone (the whole directory),
// followed by one of the protected children, or by a glob over all of them. A quote or brace may
// close before `/delegate` (`"$HOME/.claude"/delegate`). Case is ignored: macOS and Windows file
// systems do.
function protectedPattern() {
  const config = path.dirname(lib.delegateDir());
  const home = os.homedir().replace(/\/+$/, '');
  // The bound keeps a line that repeats the variable from being rescanned to its end each time.
  const configs = [escape(config), '\\.claude', '\\$\\{?CLAUDE_CONFIG_DIR\\b[^\\s/]{0,200}'];
  if (config === home || config.startsWith(home + path.sep)) configs.push(`(?:~|\\$HOME|\\$\\{HOME\\})["']?${escape(config.slice(home.length))}`);
  const roots = [escape(lib.delegateDir()), `(?:${configs.join('|')})[}"']{0,9}/delegate`];
  const children = PROTECTED_CHILDREN.map(escape).join('|');
  return new RegExp(`(?:${roots.join('|')})(?:/+(?:\\./+)*(?:${children})(?![\\w.-])|/*(?=$|[\\s'"\`;&|)<>*?[{]))`, 'i');
}

function realTarget(file) {
  let probe = path.resolve(file.replace(/^~(?=\/)/, os.homedir()));
  const rest = [];
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) {
    rest.unshift(path.basename(probe));
    probe = path.dirname(probe);
  }
  return path.join(fs.realpathSync(probe), ...rest);
}

function protectsFile(file) {
  const dir = realTarget(lib.delegateDir()).toLowerCase();
  const target = realTarget(file).toLowerCase();
  return target === dir || PROTECTED_CHILDREN.some((child) => target === path.join(dir, child) || target.startsWith(path.join(dir, child) + path.sep));
}

const REDIRECT = /^(?:\d*|&)[<>]/;

// What cp was given, without options and redirects, and up to a comment when `#` is taken for one.
function operands(tokens, hashComments) {
  const out = [];
  for (let i = 0; i < tokens.length && !(hashComments && tokens[i].startsWith('#')); i += 1) {
    if (REDIRECT.test(tokens[i])) i += /[<>!]$/.test(tokens[i]) ? 1 : 0;
    else if (!tokens[i].startsWith('-')) out.push(tokens[i]);
  }
  return out;
}

// shortcut: a segment that names a protected path passes only as a known reader without an output
// redirect into it, or as a cp without `-t` whose last argument is elsewhere; anything else (node -e,
// cd, ln, echo of a message that mentions it) is denied. Not seen: a path built in pieces, a glob over
// a child's name (`o*`), `..` in the path, a sed `w` command, a redirect into a quoted path that
// holds a space.
function segmentWrites(segment, pattern) {
  if (!pattern.test(segment)) return false;
  const tokens = segment.trim().split(/\s+/);
  let i = 0;
  while (i < tokens.length && (/^\w+=/.test(tokens[i]) || PREFIXES.has(tokens[i]))) i += 1;
  const verb = path.basename(tokens[i] || '');
  // A target ends at the next `>`, so two redirects written without a space between are both read. The second pattern is the one this guard began with, kept so that
  // nothing it caught is lost.
  const redirects = [/>>?!?\s*([^\s>]+)/g, /(?:^|[^\d&<])>>?\s*(\S+)/g].flatMap((re) => [...segment.matchAll(re)].map((m) => m[1]));
  if (redirects.some((target) => pattern.test(target))) return true;
  if (verb === 'cp') {
    const args = tokens.slice(i + 1);
    // A `#` starts a comment or sits inside a quoted name, so the destination is read both ways,
    // and as the plain last word, which is all this guard read at first.
    const last = [tokens, operands(args, true), operands(args, false)].map((given) => given[given.length - 1] || '');
    return args.some((t) => /^(-[a-zA-Z]*t|--t)/.test(t)) || [...new Set(last)].some((t) => pattern.test(t));
  }
  if (verb === 'sed') return tokens.some((t) => /^(-\w*[iI]|--i)/.test(t));
  if (verb === 'awk') return tokens.some((t) => /^--?i/.test(t));
  return !READERS.has(verb);
}

const shellWrites = (command) => {
  const pattern = protectedPattern();
  // Read as written and with backslash-newlines joined: a destination may be followed by `\` and more.
  return [...new Set([command, command.replace(/\\\n/g, '')])].some((text) => text.split(/\n|;|&&|\|\||\||&(?!>)|\$\(|`|\(|\)/).some((segment) => segmentWrites(segment, pattern)));
};

if (require.main === module) {
  lib.runHook('delegate-state-guard', (p) => {
    const input = p.tool_input || {};
    if (typeof input.file_path === 'string' && protectsFile(input.file_path)) return lib.preToolDecision('deny', REASON);
    if (typeof input.command === 'string' && shellWrites(input.command)) return lib.preToolDecision('deny', REASON);
    return null;
  });
}

module.exports = { shellWrites, protectsFile };
