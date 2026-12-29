# Configuration

What you configure today: task files, the task miner, the Claude Code, Codex and OpenCode adapters and the result cache. The `harnessci run` command takes its settings as flags; `node src/cli.ts run` with none prints them, and [PLAN.md](PLAN.md#architecture) describes them. The GitHub Action's inputs are in [action.md](action.md).

## Task files

Hand-written tasks live in `harness/tasks/`, one task per `.yml` or `.yaml` file directly in that folder (not in subfolders; dotfiles are ignored). `loadTasks` reads them; this is the example the [quick start](../README.md#quick-start) loads:

```yaml
# examples/harness/tasks/fix-date.yml
id: fix-date
title: Parse ISO dates with offsets
prompt: |
  `parseDate("2026-01-02T03:04:05+05:30")` returns the wrong hour. Fix it.
repoRef: main
setup: npm ci
check:
  command: npm test -- --test-name-pattern=parseDate
  expectExit: 0
timeoutSec: 900
tags:
  - smoke
```

| Key | Required | Rules |
| --- | --- | --- |
| `id` | yes | lowercase letters and digits separated by single `-`, `_` or `.`; at most 64 characters; unique in the repository |
| `title` | yes | one line, at most 200 characters |
| `prompt` | yes | what the agent is asked to do; at most 50,000 characters |
| `repoRef` | yes | commit, tag or branch the task starts from: letters, digits, `.`, `_`, `-` and `/`, starting with a letter or digit; at most 255 characters |
| `setup` | no | shell command run before the agent, such as `npm ci`; at most 10,000 characters |
| `check.command` | yes | shell command run after the agent; at most 10,000 characters |
| `check.expectExit` | no | exit code that means the task passed; default 0 |
| `timeoutSec` | no | the agent's wall-clock limit; default 600, at most 21,600 (6 hours) |
| `tags` | no | at most 32 labels in the `id` format, such as `smoke` |

The format is a small YAML subset, the same as SKILL.md frontmatter: no anchors, tags or flow collections (`[a, b]`), numbers as plain digits. Unknown keys are errors, so a typo such as `timeout:` is caught. Control and invisible characters are refused, because task text is untrusted and its commands run.

## Task miner

`minePullRequests(client, repo, numbers, config, options?)` turns merged PRs into candidate tasks for a person to review (see the [README](../README.md#task-mining)). `config` is the same for every PR of a repository:

| Key | Required | Meaning |
| --- | --- | --- |
| `check.command` | yes | how every mined task is checked, such as `npm test` |
| `check.expectExit` | no | default 0 |
| `setup` | no | command run before the agent |
| `timeoutSec` | no | default 600 |
| `tags` | no | added after `mined` |
| `isTest` | no | function that decides which paths are tests; default `isTestPath` |

`options.dir` sets where candidates are written (default `harness/candidates/`, which the task loader does not read). Listing merged PRs and reading linked issues (HC-013b) is **Planned**: pass the numbers of merged PRs.

## Claude Code adapter

`createClaudeCodeAdapter(options)`:

| Option | Default | Meaning |
| --- | --- | --- |
| `runner` | required | a forge-core `Runner`, created without `inheritEnv` |
| `claude` | `claude` on `PATH` | the executable |
| `model` | Claude Code's own choice | passed as `--model` |
| `allowedTools` | `Bash`, `Edit`, `Glob`, `Grep`, `Read`, `Skill`, `Task`, `TodoWrite`, `Write` | the tool allowlist; `WebFetch` and `WebSearch` are always denied |
| `modelKeyName` | `ANTHROPIC_API_KEY` | or `CLAUDE_CODE_OAUTH_TOKEN` |
| `envAllowlist` | `PATH` | names copied into the agent's environment; secret-looking names are refused |
| `parentEnv` | `process.env` | where the key and allowlisted values come from |
| `rootDir` | OS temp folder | where each run's private `HOME` and `TMPDIR` are made |
| `commandTimeoutMs` | 600,000 (10 minutes) | timeout of the task's setup and of its check |

Per-run limits are passed to `run(task, worktree, limits)`: `maxTurns`, `budgetUsd` (0.01 to 1,000) and `timeoutMs` (default the task's `timeoutSec`).

## Codex adapter

`createCodexAdapter(options)` runs `codex exec --json --color never --sandbox workspace-write --skip-git-repo-check [--model <model>] -- <prompt>` in the worktree and parses its JSONL output with `parseCodexTranscript`. `harnessci run` does not use it yet.

| Option | Default | Meaning |
| --- | --- | --- |
| `runner` | required | a forge-core `Runner`, created without `inheritEnv` |
| `codex` | `codex` on `PATH` | the executable |
| `model` | Codex's own choice | passed as `--model` |
| `modelKeyName` | `CODEX_API_KEY` | or `OPENAI_API_KEY` |
| `envAllowlist` | `PATH` | as for Claude Code; `CODEX_HOME` cannot be allowlisted |
| `parentEnv`, `rootDir`, `commandTimeoutMs` | as for Claude Code | |

Each run gets a private `HOME` with `CODEX_HOME` inside it, so no user-level Codex config is read. Codex has no turn or spending limit: every run lists `maxTurns` and `budgetUsd` in `unenforcedLimits`, and its transcript reports no cost (`costUsd` is null), so `harnessci run` would count each fresh run as spending its whole per-run budget. Nothing stops a run from spending more than that, so the counted amount is a floor, not a cap: only `timeoutMs` is enforced. The output format was taken from Codex's published `exec --json` description; `test/fixtures/codex/success.jsonl` is a sample in that format, not a live recording.

## OpenCode adapter

`createOpenCodeAdapter(options)` runs `opencode run --format json [--model <provider/model>] -- <prompt>` in the worktree and parses its JSONL output with `parseOpenCodeTranscript`. `harnessci run` does not use it yet.

| Option | Default | Meaning |
| --- | --- | --- |
| `runner` | required | a forge-core `Runner`, created without `inheritEnv` |
| `opencode` | `opencode` on `PATH` | the executable |
| `model` | OpenCode's own choice | passed as `--model`; must be `provider/model`, such as `anthropic/claude-sonnet-4-5` |
| `modelKeyName` | `ANTHROPIC_API_KEY` | or `OPENAI_API_KEY` or `OPENROUTER_API_KEY`, matching the model's provider |
| `envAllowlist` | `PATH` | as for Claude Code; `OPENCODE_*` and `XDG_*` names cannot be allowlisted |
| `parentEnv`, `rootDir`, `commandTimeoutMs` | as for Claude Code | |

Each run gets a private `HOME` with `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME` and `XDG_STATE_HOME` inside it, so no user-level OpenCode config, auth file or plugins are read; the project's own `opencode.json` and `.opencode/` folder in the worktree are the config under test. `OPENCODE_CONFIG_CONTENT` adds `OPENCODE_CONFIG_OVERRIDES` on top of it: `webfetch` and `websearch` denied, `autoupdate: false` and `share: "disabled"`. The deny is a global permission, and OpenCode lets an agent's own permissions override global ones, so a config that allows `webfetch` for an agent keeps it; the agent's shell can reach the network in any case, so treat the deny as a default, not a boundary. `--auto` is not passed, so a tool the config sets to `ask` gets no answer in a headless run. `opencode run` has no turn or spending limit flag: every run lists `maxTurns` and `budgetUsd` in `unenforcedLimits`, and only `timeoutMs` is enforced. It does report cost per step, so a finished run's transcript has a `costUsd` (a run that did not finish has none, and `harnessci run` would count its whole per-run budget). The output format was taken from OpenCode's published docs and third-party descriptions of `run --format json`; `test/fixtures/opencode/success.jsonl` is a sample in that format, not a live recording.

## Cache root

`createFileResultCache({ root })` keeps one JSON file per run in `<root>/.harnessci/cache/`. Entries are believed as they are and keys are hashes of inputs anyone can know, so whoever can write that folder can plant any run's result. Put `root` in a folder the code under review cannot write, such as the runner's temp or tool-cache folder, never in a pull request's checkout: a PR could commit `.harnessci/cache/<hex>.json` whatever `.gitignore` says. `harnessci run` keeps its cache in `--cache-dir` (an absolute path, default `~/.cache/harnessci`) and refuses one inside the repository. `createMemoryResultCache()` keeps entries in memory, for tests.
