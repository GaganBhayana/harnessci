# GitHub Action

The action runs `harnessci run` on a pull request: the repository's tasks with the base commit's agent config and with the PR's, then posts the report as one comment on the PR and updates that comment on later pushes. The check fails only on a significant regression.

## Workflow

```yaml
# .github/workflows/harnessci.yml
name: harnessci
on:
  pull_request:
permissions:
  contents: read
  pull-requests: write
concurrency:
  group: harnessci-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  harnessci:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          persist-credentials: false
      - run: npm install -g @anthropic-ai/claude-code
      - uses: GaganBhayana/harnessci@main
        with:
          budget-usd: '5'
          smoke: 'true'
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

- `fetch-depth: 0` gives the job both the base and the head commit.
- `persist-credentials: false` keeps the job token out of `.git/config`. The agent works in git worktrees of this checkout, which share that config, so with the default any `git config -l` it runs would print the token.
- `pull-requests: write` lets the job token post the comment; nothing else needs write access. Keep it that small: the agent runs as the same user as the action, so it can still read the token from the action's process environment.
- `concurrency` cancels the run for an older push when a new one arrives, so you do not pay for reports nobody reads. Without it, a run that finishes late still does not replace a newer report (see below).
- Use `pull_request`, never `pull_request_target`: the head's config steers an agent that holds the model key. The action refuses every other event: with `pull_request_review` or a comment event, anyone who can comment could start paid runs.
- The action sets up Node 22 with `actions/setup-node`, which stays on the `PATH` for the job's later steps.

## Inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `budget-usd` | required | most the fresh runs may spend in total |
| `tasks` | all | glob over task file paths |
| `repeats` | 3 | repeats per task and side; leave empty with `smoke` |
| `smoke` | `false` | `true` runs 3 tasks once each |
| `max-turns` | 30 | agent turns per run |
| `model` | Claude Code's choice | model id |
| `cache-dir` | `$RUNNER_TEMP/harnessci-cache` | absolute folder for cached runs, outside the checkout |
| `github-token` | the job token | posts the comment |
| `comment-author` | `github-actions[bot]` | login that owns the sticky comment |

The inputs go through the same checks as the `harnessci run` flags. They reach the action as `HARNESSCI_*` environment variables and are never pasted into a shell script.

## What it does

1. Refuses any event but `pull_request` and `pull_request_target`, then reads the event payload. A PR whose head is in another repository (a fork, or a deleted fork) is skipped with a notice before anything reads the model key or starts a harness. A fork's config could otherwise make the agent send the key anywhere.
2. With no agent-config change between the base and head commits, it exits 0 and posts nothing.
3. Otherwise it runs the tasks, writes the report to the job summary, and creates or updates the comment that starts with `<!-- harnessci:report -->`. Only a comment by `comment-author` is updated, so a pasted marker cannot take it over. If the PR's head moved on while the tasks ran, the comment is left alone (a notice says so): a newer run reports on the newer commit.
4. Exit code: 1 on a significant regression, 2 when the run or the comment could not happen, 0 otherwise.

The runner is not an isolation boundary: run the action only on PRs from people you would trust with the model key (see [PLAN.md](PLAN.md)).
