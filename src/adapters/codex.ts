/**
 * The Codex CLI adapter: runs `codex exec` headless on one task.
 *
 * The agent is started through the forge-core `Runner` with an argument array (no shell):
 *
 * ```
 * codex exec --json --color never --sandbox workspace-write --skip-git-repo-check [--model <model>] -- <prompt>
 * ```
 *
 * `codex exec` never asks for approval. The `workspace-write` sandbox lets the agent write only in
 * the worktree and its temp folders, with no network; web search stays off because `--search` is
 * never passed. The prompt comes last, after `--`, so a prompt that starts with `-` is not read as
 * an option.
 *
 * The environment is built as for Claude Code (see `src/adapters/commands.ts`): the allowlisted
 * names, `HOME` and `TMPDIR` in a fresh folder outside the worktree, `CODEX_HOME` inside it (so no
 * user-level Codex config, prompts or sessions leak in) and the one model key. The task's setup and
 * check never see the key, and its value is hidden in the transcript and in every output tail.
 *
 * Codex has no turn or spending limit, so every run reports `maxTurns` and `budgetUsd` in
 * `unenforcedLimits`, and its transcript has no cost (`costUsd` is null). The wall-clock timeout is
 * enforced by the runner. Output is parsed with `parseCodexTranscript`.
 */

import { mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { ForgeError, err, ok, type Result } from 'forge-core';
import type { RunOutput, Runner } from 'forge-core/sandbox';
import type { Worktree } from '../runner/worktree.ts';
import type { Task } from '../tasks/model.ts';
import { MAX_TRANSCRIPT_LENGTH } from '../transcripts/claude.ts';
import { parseCodexTranscript } from '../transcripts/codex.ts';
import { checkPromptArgument, checkRunLimits, transcriptStatus } from './claude-code.ts';
import {
  DEFAULT_ADAPTER_ENV_ALLOWLIST,
  DEFAULT_COMMAND_TIMEOUT_MS,
  checkEnvAllowlist,
  commandEnv,
  hideSecrets,
  keptTail,
  maskedTail,
  runCheck,
  runSetup,
  skippedCheck,
  withRunHome,
  type CommandContext,
  type RunHome,
} from './commands.ts';
import type { AgentExit, HarnessAdapter, HarnessRun, RunLimits, UnenforcedLimit } from './types.ts';

/** The adapter's name in cache keys and reports. */
export const CODEX_NAME = 'codex';
/** Variables that can hold the model key. `codex exec` reads `CODEX_API_KEY`; `OPENAI_API_KEY` is the older name. */
export const CODEX_MODEL_KEY_NAMES = ['CODEX_API_KEY', 'OPENAI_API_KEY'] as const;
/** One of {@link CODEX_MODEL_KEY_NAMES}. */
export type CodexModelKeyName = (typeof CODEX_MODEL_KEY_NAMES)[number];
/** Limits Codex has no flag for; reported on every run. */
export const CODEX_UNENFORCED_LIMITS: readonly UnenforcedLimit[] = ['maxTurns', 'budgetUsd'];
/** Timeout for `codex --version`. */
export const CODEX_VERSION_TIMEOUT_MS = 30_000;

const MAX_TIMEOUT_MS = 2_147_483_647;
const MODEL_FORMAT = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const VERSION_FORMAT = /^(?:codex-cli\s+|codex\s+)?v?(\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,64})?)(?=\s|$)/;

