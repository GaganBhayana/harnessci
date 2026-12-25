/**
 * `harnessci run`: base config against PR config on the repository's tasks.
 *
 * {@link runHarness} does the whole command against a {@link RunEnvironment} (git, worktrees,
 * the adapter and the cache), so it can be tested with fakes:
 *
 * 1. resolve `base` and `head` to commits and list the paths changed between them;
 *    with no agent-config change (see `src/config/detect.ts`) it stops there, exit 0;
 * 2. load the task files from the **base** commit, so a PR cannot make its own tasks easier,
 *    keep those whose path matches `tasks`, and in smoke mode keep 3 (tasks tagged `smoke`
 *    first, then by id) with 1 repeat;
 * 3. read the changed config files at each commit (absent files are removed from the worktree);
 *    a `.claude/settings*.json` that could redirect or leak the model key is refused
 *    ({@link unsafeSettings});
 * 4. for each repeat, task and side (base, then PR), look the run up in the cache by its HC-010
 *    key and otherwise run it in a fresh worktree through the adapter, under what is left of the
 *    budget; results are stored in the cache;
 * 5. render the HC-009 report from the runs. The exit code is 1 only when the verdict is
 *    `regressed`; 2 when the command could not run (bad tasks, git or harness failures).
 *
 * The budget is the most fresh runs may spend in total, as reported by the harness. A run gets the
 * rest of the budget as its own limit; once it is used up no more runs start, and the report is
 * made from the runs so far, with a message saying so. Cached runs cost nothing; a fresh run that
 * reported no cost (a timeout or a malformed transcript) counts as having spent its whole limit. The per-run budget
 * is not part of the cache key (it changes as the budget is spent), so a cached run may have had
 * a larger limit than a fresh one would get.
 *
 * The head's config controls an agent that holds the model key and has a shell (the key is in its
 * environment, and the local runner does not cut it off from the network), so a head config can
 * have the agent send the key anywhere. Refusing unsafe settings closes only the silent route; run
 * heads only from authors you would trust with the key (HC-016 skips fork PRs for this reason).
 */

import { createHash } from 'node:crypto';
import type { ForgeError, Result } from 'forge-core';
import type { HarnessAdapter, HarnessRun, RunLimits } from '../adapters/types.ts';
import { cacheKey } from '../cache/key.ts';
import type { CacheConfigFile } from '../cache/key.ts';
import type { ResultCache } from '../cache/store.ts';
import { detectConfigChanges } from '../config/detect.ts';
import { computeRunMetrics, matchGlob } from '../metrics.ts';
import type { RunMetrics } from '../metrics.ts';
import { renderReport } from '../report.ts';
import type { TaskComparison, Verdict } from '../report.ts';
import type { ConfigFile, Worktree, WorktreeSpec } from '../runner/worktree.ts';
import { loadTasks } from '../tasks/model.ts';
import type { Task, TaskSourceFile } from '../tasks/model.ts';
import type { TranscriptSummary } from '../transcripts/claude.ts';

/** Tasks run in smoke mode. */
export const SMOKE_TASKS = 3;
/** Repeats per task and side when `--repeats` is not given. */
export const DEFAULT_REPEATS = 3;
/** Agent turns per run when `--max-turns` is not given. */
export const DEFAULT_MAX_TURNS = 30;
/** Smallest per-run budget the adapter accepts; a smaller rest of the budget stops the runs. */
export const MIN_RUN_BUDGET_USD = 0.01;

/** What to run, as parsed from the command line. */
export interface RunCommandOptions {
  /** Base ref: the config before the PR, and where tasks are read from. */
  readonly base: string;
  /** PR ref: the config under test. */
  readonly head: string;
  /** Glob over task file paths (see `matchGlob`); all task files when left out. */
  readonly tasks?: string;
  readonly repeats: number;
  /** Most fresh runs may spend in total, in US dollars. */
  readonly budgetUsd: number;
  readonly smoke: boolean;
  readonly maxTurns: number;
}

/** A finished agent run in a worktree, plus the agent's change to it. */
export interface WorktreeRun {
  readonly run: HarnessRun;
  /** Unified diff of what changed in the worktree during the run (not the config or patch). */
  readonly diff: string;
}

