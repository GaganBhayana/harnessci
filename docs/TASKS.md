# HarnessCI tasks

Status values: `todo`, `review (PR #n)`, `done (PR #n)`, `blocked: <reason>`. Sizes: S (under 150 lines changed), M (150–400). One task per PR. M0 tasks are pure logic with no I/O.

## M0 Foundation

### HC-001 Agent config change detection
- Status: done (PR #1)
- Size: S
- Depends on: none
- Goal: `src/config/detect.ts` classifies changed paths as `skill`, `agents-md`, `claude-md`, `mcp-config`, `plugin-manifest`, `other`, using path rules (`**/SKILL.md`, `AGENTS.md`, `CLAUDE.md`, `.mcp.json`, `.claude/settings*.json`, `plugin.json`).
- Acceptance: table-driven tests with nested paths and look-alikes.

### HC-002 SKILL.md frontmatter parser and validator
- Status: done (PR #2)
- Size: S
- Depends on: none
- Goal: `src/config/skill.ts` parses YAML-subset frontmatter (`name`, `description`, other keys) and body; validates name format and description length.
- Acceptance: tests for valid, missing and malformed frontmatter.

### HC-003 Skill lint rules
- Status: done (PR #3)
- Size: M
- Depends on: HC-002
- Goal: `src/lint/skills.ts`: description says when to use the skill; no vague descriptions ("helps with stuff"); trigger overlap between skills in the same repo (word-overlap score above a threshold); body references files that exist.
- Acceptance: tests per rule with good and bad fixtures.

### HC-004 Task model and YAML loader
- Status: done (PR #4)
- Size: S
- Depends on: none
- Goal: `src/tasks/model.ts` `Task {id, title, prompt, repoRef, setup?, check: {command, expectExit}, timeoutSec, tags}` and a loader for `harness/tasks/*.yml` using a minimal YAML subset.
- Acceptance: tests for loading and validation errors.

### HC-005 Diff splitter for task mining
- Status: done (PR #6)
- Size: M
- Depends on: HC-004
- Goal: `src/tasks/split.ts` splits a unified diff into test-file and source-file halves by path rules; produces the "start state" patch (revert source half) and the "check" (test half). Rejects PRs with no tests or with only tests.
- Acceptance: tests on multi-file diff fixtures, including renames.

### HC-006 Claude Code transcript parser
- Status: done (PR #7)
- Size: M
- Depends on: none
- Goal: `src/transcripts/claude.ts` parses Claude Code stream-JSON output into events (assistant text, tool calls with names and inputs, tool results, usage) and summarises tokens, cost, tool counts and skills invoked.
- Acceptance: tests with small synthetic transcripts.

### HC-007 Behaviour metrics
- Status: done (PR #8)
- Size: S
- Depends on: HC-006
- Goal: `src/metrics.ts` computes per-run metrics: pass, tokens, cost, wall time, tool calls, files edited outside an allowed scope, tests deleted.
- Acceptance: tests from parsed transcript fixtures and diff fixtures.

### HC-008 Bootstrap confidence intervals and significance
- Status: done (PR #9)
- Size: M
- Depends on: none
- Goal: `src/stats/bootstrap.ts` with a seeded PRNG, bootstrap CI for pass-rate and mean differences, and a two-proportion test; deterministic given a seed.
- Acceptance: tests against hand-computed examples and determinism checks.

### HC-009 PR report renderer
- Status: done (PR #11)
- Size: S
- Depends on: HC-007, HC-008
- Goal: `src/report.ts` renders the base-vs-PR table with intervals, a verdict (improved, regressed, no significant change) and per-task details.
- Acceptance: snapshot tests for each verdict.

### HC-010 Result cache keys
- Status: done (PR #10)
- Size: S
- Depends on: HC-004
- Goal: `src/cache/key.ts` stable hashes of (task, config files content, harness version, model) with canonical JSON.
- Acceptance: tests that key order and whitespace don't change hashes but content does.

## M1 Runner (target Aug 2027)

Tasks that need forge-core list it as an external dependency: they wait until forge-core v0.1.0 is tagged and this repo depends on it.

### HC-011 Git worktree manager on the forge-core sandbox runner
- Status: done (PR #12)
- Size: M
- Depends on: HC-005; external: forge-core v0.1.0 tag
- Goal: `src/runner/worktree.ts` creates a throwaway worktree per run from a local clone at a given commit (`git worktree add --detach`), applies the task's start-state patch and the config under test (base or PR files copied in), and always removes the worktree afterwards, even when the run fails or times out. Every git call goes through forge-core's `Runner` with argument arrays (no shell), an empty environment plus an allowlist, and a timeout.
- Acceptance: tests against a temp repo created in the test: create, apply patch, swap config, cleanup after success, failure and timeout, and a refs value starting with `-` rejected.

### HC-012 Claude Code headless adapter
- Status: done (PR #14)
- Size: M
- Depends on: HC-006, HC-011
- Goal: `src/adapters/types.ts` defines a `HarnessAdapter` (`name`, `version()`, `run(task, worktree, limits)` returning a transcript and exit status). `src/adapters/claude-code.ts` runs `claude -p` with stream-JSON output, a max-turns and budget limit, a fixed tool allowlist and no secrets in the environment beyond the model key, then parses the transcript with HC-006 and runs the task's check command.
- Acceptance: tests with a fake `claude` executable script that prints a recorded stream-JSON transcript: pass, check failure, timeout, a malformed transcript and that the model key is the only secret passed.

### HC-013 Task miner over GitHub PR history
- Status: done (PR #13)
- Size: M
- Depends on: HC-004, HC-005; external: forge-core v0.1.0 tag
- Goal: `src/tasks/mine.ts` reads merged PRs through forge-core's GitHub client, keeps ones that change both tests and source (HC-005), and writes candidate tasks (goal from the PR title and body as untrusted text, start state, check command from a per-repo config) as YAML for a human to review; it never runs anything itself. Split: forge-core v0.1.0 cannot list a repository's PRs, tell merged from closed PRs or read an issue, so this part mines the PR numbers it is given and HC-013b adds listing and linked issues.
- Acceptance: tests with forge-core's fake HTTP client and diff fixtures: a qualifying PR, test-only and source-only PRs skipped, a PR body with hostile text kept as plain data, and stable task ids across re-runs.

### HC-013b List merged PRs and read linked issues for the miner
- Status: todo
- Size: S
- Depends on: HC-013; external: a forge-core release whose GitHub client lists a repository's pull requests with `merged_at` and reads an issue
- Goal: `minePullRequests` can list the repository's merged PRs itself (newest first, up to a limit, skipping closed-unmerged ones) instead of taking numbers, and adds the text of issues the PR body closes (`Fixes #n`, `Closes #n`, same repository only) to the prompt as untrusted text, cut to a limit. Move the forge-core pin to that release.
- Acceptance: tests with forge-core's fake HTTP client: closed-unmerged PRs skipped, the limit honoured across pages, a linked issue's text quoted in the prompt, an issue in another repository or one that cannot be read left out, and a hostile issue body kept as plain data.

### HC-014 Cache store
- Status: done (PR #16)
- Size: S
- Depends on: HC-010
- Goal: `src/cache/store.ts`: a `ResultCache` interface with a file implementation under `.harnessci/cache/` keyed by HC-010 hashes (one JSON file per run, written atomically through a temp file and rename) and an in-memory one for tests; corrupt or unreadable entries are treated as misses and reported.
- Acceptance: tests for hit, miss, a corrupt entry, concurrent writes of the same key and that a key can't name a path outside the cache folder.

### HC-015 CLI `harnessci run`
- Status: done (PR #18)
- Size: M
- Depends on: HC-009, HC-012, HC-014
- Goal: `src/cli.ts` with `harnessci run --base <ref> --head <ref> [--tasks <glob>] [--repeats n] [--budget-usd x] [--smoke]` that detects config changes, picks tasks (smoke mode: 3 tasks, 1 repeat), runs base and head configs through the adapter with the cache, and prints the HC-009 report; exits non-zero only on a significant regression. Arguments parsed with `node:util` `parseArgs`.
- Acceptance: tests with a fake adapter for no config change (exits early), a cached run, a regression (exit 1), budget exhausted (partial report, clear message) and invalid arguments.

## M2 Launch (20 Sep 2027)

Each adapter must check the harness's current non-interactive flags and output format when it is built, and record a sample as a fixture.

### HC-016 GitHub Action and PR comment
- Status: done (PR #21)
- Size: M
- Depends on: HC-015
- Goal: `action.yml` and `src/action/main.ts` run `harnessci run` for the PR's base and head, exit early when no agent config changed, post or update one sticky comment with the HC-009 report through forge-core's GitHub client, and fail the check only on a significant regression. Runs are skipped for PRs from forks, which must never receive the model key; `docs/action.md` has the workflow with minimal permissions.
- Acceptance: tests with a fake event payload, adapter and HTTP client: no change, report posted then updated, regression fails, a fork PR skipped with no key read.

### HC-017 Codex CLI adapter
- Status: done (PR #20)
- Size: M
- Depends on: HC-012
- Goal: `src/adapters/codex.ts` implements `HarnessAdapter` for Codex's non-interactive mode and parses its output into the HC-006 event types, with the same private home, scrubbed environment, limits and check step as the Claude Code adapter (`commands.ts`). Unsupported limits are reported, never silently ignored.
- Acceptance: tests with a fake executable and a recorded transcript: pass, check failure, timeout, malformed output and that the model key is the only secret passed.

### HC-018 OpenCode adapter
- Status: review (PR #23)
- Size: M
- Depends on: HC-012
- Goal: `src/adapters/opencode.ts`, the same contract as HC-017 for OpenCode's non-interactive mode.
- Acceptance: the HC-017 test cases against an OpenCode fixture.

### HC-019 `harnessci mine` and `harnessci lint` commands
- Status: todo
- Size: S
- Depends on: HC-013, HC-015
- Goal: add two subcommands to the CLI: `mine <pr numbers…>` writes HC-013 candidate tasks for review without overwriting edited files, and `lint [paths]` runs the HC-003 skill rules and exits non-zero on errors.
- Acceptance: tests with fakes for both, an existing edited task file kept, a path outside the repository refused and invalid arguments.

### HC-020 Leaderboard data and page
- Status: todo
- Size: M
- Depends on: HC-015
- Goal: `src/leaderboard/build.ts` turns result files for popular skills and plugins on a fixed task set into a versioned JSON file and a static page showing pass rate and cost with confidence intervals, the harness, model and date; entries whose intervals overlap share a rank. Names are untrusted and escaped.
- Acceptance: tests for ties, too few runs (not ranked), hostile names and that the page parses without third-party scripts.

### HC-021 Quick start and security docs
- Status: todo
- Size: S
- Depends on: HC-016
- Goal: README quick start, `docs/tasks.md` (writing tasks by hand) and `docs/security.md` (the runner is not an isolation boundary; where to run it), per PLAN.
- Acceptance: a test checks relative links and that the CLI flags named in the docs exist.

### HC-022 Run agents in the forge-core Docker runner
- Status: todo
- Size: M
- Depends on: HC-012, HC-015, HC-017; external: forge-core v0.4.0 tag (Docker runner)
- Goal: PLAN's security requirement says agents run with no secrets in throwaway worktrees, and today the local runner is not an isolation boundary. `harnessci run --sandbox docker --image <name@sha256:…>` runs the task's `setup`, the agent and the `check` through forge-core's `createDockerRunner` instead of the local runner: the worktree is the mounted work folder, the root file system is read-only, the user is non-root, the private home is inside the container, and only the agent step gets network (it must reach the model API) while `setup` and `check` run with `network: 'none'`. The image is pinned by digest and is the user's to build; `docs/security.md` (HC-021; this task creates the page if HC-021 has not landed yet) gets a sample Dockerfile for Claude Code and Codex and says plainly what is still open (the agent's network is not filtered, and the model key is in its environment). `--sandbox local` stays the default and the report says which sandbox ran. Move the forge-core pin to v0.4.0.
- Acceptance: tests with a fake `docker` CLI (as forge-core's Docker runner tests do) check the arguments for each step, network off for `setup` and `check`, the model key passed only to the agent step and only by variable name, an image without a digest refused before anything runs, and the sandbox named in the report.

### HC-023 Leaderboard task set and runs
- Status: todo
- Size: M
- Depends on: HC-015, HC-020
- Goal: HC-020 ranks result files on a fixed task set; this task makes both. `leaderboard/tasks/` holds a small fixed set of hand-written YAML tasks (HC-004 format) on public repositories pinned by commit, each with its licence and source noted, and `leaderboard/entries.json` lists the skills and plugins to compare (name, source URL pinned to a commit, and the files to install). `harnessci leaderboard run --entries <file> --budget-usd <x> --repeats n` runs every entry against the task set through the same adapter, worktree, cache and budget code as `harnessci run`, and writes one versioned result file per entry for HC-020. Entries are untrusted: an entry's files may only land in its config paths (the HC-011 path rules), and a source that is not `https` or not pinned to a commit is refused.
- Acceptance: tests with a fake adapter for a full run of two entries, the budget running out partway (results so far kept and marked partial), a cached rerun that makes no adapter calls, an entry with a path outside its config folder refused and an unpinned source refused.

## Documentation (owner request, 25 Dec 2026)

These two tasks belong to no milestone and do not hold up a release. The docs describe the code on `main` when the PR opens. Anything that is not built yet is labelled **Planned** with its task id, and is never shown as working. Commands and code samples in the docs must run against today's code. A chart may only show numbers that a command in this repository printed, with that command, the commit and the date under the chart; with no measured data, there is no chart.

### HC-D1 Onboarding docs
- Status: done (PR #19)
- Size: M
- Depends on: none
- Goal: a README "Quick start" that runs today's library: find agent-config changes with `detectConfigChanges`, lint skills with `lintSkills`, load task files with `loadTasks`, parse a recorded Claude Code transcript with `parseClaudeTranscript`, and render a PR report from recorded runs with `renderReport`. New pages in `docs/`, linked from the README:
  - `getting-started.md`: Node 22.18+, the forge-core Git dependency and the offline setup.
  - `configuration.md`: task files, the miner config, the Claude Code adapter options and the cache root rule.
  - `troubleshooting.md`: task validation errors, patches that do not apply, adapter statuses and why a report says "no significant change".
  - `architecture.md`: Mermaid diagrams of the modules and of the main flow (PR → config diff → task set → worktree × config × repeat → transcript → metrics → stats → report).
  The `harnessci run` CLI (HC-015), PR listing in the miner (HC-013b), the Action, the Codex and OpenCode adapters and the leaderboard (HC-016 to HC-020) are labelled Planned. HC-021 later covers the CLI quick start and security page.
- Acceptance: a test checks every relative link and anchor in `README.md` and `docs/`. Each Mermaid block uses `flowchart`, `sequenceDiagram`, `classDiagram` or `stateDiagram-v2`, and the PR says it rendered with `mmdc`. Every code sample is a file run by a test, with recorded transcripts and no real model call.

### HC-D2 Use-case guide
- Status: todo
- Size: M
- Depends on: none
- Goal: `docs/use-cases.md`, linked from the README:
  - **Individual developer:** they edit `CLAUDE.md` or a skill and want to know whether the agent got better, through lint, hand-written tasks and a report from recorded runs.
  - **Enterprise team:** a shared skills and AGENTS.md library gated in CI on significant regressions, with mined tasks reviewed before use.
  Each scenario has an example that runs today, rollout steps (smoke mode first, equal repeats per task), and security notes. These come from PLAN.md: the local runner is not an isolation boundary, the cache root must be outside the PR checkout, and a project `.claude/settings.json` under test can redirect the model endpoint. The cost and pass-rate numbers come only from recorded runs, with their source named. Planned parts are labelled. Charts follow the section rule above.
- Acceptance: the examples are files run by a test with recorded transcripts. Charts match what the examples print. Links are checked as in HC-D1.
