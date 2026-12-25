# Troubleshooting

## Task files are refused

`loadTasks` and `parseTask` report every problem with the file path and, when known, the line. The issue codes:

| Code | Usual cause | What to do |
| --- | --- | --- |
| `too-large` | the file is over 256 KiB | split the prompt or move long text into the repository |
| `malformed-yaml` | syntax outside the supported subset: flow collections (`[a, b]`), anchors, tags, bad indentation | write lists as `- item` lines and keep two-space indentation |
| `duplicate-key` | the same key twice in one mapping | remove one |
| `unknown-key` | a typo such as `timeout:` or `expect_exit:` | use the keys in [configuration](configuration.md#task-files) |
| `missing-field` | no `id`, `title`, `prompt`, `repoRef` or `check.command` | add it |
| `invalid-field` | a value breaks its rule: an `id` with capitals or spaces, a `repoRef` starting with `-`, a number written as `1.5`, a control or invisible character | fix the value; the message names the rule |
| `duplicate-id` | two task files share an `id` | rename one; the message names the other file |

## A start-state patch does not apply

`withWorktree` applies the task's start-state patch with `git apply` and returns `INVALID_INPUT` with `start-state patch does not apply` and git's message. For mined tasks the patch is the PR's tests against its base commit; when the base branch moved under the PR, GitHub's `base.sha` may not be the commit the files were listed against, and the patch can fail. Mine the task again, or edit `repoRef` to a commit the patch applies to. An unknown `repoRef` is `NOT_FOUND`; a ref with characters outside commit, tag and branch names, or a leading `-`, is `INVALID_INPUT`.

## Adapter statuses

A Claude Code run that happens is never an error: what went wrong is in its statuses.

| Field | Value | Meaning |
| --- | --- | --- |
| `agent.status` | `completed` | `claude` exited with 0 |
| | `failed` | another exit code or a signal, such as at the turn limit |
| | `timeout` | it ran past `limits.timeoutMs` and was killed |
| `transcriptStatus` | `complete` | every line parsed and it ends with a result line |
| | `incomplete` | no result line, as after a timeout or a crash |
| | `malformed` | lines that are not JSON or not messages, more than one result line, output cut at the limit, or too large to parse |
| `check.status` | `passed` / `failed` | by the check's exit code against `expectExit` |
| | `timeout` | the check ran past `commandTimeoutMs` |
| | `skipped` | the agent timed out, so the check did not run |

Errors mean the run could not happen:

| Code | Cause |
| --- | --- |
| `UNAUTHORIZED` | no model key in `ANTHROPIC_API_KEY` (or the variable `modelKeyName` names) |
| `INVALID_INPUT` | the prompt does not fit in one command-line argument (over 131,071 UTF-8 bytes) or holds a NUL |
| `NOT_FOUND` | `claude` is not on the allowlisted `PATH` |
| `UPSTREAM` | the task's setup command failed, or the run's home folder could not be made or removed |
| `TIMEOUT` | the task's setup command timed out |

The stderr and check output tails are untrusted text with the model key replaced by `[REDACTED]`.

## The report says "no significant change"

`renderReport` says `improved` or `regressed` only when the pass-rate change is significant both ways: the bootstrap interval of PR − base excludes 0 and the two-proportion z-test gives p below 1 − confidence (0.05 by default) without its small-sample flag. The summary line says which case you are in:

- **Too few runs for an interval:** fewer than 2 runs on a side. Add repeats.
- **The pass rates and p:** p is not below 1 − confidence; the change may be noise.
- **Too few runs to tell:** p is small, but a side expects fewer than 5 passes or failures. Add repeats.
- **The interval of the difference includes 0:** the z-test and the bootstrap disagree; add repeats.

Each task counts with as many runs on both sides, and tasks run with one config only are left out; the report says how many runs were left out. Only `regressed` should fail a check.

## Install problems

- **`Cannot find package 'forge-core'`** or a missing `node_modules/forge-core/dist`: the Git dependency was not built. Run `npm install` again, or follow the offline setup in [getting started](getting-started.md#offline-setup).
- **`SyntaxError` on TypeScript syntax, or `ERR_UNKNOWN_FILE_EXTENSION` for `.ts`:** Node is older than 22.18. Check `node --version`.
