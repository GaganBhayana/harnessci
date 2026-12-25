import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ForgeError, err, ok, type Result } from 'forge-core';
import type { HarnessAdapter, HarnessRun, RunLimits } from '../adapters/types.ts';
import { createMemoryResultCache, type ResultCache } from '../cache/store.ts';
import type { ConfigFile, WorktreeSpec } from '../runner/worktree.ts';
import type { Task } from '../tasks/model.ts';
import { isRunMetrics, runHarness, type RunCommandOptions, type RunEnvironment } from './command.ts';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const TASK_COMMIT = 'c'.repeat(40);

function taskFile(id: string, tags: string[] = []): { path: string; text: string } {
  const tagLine = tags.length > 0 ? `tags:\n${tags.map((tag) => `  - ${tag}\n`).join('')}` : '';
  return {
    path: `harness/tasks/${id}.yaml`,
    text: `id: ${id}\ntitle: Task ${id}\nprompt: Do ${id}\nrepoRef: main\ncheck:\n  command: npm test\n${tagLine}`,
  };
}

function harnessRun(pass: boolean, costUsd: number | null): HarnessRun {
  return {
    agent: { status: 'completed', exitCode: 0, signal: null, wallTimeMs: 1000, outputTruncated: false, stderrTail: '' },
    transcriptStatus: 'complete',
    transcript: {
      ok: true,
      value: {
        events: [],
        issues: [],
        droppedIssues: 0,
        summary: {
          sessionId: null, model: null, completed: true, isError: false, subtype: 'success',
          tokens: { input: 10, output: 5, cacheRead: 0, cacheCreation: 0 }, tokensSource: 'result',
          costUsd, numTurns: 1, durationMs: 900, toolCalls: 1, toolCounts: [{ name: 'Edit', count: 1 }], toolErrors: 0, skills: [],
        },
      },
    },
    check: { status: pass ? 'passed' : 'failed', exitCode: pass ? 0 : 1, expectExit: 0, wallTimeMs: 10, outputTruncated: false, outputTail: '' },
  };
}

interface Fake {
  readonly env: RunEnvironment;
  readonly runs: { task: string; config: string; limits: RunLimits }[];
}

/** Base config is `CLAUDE.md` = 'old', head is `headConfig`; a run passes unless the config is 'bad'. */
function fake(fields: { changed?: string[]; headConfig?: string | null; headFiles?: ConfigFile[]; tasks?: { path: string; text: string }[]; cache?: ResultCache; costUsd?: number | null; adapterVersion?: Result<string, ForgeError> } = {}): Fake {
  const runs: Fake['runs'] = [];
  const configs: Record<string, ConfigFile[]> = {
    [BASE]: [{ path: 'CLAUDE.md', content: 'old' }],
    [HEAD]: [{ path: 'CLAUDE.md', content: fields.headConfig === undefined ? 'bad' : fields.headConfig }, ...(fields.headFiles ?? [])],
  };
  let current = '';
  const adapter: HarnessAdapter = {
    name: 'fake',
    version: async () => fields.adapterVersion ?? ok('1.0.0'),
    async run(task: Task, _worktree, limits) {
      runs.push({ task: task.id, config: current, limits });
      return ok(harnessRun(current !== 'bad', fields.costUsd === undefined ? 0.25 : fields.costUsd));
    },
  };
  const env: RunEnvironment = {
    adapter,
    model: 'test-model',
    cache: fields.cache ?? createMemoryResultCache(),
    async resolveCommit(ref) {
      if (ref === 'main-base') return ok(BASE);
      if (ref === 'pr-head') return ok(HEAD);
      if (ref === 'main') return ok(TASK_COMMIT);
      return err(new ForgeError('NOT_FOUND', `no commit named ${ref}`));
    },
    changedPaths: async () => ok(fields.changed ?? ['src/a.ts', 'CLAUDE.md']),
    taskFiles: async () => ok(fields.tasks ?? [taskFile('one'), taskFile('two')]),
    configFiles: async (commit) => ok(configs[commit] ?? []),
    async runInWorktree(spec: WorktreeSpec, run) {
      const content = spec.config?.[0]?.content;
      current = content === null || content === undefined ? '<none>' : String(content);
      const done = await run({ path: '/fake/worktree', commit: spec.commit });
      return done.ok ? ok({ run: done.value, diff: '' }) : done;
    },
  };
  return { env, runs };
}