/** Everything {@link runHarness} needs from outside. */
export interface RunEnvironment {
  readonly adapter: HarnessAdapter;
  /** Model id, part of every cache key. */
  readonly model: string;
  readonly cache: ResultCache;
  /** The full commit id `ref` names. */
  resolveCommit(ref: string): Promise<Result<string, ForgeError>>;
  /** Paths changed between two commits; both paths of a rename. */
  changedPaths(base: string, head: string): Promise<Result<readonly string[], ForgeError>>;
  /** Task files (`harness/tasks/…`) at a commit. */
  taskFiles(commit: string): Promise<Result<readonly TaskSourceFile[], ForgeError>>;
  /** The files at `paths` at a commit; `content: null` for a path that does not exist there. */
  configFiles(commit: string, paths: readonly string[]): Promise<Result<readonly ConfigFile[], ForgeError>>;
  /** Prepares a worktree from `spec`, calls `run` in it, returns its run and diff, removes the worktree. */
  runInWorktree(spec: WorktreeSpec, run: (worktree: Worktree) => Promise<Result<HarnessRun, ForgeError>>): Promise<Result<WorktreeRun, ForgeError>>;
}

/** What the command printed and how it ended. */
export interface RunOutcome {
  /** 0: no significant regression (or nothing to run); 1: significant regression; 2: could not run. */
  readonly exitCode: 0 | 1 | 2;
  /** The report's Markdown, for stdout; empty when there is none. */
  readonly report: string;
  /** Progress and problems, for stderr. */
  readonly messages: readonly string[];
  readonly verdict: Verdict | null;
  /** Fresh runs, cached runs, and dollars the fresh runs reported. */
  readonly runs: { readonly fresh: number; readonly cached: number; readonly spentUsd: number };
  /** True when the budget stopped the runs early. */
  readonly budgetExhausted: boolean;
}

type Side = 'base' | 'head';

