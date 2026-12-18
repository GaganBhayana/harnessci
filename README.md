# HarnessCI

**You test your code. Now test your agent setup.**

CI for agent configs. HarnessCI tests changes to skills, AGENTS.md and MCP configs against tasks mined from your own repo's history, and reports pass rate, cost and behaviour changes on the PR.

> Status: pre-alpha, built in public. Follow progress in [docs/TASKS.md](docs/TASKS.md); the full plan is in [docs/PLAN.md](docs/PLAN.md).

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

## Cache keys

Runs cost money, so results are cached. `cacheKey` hashes everything a run depends on into a `sha256:` key: the task's `id`, `prompt`, `setup`, `check` and `timeoutSec` (not `title` or `tags`), the full commit id its `repoRef` resolved to (a branch name moves), the config files under test, the harness name and version, the model, the runner settings that can change an outcome (max turns, per-run budget, tool allowlist) and the repeat number, so each of N repeats is cached as its own run. The values are combined as canonical JSON (RFC 8785 style: sorted keys, no whitespace), so key order and formatting never change a key. Config files are a path-to-content map in any order; their contents are hashed byte for byte, so any edit, including whitespace, line endings (CRLF versus LF) or Unicode normalisation, gives a new key. Duplicate, absolute or `..` paths and invalid fields are reported as issues.

## Transcripts

`parseClaudeTranscript` reads Claude Code's `claude -p --output-format stream-json --verbose` output and returns typed events (init, assistant text, thinking, tool calls with their inputs, tool results, per-message usage, the final result) and a summary: tokens (input, output, cache read and creation), cost, turns, duration, tool calls by name, tool errors and skills invoked through the `Skill` tool. Token totals come from the `result` line when there is one, otherwise from the assistant messages, counting each message once even though Claude Code repeats its usage on every content-block line. Blank lines are skipped and malformed lines or unknown types are reported with their line number; a run with no `result` line is flagged as unfinished. Input over 64 MiB or 200,000 lines is rejected.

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