/** How the adapter finds and starts Codex. */
export interface CodexOptions {
  /** Runs every command. Create it without `inheritEnv`; the environment is built here. */
  readonly runner: Runner;
  /** The `codex` executable. Defaults to `codex`, looked up on the allowlisted `PATH`. */
  readonly codex?: string;
  /** Model passed as `--model`. Defaults to Codex's own choice. */
  readonly model?: string;
  /** Which variable holds the model key. Defaults to `CODEX_API_KEY`. */
  readonly modelKeyName?: CodexModelKeyName;
  /** Names copied from `parentEnv`. Defaults to `PATH`; secret-looking names are refused. */
  readonly envAllowlist?: readonly string[];
  /** Where the model key and allowlisted values come from. Defaults to `process.env`. */
  readonly parentEnv?: Readonly<Record<string, string | undefined>>;
  /** Absolute folder for the runs' home folders. Defaults to the OS temp folder. */
  readonly rootDir?: string;
  /** Timeout of the setup and of the check. Defaults to ten minutes. */
  readonly commandTimeoutMs?: number;
}

interface Settings {
  readonly runner: Runner;
  readonly codex: string;
  readonly model: string | undefined;
  readonly modelKeyName: CodexModelKeyName;
  readonly envAllowlist: readonly string[];
  readonly parentEnv: Readonly<Record<string, string | undefined>>;
  readonly rootDir: string;
  readonly commandTimeoutMs: number;
}

/** Creates the Codex adapter. Bad options are programmer errors and throw. */
export function createCodexAdapter(options: CodexOptions): HarnessAdapter {
  const settings = resolveSettings(options);
  return {
    name: CODEX_NAME,
    version: () => codexVersion(settings),
    run: (task, worktree, limits) => runCodex(settings, task, worktree, limits),
  };
}

/** The arguments `codex` is started with for `prompt`. Exported so callers can show or cache the command line. */
export function codexArgs(prompt: string, model?: string): string[] {
  return [
    'exec',
    '--json',
    '--color', 'never',
    '--sandbox', 'workspace-write',
    '--skip-git-repo-check',
    ...(model === undefined ? [] : ['--model', model]),
    '--',
    prompt,
  ];
}

/** The version in `codex --version` output such as `codex-cli 0.46.0`, or null when there is none. */
export function parseCodexVersion(output: string): string | null {
  const firstLine = output.trimStart().split('\n', 1)[0] ?? '';
  return VERSION_FORMAT.exec(firstLine.slice(0, 200))?.[1] ?? null;
}

/** The agent's environment without the key. Makes `CODEX_HOME`, since Codex refuses one that does not exist. */
async function agentEnv(settings: Settings, home: RunHome): Promise<Record<string, string>> {
  const codexHome = join(home.path, '.codex');
  await mkdir(codexHome, { recursive: true });
  return { ...commandEnv(settings.envAllowlist, settings.parentEnv, home), CODEX_HOME: codexHome };
}

async function codexVersion(settings: Settings): Promise<Result<string, ForgeError>> {
  return withRunHome(settings.rootDir, async (home) => {
    const run = await settings.runner.run(settings.codex, ['--version'], { cwd: home.path, env: await agentEnv(settings, home), timeoutMs: CODEX_VERSION_TIMEOUT_MS });
    if (!run.ok) return run;
    if (run.value.timedOut) return err(new ForgeError('TIMEOUT', `codex --version timed out after ${CODEX_VERSION_TIMEOUT_MS} ms`));
    const version = run.value.exitCode === 0 ? parseCodexVersion(run.value.stdout) : null;
    if (version !== null) return ok(version);
    return err(new ForgeError('UPSTREAM', 'codex --version did not print a version', {
      details: { exitCode: run.value.exitCode, output: maskedTail(run.value.stdout + run.value.stderr, 200) },
    }));
  });
}