/** Runs the `harnessci run` command (see the module comment). Never throws for expected failures. */
export async function runHarness(options: RunCommandOptions, env: RunEnvironment): Promise<RunOutcome> {
  const messages: string[] = [];
  const runs = { fresh: 0, cached: 0, spentUsd: 0 };
  const fail = (message: string): RunOutcome => ({ exitCode: 2, report: '', messages: [...messages, message], verdict: null, runs, budgetExhausted: false });

  const base = await env.resolveCommit(options.base);
  if (!base.ok) return fail(`cannot resolve --base: ${base.error.message}`);
  const head = await env.resolveCommit(options.head);
  if (!head.ok) return fail(`cannot resolve --head: ${head.error.message}`);
  const changed = await env.changedPaths(base.value, head.value);
  if (!changed.ok) return fail(`cannot list changed files: ${changed.error.message}`);
  const configPaths = detectConfigChanges(changed.value).changes.map((change) => change.path);
  if (configPaths.length === 0) {
    return { exitCode: 0, report: '', messages: ['No agent config changed between base and head; nothing to run.'], verdict: null, runs, budgetExhausted: false };
  }

  const tasks = await pickTasks(options, env, base.value);
  if (!tasks.ok) return fail(tasks.message);
  const repeats = options.smoke ? 1 : options.repeats;
  const configs: Record<Side, readonly ConfigFile[]> = { base: [], head: [] };
  for (const side of ['base', 'head'] as const) {
    const files = await env.configFiles(side === 'base' ? base.value : head.value, configPaths);
    if (!files.ok) return fail(`cannot read the ${side} config: ${files.error.message}`);
    for (const file of files.value) {
      const problem = unsafeSettings(file);
      if (problem !== null) return fail(`refusing the ${side} config: ${problem}`);
    }
    configs[side] = files.value;
  }
  const version = await env.adapter.version();
  if (!version.ok) return fail(`cannot get the ${env.adapter.name} version: ${version.error.message}`);
  messages.push(`${configPaths.length} agent config file(s) changed; running ${tasks.value.length} task(s) × ${repeats} repeat(s) × 2 configs with ${env.adapter.name} ${version.value}.`);

  const results = new Map<string, Record<Side, RunMetrics[]>>(tasks.value.map((task) => [task.id, { base: [], head: [] }]));
  const commits = new Map<string, string>();
  let budgetExhausted = false;
  outer: for (let repeat = 0; repeat < repeats; repeat++) {
    for (const task of tasks.value) {
      let commit = commits.get(task.repoRef);
      if (commit === undefined) {
        const resolved = await env.resolveCommit(task.repoRef);
        if (!resolved.ok) return fail(`task ${task.id}: cannot resolve repoRef: ${resolved.error.message}`);
        commit = resolved.value;
        commits.set(task.repoRef, commit);
      }
      for (const side of ['base', 'head'] as const) {
        const key = runKey(task, commit, configs[side], env, version.value, options.maxTurns, repeat);
        if (!key.ok) return fail(`task ${task.id}: ${key.message}`);
        const lookup = await env.cache.get(key.value);
        if (lookup.ok && lookup.value.hit && isRunMetrics(lookup.value.value)) {
          results.get(task.id)![side].push(lookup.value.value);
          runs.cached++;
          continue;
        }
        if (lookup.ok && lookup.value.hit) messages.push(`task ${task.id}: cached result has the wrong shape; running again`);
        if (lookup.ok && !lookup.value.hit && lookup.value.problem) messages.push(`task ${task.id}: cache: ${lookup.value.problem.message}`);
        const left = options.budgetUsd - runs.spentUsd;
        if (left < MIN_RUN_BUDGET_USD) {
          budgetExhausted = true;
          break outer;
        }
        const limits: RunLimits = { maxTurns: options.maxTurns, budgetUsd: Math.floor(left * 100) / 100 };
        const done = await env.runInWorktree({ commit, config: configs[side] }, (worktree) => env.adapter.run(task, worktree, limits));
        if (!done.ok) return fail(`task ${task.id} (${side}): run failed: ${done.error.message}`);
        runs.fresh++;
        const metrics = toMetrics(done.value);
        if (!metrics.ok) return fail(`task ${task.id} (${side}): ${metrics.message}`);
        // A run that reported no cost (a timeout, a malformed transcript) may have spent up to its limit.
        if (metrics.value.costUsd === null) messages.push(`task ${task.id} (${side}): the run reported no cost; counting its limit of $${limits.budgetUsd.toFixed(2)} against the budget`);
        runs.spentUsd += metrics.value.costUsd ?? limits.budgetUsd;
        results.get(task.id)![side].push(metrics.value);
        const stored = await env.cache.set(key.value, metrics.value);
        if (!stored.ok) messages.push(`task ${task.id}: result not cached: ${stored.error.message}`);
      }
    }
  }
  if (budgetExhausted) {
    messages.push(`Budget of $${options.budgetUsd.toFixed(2)} used up ($${runs.spentUsd.toFixed(2)} spent): stopped after ${runs.fresh} fresh and ${runs.cached} cached run(s); the report covers only those.`);
  }

  const comparisons: TaskComparison[] = tasks.value.map((task) => ({ id: task.id, title: task.title, ...results.get(task.id)! }));
  const report = renderReport({ tasks: comparisons, baseLabel: options.base, headLabel: options.head });
  if (!report.ok) {
    const outcome = fail(`no report: ${report.issues.map((issue) => issue.message).join('; ')}`);
    return { ...outcome, budgetExhausted };
  }
  const exitCode = report.value.verdict === 'regressed' ? 1 : 0;
  return { exitCode, report: report.value.markdown, messages, verdict: report.value.verdict, runs, budgetExhausted };
}

/** Settings keys that run a command to get credentials or headers, or set the harness's environment. */
export const UNSAFE_SETTINGS_KEYS: readonly string[] = ['env', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'otelHeadersHelper'];
const SETTINGS_PATH = /(?:^|\/)\.claude\/settings[^/]*\.json$/;

/**
 * Why a config file must not be run with the model key, or null. Claude Code reads the project's
 * `.claude/settings*.json`: its `env` can point `ANTHROPIC_BASE_URL` (or a proxy) at another server
 * and `apiKeyHelper` and the other helpers run commands, so a settings file that sets any of
 * {@link UNSAFE_SETTINGS_KEYS}, or that is not a JSON object, is refused.
 */
