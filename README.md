# HarnessCI

**You test your code. Now test your agent setup.**

CI for agent configs. HarnessCI tests changes to skills, AGENTS.md and MCP configs against tasks mined from your own repo's history, and reports pass rate, cost and behaviour changes on the PR.

> Status: pre-alpha, built in public. Follow progress in [docs/TASKS.md](docs/TASKS.md); the full plan is in [docs/PLAN.md](docs/PLAN.md).

## Quick start

Today HarnessCI is a library you run from a clone (Node 22.18+, see [getting started](docs/getting-started.md)). This script, [examples/quick-start.ts](examples/quick-start.ts), uses the five main steps on files in `examples/` and a recorded Claude Code transcript, so no model is called. Run it with `node examples/quick-start.ts`:

```ts
// examples/quick-start.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeRunMetrics, detectConfigChanges, lintSkills, loadSkill, loadTasks, parseClaudeTranscript, renderReport } from 'harnessci';

const here = import.meta.dirname;
const read = (path: string): string => readFileSync(join(here, path), 'utf8');

// 1. Which changed paths are agent config?
const changes = detectConfigChanges(['src/date.ts', '.claude/skills/notes/SKILL.md', 'CLAUDE.md']);
console.log('config changes:', changes.changes.map((change) => `${change.kind} ${change.path}`).join(', '));

// 2. Lint the skill.
const skill = loadSkill(read('.claude/skills/notes/SKILL.md'), { directoryName: 'notes' });
if (!skill.ok) throw new Error(skill.issues[0]?.message);
const findings = lintSkills([{ path: '.claude/skills/notes/SKILL.md', skill: skill.value }], { files: ['.claude/skills/notes/SKILL.md'] });
for (const finding of findings) console.log(`lint: ${finding.severity} ${finding.rule}: ${finding.message}`);

// 3. Load the hand-written tasks.
const tasks = loadTasks([{ path: 'harness/tasks/fix-date.yml', text: read('harness/tasks/fix-date.yml') }]);
if (!tasks.ok) throw new Error(tasks.issues[0]?.message);
console.log('tasks:', tasks.value.map((task) => task.id).join(', '));

// 4. Parse a recorded Claude Code transcript (no model is called).
const transcript = parseClaudeTranscript(read('../test/fixtures/transcripts/success.jsonl'));
if (!transcript.ok) throw new Error(transcript.issues[0]?.message);
const { summary } = transcript.value;
console.log(`transcript: completed=${summary.completed} toolCalls=${summary.toolCalls} costUsd=${summary.costUsd}`);

// 5. Render a report from runs built on that transcript: base passes 1 of 2, PR passes 2 of 2.
const run = (exitCode: number) => {
  const metrics = computeRunMetrics({ transcript: summary, diff: '', check: { exitCode, expectExit: 0 } });
  if (!metrics.ok) throw new Error(metrics.issues[0]?.message);
  return metrics.value;
};
const report = renderReport({ tasks: [{ id: 'fix-date', title: 'Parse ISO dates', base: [run(0), run(1)], head: [run(0), run(0)] }] });
if (!report.ok) throw new Error(report.issues[0]?.message);
console.log(`report verdict: ${report.value.verdict}`);
```

It prints the two config changes, three lint findings for the vague skill (two warnings and a `missing-reference` error), the task id, the transcript's summary and `report verdict: no-significant-change`: two runs a side are too few to call a change.

