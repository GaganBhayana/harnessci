# Architecture

HarnessCI is a library of small modules, most of them pure functions over text and numbers. The parts that run commands (worktrees and the Claude Code, Codex and OpenCode adapters) go through forge-core's sandbox `Runner`: argument arrays, no shell, a scrubbed environment, timeouts and output caps. Everything is exported from `src/index.ts`.

## Modules

```mermaid
flowchart LR
  subgraph pure[Pure logic]
    detect[config/detect.ts<br/>detectConfigChanges]
    skill[config/skill.ts<br/>loadSkill]
    lint[lint/skills.ts<br/>lintSkills]
    model[tasks/model.ts<br/>loadTasks]
    split[tasks/split.ts<br/>splitDiff]
    transcript[transcripts/claude.ts<br/>parseClaudeTranscript]
    codexTranscript[transcripts/codex.ts<br/>parseCodexTranscript]
    opencodeTranscript[transcripts/opencode.ts<br/>parseOpenCodeTranscript]
    metrics[metrics.ts<br/>computeRunMetrics]
    stats[stats/bootstrap.ts<br/>intervals, z-test]
    report[report.ts<br/>renderReport]
    key[cache/key.ts<br/>cacheKey]
  end
  subgraph io[Runs commands or does I/O]
    mine[tasks/mine.ts<br/>minePullRequests]
    worktree[runner/worktree.ts<br/>withWorktree]
    adapter[adapters/claude-code.ts<br/>createClaudeCodeAdapter]
    codex[adapters/codex.ts<br/>createCodexAdapter]
    opencode[adapters/opencode.ts<br/>createOpenCodeAdapter]
    store[cache/store.ts<br/>createFileResultCache]
    git[run/git.ts<br/>git run environment]
    run[run/command.ts<br/>runHarness]
    cli[cli.ts<br/>harnessci run]
  end
  forge[(forge-core<br/>Runner, GitHub REST, Result)]
  skill --> lint
  split --> mine
  model --> mine
  transcript --> adapter
  codexTranscript --> codex
  opencodeTranscript --> opencode
  metrics --> report
  stats --> report
  key --> store
  mine --> forge
  worktree --> forge
  adapter --> forge
  codex --> forge
  opencode --> forge
  cli --> run
  cli --> git
  cli --> adapter
  cli --> store
  run --> detect
  run --> model
  run --> metrics
  run --> key
  run --> report
  git --> worktree
  git --> forge
```

## Main flow

This is the flow the parts are built for. The `harnessci run` command (`src/cli.ts`, `runHarness` in `src/run/command.ts`) wires it for a base and a head commit of a local clone; the GitHub Action (`action.yml`, `src/action/main.ts`, see [action.md](action.md)) runs it on pull requests and comments the report.

```mermaid
flowchart TD
  pr[PR: base and head commits] --> diff[Changed paths]
  diff --> detect{detectConfigChanges:<br/>agent config changed?}
  detect -- no --> stop[Nothing to run]
  detect -- yes --> tasks[Task set:<br/>harness/tasks + reviewed mined tasks]
  tasks --> loop[For each task × config base/head × repeat]
  loop --> cache{Result cache hit?}
  cache -- yes --> metrics
  cache -- no --> wt[withWorktree: checkout repoRef,<br/>apply start patch, write config]
  wt --> agent[Adapter: setup, agent, check]
  agent --> parse[parseClaudeTranscript]
  parse --> metrics[computeRunMetrics]
  metrics --> stats[Bootstrap intervals and z-test]
  stats --> rep[renderReport: verdict and table]
```

## One adapter run

```mermaid
sequenceDiagram
  participant C as Caller
  participant W as withWorktree
  participant A as Claude Code adapter
  participant R as forge-core Runner
  C->>W: commit, start-state patch, config files
  W->>R: git worktree add, git apply
  W->>A: run(task, worktree, limits)
  A->>R: setup (/bin/sh -c, no model key)
  A->>R: claude -p … -- prompt (model key only secret)
  A->>R: check (/bin/sh -c, no model key)
  A-->>W: agent exit, transcript, check
  W->>R: git worktree remove, prune
  W-->>C: the run
```

The Codex and OpenCode adapters take the same steps with `codex exec … -- prompt` and `opencode run … -- prompt` (see [configuration](configuration.md#codex-adapter) and [OpenCode](configuration.md#opencode-adapter)). The worktree shares the clone's git folder; its `config` and `info/attributes` are restored after each run, but refs and objects are shared, so use a clone without history the tasks should not see. The local runner is not an isolation boundary: the agent's shell can read whatever the user running HarnessCI can. See [PLAN.md](PLAN.md#architecture) for the details of each module.
