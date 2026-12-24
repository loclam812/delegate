# delegate

A Claude Code plugin for the moment authorised work reaches execution. The `delegate:delegate`
skill decides whether to run inline or split the work across subagents, picks a model tier per
role, and asks before a large fan-out. Hooks back it up:

| Hook | Event | Does |
|---|---|---|
| `delegate-session-start.js` | SessionStart | tells the model to invoke the skill when execution starts |
| `delegate-guard.js` | PreToolUse, PostToolUse `Agent\|Task` | warns on (or denies) an Agent call without `model` or a locator off haiku, reminds on a missing `effort` and on a review brief without its `**Reviews:**` line; optional spawn backstop |
| `delegate-state-guard.js` | PreToolUse `Write\|Edit\|MultiEdit\|Bash` | denies writes to `~/.claude/delegate/state/`, `config.json`, `off` or the whole directory, a glob over it included (reads with `cat`, `jq`, `ls`, `grep` and the like, and copies out without `-t`, pass), so only the hooks and the user move the spawn allowance; `runs/` and `projects/` stay writable. Shell commands are checked by their text, so a path built in pieces (`cd ~/.claude && touch delegate/off`) or a glob over one file's name (`delegate/o*`) is not seen, and a command that only mentions one of these paths, in a message or a heredoc, is denied: the denial says to use the Read or Write tool for it |
| `delegate-git-guard.js` | PreToolUse `Bash` | denies a subagent `git` add, stage, commit, push, pull, reset, rebase, merge, cherry-pick, revert, restore, clean, checkout, switch, am, rm, mv, update-index, update-ref, symbolic-ref, bisect, checkout-index, read-tree, filter-branch, `submodule update`, `worktree add`, `remove`, `prune` and `move`, and the writing forms of stash, tag, branch, sparse-checkout and apply (`apply --check` and `--stat` pass), also after a git option that takes a value (`-C`, `--attr-source`) and behind `env`, `sudo`, `timeout`, `xargs`, `rtk`, `bash -c` and the like. Commands are checked by their text: git run through an alias, a script, a variable, `find -exec` or a wrapper the guard does not list (`ssh`, `watch`, `parallel`) is not seen, and a command that only mentions a git write, in a heredoc, a quoted message or a search pattern with `\|` in it, is denied with a pointer to the Write tool |
| `delegate-log.js` | PostToolUse `Agent\|Task`, PostToolUse `SendMessage`, SubagentStop | logs each subagent's usage, its brief and the briefs that brief reviews or retries, each SendMessage resume, and the checks (tests, types, build, lint) its reply says passed with no matching Bash command in its transcript to `~/.claude/delegation-log.jsonl` |
| `delegate-approval.js` | PostToolUse `AskUserQuestion` | grants the spawn budget when the user picks `Approve [delegate-approve:N]` |
| `delegate-reply-guard.js` | SubagentStop | sends a reply back once when it is over 15 lines / 2000 chars (move it into a report file) or when its brief asked for the `REVIEW verdict=` line and it has none |

Needs Node 18 or later. No npm dependencies.

## Install

```
/plugin marketplace add loclam812/delegate
/plugin install delegate@delegate
```

Restart Claude Code. Briefs and adapters are written under `~/.claude/delegate/`, and `~/.claude` is a
protected directory: Claude asks before each write there, and a `permissions.allow` rule does not
change that. At the first prompt of a session, pick "Yes, and allow Claude to edit files in its
~/.claude folder for this session". In `dontAsk` mode those writes are denied, so the skill cannot
write a brief.

## Configure

State lives in `~/.claude/delegate/` (or `$CLAUDE_CONFIG_DIR/delegate/`). Without a
`config.json` the guard only warns and the backstop is off. To tighten it, write
`~/.claude/delegate/config.json` yourself (the state guard stops Claude from editing it):

```json
{ "guardMode": "deny", "backstop": true, "initialAllowance": 5, "allowanceStep": 3 }
```

- `guardMode`: `warn` adds a reminder; `deny` blocks an Agent call without `model` or a locator
  (Explore, cavecrew-investigator) on a model other than haiku. A missing `effort` is only a reminder.
- `backstop`: once a session has spawned `initialAllowance` agents, each further spawn asks the
  user; allowing one raises the allowance by `allowanceStep`. Declining raises nothing, so a retry
  asks again.
- `gitGuard` (default `true`): a subagent's `git` writes are denied, so commits and discarded work
  stay with the parent session; set it to `false` for subagents that should commit.

Start with the default `warn` for a few days, then switch to `deny`.

A `config.json` that does not parse (a trailing comma, say) falls back to those defaults, and each
session then opens with a warning that names the fault. With the backstop on, a spawn the guard
cannot count, because the session's state file stays locked or cannot be written, asks rather
than passing unchecked.

To switch every hook off without uninstalling: `touch ~/.claude/delegate/off`.

## Use

The skill fires on its own when execution starts. To force it, type `/delegate:delegate`.
For the cost report, ask for "delegate report". Besides cost, it prints how often each
implementer model version is approved on its first review, linking a review to the work it reviews by the
`**Reviews:**` line of its brief; for older briefs without that line it reads the `report-N.md` /
`brief-N.md` names the brief cites and marks those links as inferred.
It also prints the cost per approved change, per model version: the implementer, every review of it and every fix
round answering those reviews, until the latest review approves; a review shared by several
changes is split between them. An approved change with a spawn that has no known price or no token
count stays out of the median and is shown as `n/a`. The final whole-branch review and its fix rounds belong to no one
change, so their spend is printed on its own line. Fixes the main session makes itself are not in
the log, so they are not counted.

The median cost per role pools the versions of a model family and lists each version after it.
Review value stays per family, because the triage lines it reads name only the family.

Last, it counts replies that say tests, types, build or lint passed while the agent's transcript
holds no Bash command that runs that check, and lists the latest five. This only reports: sample
those cases to measure false alarms before anything sends such a reply back.

The cost table in `SKILL.md` holds the author's medians. Once `delegate report` has 5 or more runs
for a role and model, the skill uses your medians instead.

## Migrating from the hand-installed version

If `~/.claude/hooks/delegate-*.js` are wired into your `settings.json`, remove them first, or
every hook runs twice and the backstop counts each spawn double:

```
node ~/.claude/hooks/delegate-install.js --phase=uninstall
```

That leaves `delegate-reply-guard.js` in `settings.json` (the old installer never managed it);
delete its `SubagentStop` entry by hand. Your data in `~/.claude/delegate/` stays and the plugin
reads it.

## Test

```
node --test hooks/test/*.test.js
```