The `harnessci run` command (HC-015) is on `main`: in a clone, `node src/cli.ts run --base <ref> --head <ref> --budget-usd <x>` runs the tasks against both commits and prints the report (see [PLAN.md](docs/PLAN.md#architecture)); its quick start and security page (HC-021) are **Planned**. Listing merged PRs in the miner (HC-013b) and the leaderboard (HC-020) are **Planned**. The Codex adapter (`createCodexAdapter`, HC-017) and the OpenCode adapter (`createOpenCodeAdapter`, HC-018) are in the library; `harnessci run` still uses Claude Code. The GitHub Action (HC-016) runs `harnessci run` on pull requests: see [docs/action.md](docs/action.md).

More: [configuration](docs/configuration.md), [architecture](docs/architecture.md), [troubleshooting](docs/troubleshooting.md).

## Task files

Hand-written tasks live in `harness/tasks/`, one YAML file per task:

```yaml
id: fix-date-parsing
title: Parse ISO dates with offsets
prompt: |
  `parseDate("2026-01-02T03:04:05+05:30")` returns the wrong hour. Fix it.
repoRef: 3f2c1e9            # commit, tag or branch the task starts from
setup: npm ci               # optional
check:
  command: npm test -- --test-name-pattern=parseDate
  expectExit: 0             # optional, default 0
timeoutSec: 900             # optional, default 600
tags:                       # optional
  - smoke
```

Unknown keys are errors, so typos are caught. The format is a small YAML subset: no anchors, tags or flow collections (`[a, b]`).

## Task mining

HarnessCI turns merged PRs that include tests into tasks. `splitDiff` takes the PR's diff (`git diff` output or GitHub's `.diff`) and splits it by path into a test half and a source half. Test paths are files in `test/`, `tests/`, `__tests__/`, `spec/`, `testdata/`, `__snapshots__/` or SwiftPM `Tests/` folders, .NET test projects such as `Foo.Tests/`, Gradle test source sets such as `src/androidTest/`, and test file names such as `x.test.ts`, `x.cy.ts`, `test_x.py`, `tests.py`, `x_test.go`, `x_spec.rb` and `FooTest.java`; pass `isTest` to use your own rule.

- **Start state:** the merged tree with the source half undone (`startStatePatch`), which equals the parent commit plus the tests.
- **Check:** the test half (`testPatch`).

PRs with no new or changed test content, with only tests, with binary or copied source files, or that move a file between a test and a source path are rejected with a reason, as are diffs with paths that leave the repository, touch `.git` or contain control or invisible formatting characters.

`minePullRequests(client, repo, numbers, config)` turns merged PRs into candidate tasks through forge-core's GitHub client (`createGitHubRest`). For each PR number it reads the PR and its changed files, rebuilds the diff from GitHub's per-file patches (`pullRequestDiff`) and splits it. Each PR that qualifies gives three files in `harness/candidates/` (set `dir` to change it), which the task loader does not read, so nothing runs until a person reviews a candidate and moves it to `harness/tasks/`:

- `pr-<n>.yml`, a task file: the prompt quotes the PR's title and description as untrusted text, `repoRef` is the PR's base commit (`base.sha`), and the check command, `setup`, `timeoutSec` and extra tags come from the per-repo config (`{ check: { command, expectExit? }, setup?, timeoutSec?, tags?, isTest? }`); every task is tagged `mined`;
- `pr-<n>.start.patch`, the start state to apply to `repoRef`: the PR's tests, without its source change;
- `pr-<n>.check.patch`, the PR's tests.

The PR's text can only ever land in the title and prompt: values are written double-quoted with escapes, or as a `|-` block indented under `prompt:`, and every file is read back with the task loader before it is returned. Hidden characters the loader refuses (controls, bidi overrides, tag characters) become U+FFFD, titles are cut to 200 characters and descriptions so the prompt stays under the 50,000 limit. Ids are `pr-<n>` and the files carry no dates, so mining again gives the same bytes. Open PRs, PRs GitHub cannot find, PRs whose file list is cut off or whose diff is too large for the API (no `patch`), mode-only changes, PRs with a binary or empty test file (GitHub sends no data for them, and the two look the same) and PRs that do not split are skipped with reasons; an auth, rate-limit or server error stops the run. GitHub does not list file modes, so added and removed files are written as `100644`.

The start state is the base plus the tests, not the head with the source undone: the head commit holds the fix, so a run on it could get the answer back with `git diff` or `git checkout -- .`, and after a squash or rebase merge the head is not on the default branch at all. GitHub's `base.sha` is usually the merge base the files are listed against (it was for every merged PR in this repository); when the base branch moved under a PR, it may not be, the start patch may then not apply, and the runner reports that when the task runs.

forge-core v0.1.0 cannot list a repository's PRs, tell merged from closed-unmerged PRs or read issues, so for now pass the numbers of merged PRs; listing and linked issues come with HC-013b.

## Cache keys

Runs cost money, so results are cached. `cacheKey` hashes everything a run depends on into a `sha256:` key: the task's `id`, `prompt`, `setup`, `check` and `timeoutSec` (not `title` or `tags`), the full commit id its `repoRef` resolved to (a branch name moves), the config files under test, the harness name and version, the model, the runner settings that can change an outcome (max turns, per-run budget, tool allowlist) and the repeat number, so each of N repeats is cached as its own run. The values are combined as canonical JSON (RFC 8785 style: sorted keys, no whitespace), so key order and formatting never change a key. Config files are a path-to-content map in any order; their contents are hashed byte for byte, so any edit, including whitespace, line endings (CRLF versus LF) or Unicode normalisation, gives a new key. Duplicate, absolute or `..` paths and invalid fields are reported as issues.

## Transcripts

`parseClaudeTranscript` reads Claude Code's `claude -p --output-format stream-json --verbose` output and returns typed events (init, assistant text, thinking, tool calls with their inputs, tool results, per-message usage, the final result) and a summary: tokens (input, output, cache read and creation), cost, turns, duration, tool calls by name, tool errors and skills invoked through the `Skill` tool. Token totals come from the `result` line when there is one, otherwise from the assistant messages, counting each message once even though Claude Code repeats its usage on every content-block line. Blank lines are skipped and malformed lines or unknown types are reported with their line number; a run with no `result` line is flagged as unfinished. Input over 64 MiB or 200,000 lines is rejected.

## Statistics

HarnessCI compares base and PR runs with intervals, never single runs. `bootstrapPassRate`, `bootstrapMean`, `bootstrapPassRateDiff` and `bootstrapMeanDiff` return percentile bootstrap intervals (default 10,000 resamples, 95 %, linear interpolation between order statistics) for a pass rate, a mean (tokens, cost, wall time) or the head − base difference; `twoProportionTest` is the pooled two-proportion z-test with a two-sided p-value and a `smallSample` flag when a group expects fewer than 5 passes or failures. Resampling uses a seeded mulberry32 generator (`createRng`), so the same runs and seed always give the same interval. Empty samples, a single run, a confidence outside (0, 1), an iteration count outside [1, 1,000,000], non-finite values and overflowing sums come back as issues, never as NaN. So does a bootstrap of more than 100,000,000 draws (iterations × total runs or values, `MAX_DRAWS`), refused as `too-much-work` before resampling: with the default 10,000 resamples that is 10,000 runs in all, and a call at the cap takes a few seconds. Runs are treated as independent (no grouping by task), which errs towards "no significant change" as long as every task has the same number of runs in base and head; with unequal counts a different task mix alone can look like a significant change (10/12 → 2/12 from a task that always passes and one that always fails, run 10 and 2 times in base and the other way round in head, gives p ≈ 0.001), so compare equal run counts per task.

## Report

`renderReport` turns the runs of each task with the base and the PR config into the Markdown for a PR comment: a verdict, a table of pass rate and the mean cost, tokens, wall time and tool calls per run, each with the bootstrap interval of PR − base, the runs that edited files outside the task's scope and the tests runs deleted, and per-task passes in a collapsed section (at most 100 tasks). The verdict is `improved` or `regressed` only when the pass-rate change is significant both ways: the bootstrap interval excludes 0 and the two-proportion z-test gives p below 1 − confidence without its small-sample flag. Everything else, including too few runs, is `no significant change`, and only `regressed` should fail a check. Each task counts with as many runs on both sides (its first min(base, PR) runs of each) and tasks run with one config only are left out, so a side that ran an easy task more often, as after a budget stop, cannot look better; the report says how many runs were left out. Task ids, titles and the side labels are untrusted: they are flattened to one line, cut to 120 characters and escaped so they cannot break the table, add HTML or links, mention anyone or reference issues. The same runs and seed always render the same Markdown.

## Worktrees

Every run gets its own throwaway checkout. `withWorktree({ runner, repoDir, rootDir? }, { commit, startStatePatch?, config? }, run)` adds a detached `git worktree` of a local clone at `commit` in a fresh folder under `rootDir` (default: the OS temp folder), applies the start-state patch, writes the config under test (`{ path, content }` files; `content: null` removes a file) and calls `run` with the folder. The worktree is removed afterwards whether `run` returns, times out or throws. Git runs through forge-core's sandbox runner with argument arrays, a timeout per call (`gitTimeoutMs`, default 2 minutes), only the allowlisted environment variables (`envAllowlist`, default `PATH`; `GIT_*` names are refused), no system or global git config and no repository hooks. A `commit` starting with `-` or containing anything but commit, tag and branch name characters, config paths with `..`, absolute paths, `.git` or a symlinked folder on the way, a patch that does not apply and an unknown commit come back as errors; a file or symlink already at a config path is replaced, never written through. The worktree shares the clone's git folder with the run, so after each run the clone's `config` and `info/attributes` are put back as they were (a run cannot set a filter that the next checkout would execute). Refs and objects are shared and kept: branches, tags or stashes a run leaves are seen by later runs, and a run can read every commit the clone holds, so pass full commit ids and use a clone without the history tasks should not see (such as the fix of a mined PR).

## Claude Code adapter

`createClaudeCodeAdapter({ runner, claude?, model?, allowedTools?, modelKeyName?, envAllowlist?, rootDir?, commandTimeoutMs? })` returns a `HarnessAdapter` (`name`, `version()`, `run(task, worktree, limits)`), the interface every harness implements. `run` runs the task's `setup`, then `claude -p --output-format stream-json --verbose --max-turns <n> --max-budget-usd <usd> --permission-mode default --allowedTools … --disallowedTools WebFetch WebSearch -- <prompt>` in the worktree, parses its output with `parseClaudeTranscript` and runs the task's `check`. Everything goes through forge-core's sandbox runner with argument arrays: the prompt is one argument after `--`, so it is never read as an option or by a shell; `setup` and `check` are shell commands from the task file and run as `/bin/sh -c <command>`. The tool allowlist is fixed per adapter (default `Bash`, `Edit`, `Glob`, `Grep`, `Read`, `Skill`, `Task`, `TodoWrite`, `Write`) and web tools are always denied. The agent's environment is built from scratch: the allowlisted names (`envAllowlist`, default `PATH`; names that look like secrets, such as `*_TOKEN` or `*KEY*`, are refused), `HOME` and `TMPDIR` in a fresh folder outside the worktree that is removed after the run (so no user-level Claude settings, skills or memory get in), `DISABLE_AUTOUPDATER` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, and the model key (`ANTHROPIC_API_KEY`, or `CLAUDE_CODE_OAUTH_TOKEN`), which setup and check never see.

A run reports the agent's exit (`completed`, `failed` for a non-zero exit such as at the turn limit, or `timeout` past `limits.timeoutMs`, default the task's `timeoutSec`), the transcript and its status (`complete`, `incomplete` without a result line, or `malformed`), and the check (`passed`, `failed`, `timeout` past `commandTimeoutMs`, default 10 minutes, or `skipped` after an agent timeout), with masked tails of stderr and check output (setup and check keep up to 16 MiB of each stream; past that, `check.outputTruncated` is true and the tail starts with a marker, since it is then the end of the kept part, not of the output). The agent's tools inherit the model key, so its value is replaced with `[REDACTED]` in the transcript and in every tail before the run is returned. Only a run that cannot happen is an error: no model key (`UNAUTHORIZED`), a prompt that does not fit in one command-line argument (`INVALID_INPUT`, over 131,071 UTF-8 bytes or with a NUL; checked before the setup runs), `claude` not found (`NOT_FOUND`), or a failed (`UPSTREAM`) or timed-out (`TIMEOUT`) setup. `version()` parses `claude --version`. `--max-budget-usd` needs a Claude Code release that has it (2.0 or later); Claude Code checks the budget between turns, so a run can go slightly over.

## Development

Requires Node 22.18 or newer. No build step is needed for development: Node runs the TypeScript sources directly.

```sh
npm install
npm run check   # type-check + tests
```

## How this project is built

Work is planned in [docs/TASKS.md](docs/TASKS.md) and delivered in small, reviewed pull requests by an autonomous Claude pipeline that the owner supervises. See [oss-autopilot](https://github.com/GaganBhayana/oss-autopilot). AI involvement is disclosed on every commit.

## License

Apache-2.0