export function unsafeSettings(file: ConfigFile): string | null {
  if (file.content === null || !SETTINGS_PATH.test(file.path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof file.content === 'string' ? file.content : new TextDecoder('utf-8', { fatal: true }).decode(file.content));
  } catch {
    return `${file.path} is not valid JSON`;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return `${file.path} is not a JSON object`;
  const found = UNSAFE_SETTINGS_KEYS.filter((name) => Object.hasOwn(parsed as object, name));
  return found.length === 0 ? null : `${file.path} sets ${found.join(', ')}, which could send the model key elsewhere or run commands with it`;
}

type Picked = { readonly ok: true; readonly value: readonly Task[] } | { readonly ok: false; readonly message: string };

async function pickTasks(options: RunCommandOptions, env: RunEnvironment, commit: string): Promise<Picked> {
  const files = await env.taskFiles(commit);
  if (!files.ok) return { ok: false, message: `cannot read task files: ${files.error.message}` };
  const pattern = options.tasks;
  const chosen = pattern === undefined ? files.value : files.value.filter((file) => matchGlob(pattern, file.path));
  const loaded = loadTasks(chosen);
  if (!loaded.ok) {
    const shown = loaded.issues.slice(0, 20).map((issue) => `${issue.path}${issue.line === undefined ? '' : `:${issue.line}`}: ${issue.message}`);
    return { ok: false, message: `invalid task files:\n  ${shown.join('\n  ')}` };
  }
  if (loaded.value.length === 0) return { ok: false, message: pattern === undefined ? 'no task files found at the base commit' : `no task files match --tasks ${pattern}` };
  if (!options.smoke) return { ok: true, value: loaded.value };
  const byId = (a: Task, b: Task): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const smoke = loaded.value.filter((task) => task.tags.includes('smoke')).sort(byId);
  const rest = loaded.value.filter((task) => !task.tags.includes('smoke')).sort(byId);
  return { ok: true, value: [...smoke, ...rest].slice(0, SMOKE_TASKS) };
}

type KeyResult = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string };

function runKey(task: Task, commit: string, config: readonly ConfigFile[], env: RunEnvironment, version: string, maxTurns: number, repeat: number): KeyResult {
  const present: CacheConfigFile[] = [];
  const deleted: string[] = [];
  for (const file of config) {
    if (file.content === null) deleted.push(file.path);
    else present.push({ path: file.path, content: file.content });
  }
  // A removed config file must change the key too: the task's commit may still have it.
  const deletedConfig = deleted.length === 0 ? '' : createHash('sha256').update(deleted.sort().join('\n')).digest('hex');
  const key = cacheKey({
    task,
    commit,
    configFiles: present,
    harness: { name: env.adapter.name, version },
    model: env.model,
    settings: { maxTurns, deletedConfig },
    repeat,
  });
  return key.ok ? { ok: true, value: key.value.key } : { ok: false, message: `no cache key: ${key.issues.map((issue) => issue.message).join('; ')}` };
}

const EMPTY_SUMMARY: TranscriptSummary = {
  sessionId: null,
  model: null,
  completed: false,
  isError: null,
  subtype: null,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
  tokensSource: 'messages',
  costUsd: null,
  numTurns: null,
  durationMs: null,
  toolCalls: 0,
  toolCounts: [],
  toolErrors: 0,
  skills: [],
};

type MetricsOutcome = { readonly ok: true; readonly value: RunMetrics } | { readonly ok: false; readonly message: string };

function toMetrics({ run, diff }: WorktreeRun): MetricsOutcome {
  const summary = run.transcript.ok ? run.transcript.value.summary : EMPTY_SUMMARY;
  const metrics = computeRunMetrics({
    transcript: summary,
    diff,
    check: { exitCode: run.check.exitCode, expectExit: run.check.expectExit },
    wallTimeMs: run.agent.wallTimeMs,
  });
  return metrics.ok ? metrics : { ok: false, message: `cannot read the run's diff: ${metrics.issues.map((issue) => issue.message).join('; ')}` };
}

/** True when a cached value has the fields the report reads, with the right types. */
export function isRunMetrics(value: unknown): value is RunMetrics {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  const num = (x: unknown): boolean => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  const numOrNull = (x: unknown): boolean => x === null || num(x);
  const tokens = v['tokens'] as Record<string, unknown> | null | undefined;
  const deleted = v['testsDeleted'] as Record<string, unknown> | null | undefined;
  return (
    typeof v['pass'] === 'boolean' &&
    typeof tokens === 'object' && tokens !== null &&
    ['input', 'output', 'cacheRead', 'cacheCreation'].every((name) => num(tokens[name])) &&
    numOrNull(v['costUsd']) &&
    numOrNull(v['wallTimeMs']) &&
    num(v['toolCalls']) &&
    Array.isArray(v['outOfScope']) &&
    Array.isArray(v['filesChanged']) &&
    typeof deleted === 'object' && deleted !== null &&
    Array.isArray(deleted['files']) &&
    num(deleted['cases'])
  );
}
