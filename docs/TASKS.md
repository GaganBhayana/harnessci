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
- Status: review (PR #14)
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
- Status: todo
- Size: S
- Depends on: HC-010
- Goal: `src/cache/store.ts`: a `ResultCache` interface with a file implementation under `.harnessci/cache/` keyed by HC-010 hashes (one JSON file per run, written atomically through a temp file and rename) and an in-memory one for tests; corrupt or unreadable entries are treated as misses and reported.
- Acceptance: tests for hit, miss, a corrupt entry, concurrent writes of the same key and that a key can't name a path outside the cache folder.

### HC-015 CLI `harnessci run`
- Status: todo
- Size: M
- Depends on: HC-009, HC-012, HC-014
- Goal: `src/cli.ts` with `harnessci run --base <ref> --head <ref> [--tasks <glob>] [--repeats n] [--budget-usd x] [--smoke]` that detects config changes, picks tasks (smoke mode: 3 tasks, 1 repeat), runs base and head configs through the adapter with the cache, and prints the HC-009 report; exits non-zero only on a significant regression. Arguments parsed with `node:util` `parseArgs`.
- Acceptance: tests with a fake adapter for no config change (exits early), a cached run, a regression (exit 1), budget exhausted (partial report, clear message) and invalid arguments.