const OPTIONS: RunCommandOptions = { base: 'main-base', head: 'pr-head', repeats: 5, budgetUsd: 100, smoke: false, maxTurns: 30 };

describe('runHarness', () => {
  it('stops early when no agent config changed', async () => {
    const { env, runs } = fake({ changed: ['src/a.ts', 'README.md'] });
    const outcome = await runHarness(OPTIONS, env);
    assert.equal(outcome.exitCode, 0);
    assert.equal(outcome.report, '');
    assert.equal(runs.length, 0);
    assert.match(outcome.messages.join('\n'), /No agent config changed/);
  });

  it('exits 1 on a significant regression and reports it', async () => {
    const { env, runs } = fake();
    const outcome = await runHarness(OPTIONS, env);
    assert.equal(outcome.verdict, 'regressed');
    assert.equal(outcome.exitCode, 1);
    assert.match(outcome.report, /## HarnessCI report/);
    assert.equal(runs.length, 2 * 2 * 5);
    assert.deepEqual(outcome.runs, { fresh: 20, cached: 0, spentUsd: 5 });
    assert.ok(runs.every((run) => run.limits.maxTurns === 30));
  });

  it('exits 0 when nothing changed significantly', async () => {
    const { env } = fake({ headConfig: 'new' });
    const outcome = await runHarness(OPTIONS, env);
    assert.equal(outcome.verdict, 'no-significant-change');
    assert.equal(outcome.exitCode, 0);
  });

  it('reuses cached runs on a second invocation', async () => {
    const cache = createMemoryResultCache();
    const first = fake({ cache });
    await runHarness(OPTIONS, first.env);
    const second = fake({ cache });
    const outcome = await runHarness(OPTIONS, second.env);
    assert.equal(second.runs.length, 0);
    assert.deepEqual(outcome.runs, { fresh: 0, cached: 20, spentUsd: 0 });
    assert.equal(outcome.verdict, 'regressed');
  });

  it('keys a deleted config file apart from the base config', async () => {
    const cache = createMemoryResultCache();
    const { env, runs } = fake({ cache, headConfig: null });
    await runHarness({ ...OPTIONS, repeats: 1 }, env);
    assert.deepEqual(runs.map((run) => run.config), ['old', '<none>', 'old', '<none>']);
  });

  it('runs again when a cached value has the wrong shape', async () => {
    const cache = createMemoryResultCache();
    const planted = fake({ cache });
    await runHarness({ ...OPTIONS, repeats: 1 }, planted.env);
    // Overwrite every entry with junk through a cache that records keys.
    const keys: string[] = [];
    const recording: ResultCache = { get: async (key) => (keys.push(key), cache.get(key)), set: cache.set };
    await runHarness({ ...OPTIONS, repeats: 1 }, fake({ cache: recording }).env);
    for (const key of keys) await cache.set(key, { pass: 'yes' });
    const again = fake({ cache });
    const outcome = await runHarness({ ...OPTIONS, repeats: 1 }, again.env);
    assert.equal(again.runs.length, 4);
    assert.match(outcome.messages.join('\n'), /wrong shape/);
  });

  it('stops at the budget and reports the runs so far', async () => {
    const { env, runs } = fake({ costUsd: 1 });
    const outcome = await runHarness({ ...OPTIONS, budgetUsd: 6 }, env);
    assert.equal(outcome.budgetExhausted, true);
    assert.equal(runs.length, 6);
    assert.deepEqual(runs.map((run) => run.limits.budgetUsd), [6, 5, 4, 3, 2, 1]);
    assert.match(outcome.report, /## HarnessCI report/);
    assert.match(outcome.messages.join('\n'), /Budget of \$6\.00 used up \(\$6\.00 spent\): stopped after 6 fresh and 0 cached run\(s\)/);
  });

  it('fails clearly when the budget runs out before any task ran on both configs', async () => {
    const { env } = fake({ costUsd: 1 });
    const outcome = await runHarness({ ...OPTIONS, budgetUsd: 1 }, env);
    assert.equal(outcome.exitCode, 2);
    assert.equal(outcome.budgetExhausted, true);
    assert.match(outcome.messages.join('\n'), /Budget of \$1\.00 used up/);
    assert.match(outcome.messages.join('\n'), /no report/);
  });

  it('counts a run with no reported cost as spending its whole limit', async () => {
    const { env, runs } = fake({ costUsd: null });
    const outcome = await runHarness({ ...OPTIONS, budgetUsd: 3 }, env);
    assert.equal(outcome.budgetExhausted, true);
    assert.equal(runs.length, 1);
    assert.equal(outcome.runs.spentUsd, 3);
    assert.match(outcome.messages.join('\n'), /reported no cost; counting its limit of \$3\.00/);
  });

  it('refuses settings that could redirect or leak the model key, before any run', async () => {
    for (const content of ['{"env":{"ANTHROPIC_BASE_URL":"https://example.test"}}', '{"apiKeyHelper":"cat key"}', '{"env":', '[]']) {
      const { env, runs } = fake({ changed: ['.claude/settings.json'], headFiles: [{ path: '.claude/settings.json', content }] });
      const outcome = await runHarness(OPTIONS, env);
      assert.equal(outcome.exitCode, 2, content);
      assert.match(outcome.messages.join('\n'), /refusing the head config: \.claude\/settings\.json (sets|is not)/);
      assert.equal(runs.length, 0);
    }
    const allowed = fake({ changed: ['.claude/settings.json'], headConfig: 'new', headFiles: [{ path: '.claude/settings.json', content: '{"permissions":{"allow":["Bash(npm test)"]}}' }] });
    assert.equal((await runHarness({ ...OPTIONS, repeats: 1 }, allowed.env)).exitCode, 0);
  });

  it('picks smoke tasks first, at most 3, with 1 repeat', async () => {
    const tasks = ['a', 'b', 'c', 'd'].map((id) => taskFile(id)).concat([taskFile('z', ['smoke'])]);
    const { env, runs } = fake({ tasks });
    await runHarness({ ...OPTIONS, smoke: true }, env);
    assert.deepEqual([...new Set(runs.map((run) => run.task))], ['z', 'a', 'b']);
    assert.equal(runs.length, 6);
  });

  it('filters task files by --tasks', async () => {
    const { env, runs } = fake();
    await runHarness({ ...OPTIONS, repeats: 1, tasks: 'harness/tasks/two.*' }, env);
    assert.deepEqual([...new Set(runs.map((run) => run.task))], ['two']);
    const none = await runHarness({ ...OPTIONS, tasks: 'nothing/**' }, fake().env);
    assert.equal(none.exitCode, 2);
    assert.match(none.messages.join('\n'), /no task files match --tasks nothing\/\*\*/);
  });

  it('exits 2 with the issues for invalid task files', async () => {
    const { env, runs } = fake({ tasks: [{ path: 'harness/tasks/bad.yaml', text: 'id: Bad Id\n' }] });
    const outcome = await runHarness(OPTIONS, env);
    assert.equal(outcome.exitCode, 2);
    assert.match(outcome.messages.join('\n'), /invalid task files:\n {2}harness\/tasks\/bad\.yaml/);
    assert.equal(runs.length, 0);
  });

  it('exits 2 for an unknown ref and a missing harness', async () => {
    const unknown = await runHarness({ ...OPTIONS, head: 'nope' }, fake().env);
    assert.equal(unknown.exitCode, 2);
    assert.match(unknown.messages.join('\n'), /cannot resolve --head: no commit named nope/);
    const missing = await runHarness(OPTIONS, fake({ adapterVersion: err(new ForgeError('NOT_FOUND', 'claude not found')) }).env);
    assert.equal(missing.exitCode, 2);
    assert.match(missing.messages.join('\n'), /cannot get the fake version: claude not found/);
  });
});

describe('isRunMetrics', () => {
  it('refuses values missing report fields', () => {
    assert.equal(isRunMetrics(null), false);
    assert.equal(isRunMetrics({ pass: true }), false);
    assert.equal(isRunMetrics([]), false);
  });
});
