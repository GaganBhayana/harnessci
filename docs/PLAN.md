# HarnessCI plan

**You test your code. Now test your agent setup.**

HarnessCI is a CLI and GitHub Action that tests changes to agent configuration (skills, AGENTS.md or CLAUDE.md, MCP configs, plugins) against tasks mined from the repo's own history, and reports quality, cost and behaviour differences on the PR.

## Why

Teams change SKILL.md and AGENTS.md weekly with no idea whether their agents got better or worse. Early tools evaluate skills alone, or benchmark agents on a repo, but none gates config changes in CI across harnesses.

## Functional requirements

MVP (launch 20 Sep 2027):

1. **Detect config changes** in a PR: SKILL.md files, AGENTS.md/CLAUDE.md, `.mcp.json` and similar, plugin manifests.
2. **Task mining:** turn merged PRs that include tests into tasks (goal from PR description and linked issue, check = those tests, start state = parent commit with the source half of the diff reverted). Add hand-written YAML tasks.
3. **Runs:** execute Claude Code headless first (then Codex, OpenCode) in throwaway worktrees with the base config and the PR's config, N repeats each, within a budget.
4. **Measure:** pass rate, tokens, cost, wall time, tool and skill invocations, out-of-scope file edits, deleted tests.
5. **Report:** a PR comment with a diff table and confidence intervals; fail the check only on a statistically significant regression.
6. **Cache:** results keyed by (task, config hash, harness version, model).

Later: replay cassettes for free repeats; a skill linter (description quality, trigger overlap); a monthly public leaderboard of popular skills and plugins.

## Non-functional requirements

| Area | Requirement |
| --- | --- |
| Cost | Hard budget per PR; smoke mode (3 tasks, 1 repeat) by default |
| Statistics | Never claim a win from one run; report intervals |
| Security | Agents run with no secrets in throwaway worktrees |
| Neutrality | Adapter interface for every harness |

## Architecture

```
PR ─► config diff ─► task set (mined + YAML) ─► runner (worktree × harness × config × repeat) ─► transcript parser ─► metrics ─► stats ─► PR report
```

Pure logic in `src/config/`, `src/tasks/`, `src/transcripts/`, `src/stats/`, `src/report/`; runs on forge-core sandboxes.