async function runCodex(settings: Settings, task: Task, worktree: Worktree, limits: RunLimits): Promise<Result<HarnessRun, ForgeError>> {
  const timeoutMs = checkRunLimits(limits, task);
  if (typeof worktree?.path !== 'string' || !isAbsolute(worktree.path)) throw new TypeError('worktree.path must be an absolute path');
  const key = settings.parentEnv[settings.modelKeyName];
  if (typeof key !== 'string' || key === '') {
    return err(new ForgeError('UNAUTHORIZED', `${settings.modelKeyName} is not set; Codex needs a model key`));
  }
  const prompt = checkPromptArgument(task.prompt);
  if (!prompt.ok) return prompt;
  return withRunHome(settings.rootDir, async (home) => {
    const commands: CommandContext = {
      runner: settings.runner,
      cwd: worktree.path,
      env: commandEnv(settings.envAllowlist, settings.parentEnv, home),
      timeoutMs: settings.commandTimeoutMs,
      secrets: [key],
    };
    if (task.setup !== undefined) {
      const setup = await runSetup(commands, task.setup);
      if (!setup.ok) return setup;
    }
    const env = { ...(await agentEnv(settings, home)), [settings.modelKeyName]: key };
    const agent = await settings.runner.run(settings.codex, codexArgs(task.prompt, settings.model), {
      cwd: worktree.path, env, timeoutMs, maxOutputBytes: MAX_TRANSCRIPT_LENGTH,
    });
    if (!agent.ok) return agent;
    const transcript = parseCodexTranscript(hideSecrets(agent.value.stdout, [key]));
    const exit = agentExit(agent.value, key);
    const check = exit.status === 'timeout' ? ok(skippedCheck(task.check)) : await runCheck(commands, task.check);
    if (!check.ok) return check;
    return ok({
      agent: exit,
      transcriptStatus: transcriptStatus(transcript, exit.outputTruncated),
      transcript,
      check: check.value,
      unenforcedLimits: CODEX_UNENFORCED_LIMITS,
    });
  });
}

function agentExit(output: RunOutput, key: string): AgentExit {
  return {
    status: output.timedOut ? 'timeout' : output.exitCode === 0 ? 'completed' : 'failed',
    exitCode: output.timedOut ? null : output.exitCode,
    signal: output.signal,
    wallTimeMs: output.durationMs,
    outputTruncated: output.stdoutBytes > MAX_TRANSCRIPT_LENGTH,
    stderrTail: keptTail(output.stderr, output.stderrBytes > MAX_TRANSCRIPT_LENGTH, [key]),
  };
}

function resolveSettings(options: CodexOptions): Settings {
  if (typeof options?.runner?.run !== 'function') throw new TypeError('runner must be a forge-core Runner');
  const codex = options.codex ?? 'codex';
  if (typeof codex !== 'string' || codex === '' || codex.startsWith('-')) throw new TypeError('codex must be a command name or path');
  if (options.model !== undefined && (typeof options.model !== 'string' || !MODEL_FORMAT.test(options.model))) {
    throw new TypeError(`invalid model: ${JSON.stringify(options.model)}`);
  }
  const modelKeyName = options.modelKeyName ?? 'CODEX_API_KEY';
  if (!(CODEX_MODEL_KEY_NAMES as readonly string[]).includes(modelKeyName)) throw new TypeError(`modelKeyName must be one of ${CODEX_MODEL_KEY_NAMES.join(', ')}`);
  const envAllowlist = options.envAllowlist ?? DEFAULT_ADAPTER_ENV_ALLOWLIST;
  checkEnvAllowlist(envAllowlist);
  if (envAllowlist.includes('CODEX_HOME')) throw new TypeError('CODEX_HOME is set by the adapter and cannot be allowlisted');
  const rootDir = options.rootDir ?? tmpdir();
  if (typeof rootDir !== 'string' || !isAbsolute(rootDir)) throw new TypeError('rootDir must be an absolute path');
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  if (!Number.isFinite(commandTimeoutMs) || commandTimeoutMs <= 0 || commandTimeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`commandTimeoutMs must be a positive number of milliseconds, got ${commandTimeoutMs}`);
  }
  return {
    runner: options.runner, codex, model: options.model, modelKeyName, envAllowlist: [...envAllowlist],
    parentEnv: options.parentEnv ?? process.env, rootDir, commandTimeoutMs,
  };
}