- forge-core is HarnessCI's one runtime dependency, from M1 on: runs, git included, go through its sandbox `Runner` (argument arrays, no shell, a scrubbed environment, timeouts and output caps), and expected failures use its `Result` and `ForgeError`. It is not on npm, so `package.json` pins it as a Git dependency on a release tag (now `v0.1.0`) and npm builds its `dist/` through forge-core's `prepare` script. Moving to a new release means changing the tag there and in the offline setup in `CLAUDE.md`; `src/deps.test.ts` checks the two agree.
- `src/runner/worktree.ts` (`withWorktree`) gives each run a throwaway `git worktree add --detach` of a local clone in its own temp folder: start-state patch applied with `git apply`, then the config under test copied in, then the run, then `git worktree remove`, a plain delete and `git worktree prune`, whatever the run did. Refs and config paths are untrusted: a ref starting with `-` or with characters outside a commit, tag or branch name is refused before git runs, config paths may not leave the worktree, touch `.git` or go through a symlink committed in the repo, and git gets only allowlisted environment variables (default `PATH`), no system or global config and no repository hooks. A worktree shares the clone's git folder with the run: the clone's `config` and `info/attributes` are restored after every run, because a filter driver set there would run on the next checkout, but refs and objects are not isolated. Later runs see branches, tags and stashes an earlier run left, and a run can find any commit the clone holds with `git log --all`, so the clone given to mined tasks must not contain their fixes (for HC-015 to settle, since an adapter runs in whatever worktree it is given: a clone fetched up to the start commit, or a per-run clone if refs must be isolated too).
- `src/adapters/` holds one `HarnessAdapter` per harness (`types.ts`: `name`, `version()`, `run(task, worktree, limits)`). `commands.ts` has the steps every harness shares: a private `HOME`/`TMPDIR` folder per run outside the worktree, the allowlisted environment (secret-looking names refused) and the task's `setup` and `check` run as `/bin/sh -c` through the `Runner`, without the model key. `claude-code.ts` runs `claude -p` with stream-JSON output, `--max-turns`, `--max-budget-usd`, a fixed `--allowedTools` list, web tools denied and the prompt after `--`, with the model key as the one secret in its environment. Agent timeouts, non-zero exits, malformed transcripts and failed checks are statuses of a run, never errors; the check is skipped only after an agent timeout. The local runner is not an isolation boundary: the agent's `Bash` can read whatever the user running HarnessCI can, so runs belong on a throwaway machine or container until an isolating `Runner` exists.
- `src/cache/` keys run results (`key.ts`: SHA-256 over canonical JSON of the run-relevant task fields, commit, config file hashes, harness, model, settings and repeat) and stores them (`store.ts`: a `ResultCache` with `get`/`set`). The file cache keeps one JSON file per run, `.harnessci/cache/<64 hex digits>.json` holding `{ format, key, value }`, written to a temp file in the same folder and renamed into place, so readers never see half an entry and concurrent writers of one key leave one whole entry. Keys other than `sha256:` and 64 lowercase hex digits are refused, so a key never names a path. A corrupt, foreign-format, wrong-key, oversized (64 MiB default) or unreadable entry is a miss with a reported problem, never an error, and the next write replaces it (a folder at the entry's path is never removed, so writes for that key fail until it is deleted). `.harnessci` and its `cache` folder must be real folders: a symlink there, which a repository under test could commit, is refused, and entries are opened without following symlinks. Entries are believed as they are, and keys are hashes of inputs anyone can know, so whoever can write to the cache folder can plant any run's result. The cache root must therefore be a folder the code under review cannot write: HC-015 and HC-016 must not put it in a pull request's checkout (the PR could commit `.harnessci/cache/<hex>.json`, whatever `.gitignore` says) but outside it, such as the runner's temp or tool-cache folder. Users running it locally should add `.harnessci/` to `.gitignore`.
- `src/cli.ts` is the command line: `harnessci run --base <ref> --head <ref> --budget-usd <x> [--tasks <glob>] [--repeats n | --smoke] [--max-turns n] [--model id] [--cache-dir path]`, run as `node src/cli.ts run …` in the clone. `src/run/command.ts` (`runHarness`) stops with exit 0 when no agent config changed between the two commits; otherwise it loads the tasks from the **base** commit (a PR cannot make its own tasks easier), keeps 3 with 1 repeat in smoke mode (tasks tagged `smoke` first), and runs every repeat × task × side through the cache and the adapter, each side in a fresh worktree with that side's changed config files (a file the side does not have is removed). The budget is a total for fresh runs: each run gets the rest as its limit, and once it is used up the report is made from the runs so far with a message saying so; a run that reported no cost (a timeout, a malformed transcript) counts as spending its whole limit. A changed `.claude/settings*.json` that sets `env`, `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport` or `otelHeadersHelper`, or is not a JSON object, is refused before any run, because Claude Code would use it to send the model key elsewhere or run a command with it. That closes only the silent route: the head's config steers an agent whose shell has the key in its environment and network access, so run heads only from authors you would trust with the key (HC-016 skips fork PRs). Exit 1 only on a `regressed` verdict, 2 when the command cannot run. `src/run/git.ts` is the real environment: git plumbing on the clone (files read from git objects; a config path that is a symlink or not a regular file is refused) and the agent's change measured as `git diff --cached` against a tree written just before the run. The cache folder defaults to `~/.cache/harnessci` and is refused inside the repository.

## Milestones

| Milestone | Target | Scope |
| --- | --- | --- |
| M0 Foundation | Feb–Jul 2027 (rotation) | Config change detection, task model + YAML, diff splitting for task mining, transcript parsers, metrics, bootstrap intervals and significance, report renderer, skill lint rules |
| M1 Runner | Aug 2027 | Worktree runner, Claude Code adapter, cache, CLI |
| M2 Launch | 20 Sep 2027 | Action, Codex/OpenCode adapters, leaderboard v1, launch |
