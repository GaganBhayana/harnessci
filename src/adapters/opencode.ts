/**
 * The OpenCode adapter: runs `opencode run` headless on one task.
 *
 * The agent is started through the forge-core `Runner` with an argument array (no shell):
 *
 * ```
 * opencode run --format json [--model <provider/model>] -- <prompt>
 * ```
 *
 * The prompt comes last, after `--`, so a prompt that starts with `-` is not read as an option.
 * The runner gives the agent no stdin (`/dev/null`), so the text OpenCode reads from a non-terminal
 * stdin is empty. `--auto` is not passed: the config under test decides which tools need approval.
 *
 * The environment is built as for the other adapters (see `src/adapters/commands.ts`): the
 * allowlisted names, `HOME` and `TMPDIR` in a fresh folder outside the worktree, the four XDG base
 * folders inside it (so no user-level OpenCode config, auth file, sessions or plugins leak in), and
 * the one model key. `OPENCODE_CONFIG_CONTENT` adds {@link OPENCODE_CONFIG_OVERRIDES}: the web
 * tools denied, no update check and no session sharing. It is merged over the project's own
 * `opencode.json`, which stays the config under test. The web-tool deny is a default, not a
 * boundary: OpenCode lets agent-level permissions override global ones, so a config under test that
 * allows `webfetch` for an agent gets it, and the agent's shell can reach the network anyway. The task's setup and check never see the key, and its value is hidden in the transcript and
 * in every output tail.
 *
 * `opencode run` has no turn or spending limit flag, so every run reports `maxTurns` and
 * `budgetUsd` in `unenforcedLimits`. Unlike Codex it reports cost per step, so the transcript has a
 * `costUsd` once the run ended. The wall-clock timeout is enforced by the runner. Output is parsed
 * with `parseOpenCodeTranscript`.
 */

import { mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { ForgeError, err, ok, type Result } from 'forge-core';
import type { RunOutput, Runner } from 'forge-core/sandbox';
import type { Worktree } from '../runner/worktree.ts';
import type { Task } from '../tasks/model.ts';
import { MAX_TRANSCRIPT_LENGTH } from '../transcripts/claude.ts';
import { parseOpenCodeTranscript } from '../transcripts/opencode.ts';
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
export const OPENCODE_NAME = 'opencode';
/** Variables that can hold the model key; OpenCode reads each for its provider. */
export const OPENCODE_MODEL_KEY_NAMES = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY'] as const;
/** One of {@link OPENCODE_MODEL_KEY_NAMES}. */
export type OpenCodeModelKeyName = (typeof OPENCODE_MODEL_KEY_NAMES)[number];
/** Limits `opencode run` has no flag for; reported on every run. */
export const OPENCODE_UNENFORCED_LIMITS: readonly UnenforcedLimit[] = ['maxTurns', 'budgetUsd'];
/** Timeout for `opencode --version`. */
export const OPENCODE_VERSION_TIMEOUT_MS = 30_000;
/**
 * Config merged over the project's config on every run, through `OPENCODE_CONFIG_CONTENT`: web
 * tools denied, no update check, no session sharing. The deny is global, so agent-level
 * permissions in the project's config still win over it.
 */
export const OPENCODE_CONFIG_OVERRIDES: Readonly<Record<string, unknown>> = Object.freeze({
  permission: Object.freeze({ webfetch: 'deny', websearch: 'deny' }),
  autoupdate: false,
  share: 'disabled',
});
/** XDG base folders made inside each run's home folder. */
export const OPENCODE_XDG_DIRS: Readonly<Record<string, string>> = Object.freeze({
  XDG_CONFIG_HOME: '.config',
  XDG_DATA_HOME: '.local/share',
  XDG_CACHE_HOME: '.cache',
  XDG_STATE_HOME: '.local/state',
});

const MAX_TIMEOUT_MS = 2_147_483_647;
/** `provider/model`, such as `anthropic/claude-sonnet-4-5` or `openrouter/openai/gpt-5`. */
const MODEL_FORMAT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const VERSION_FORMAT = /^(?:opencode\s+)?v?(\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,64})?)(?=\s|$)/;
/** Names the adapter sets itself, so they cannot be allowlisted. */
const RESERVED_NAME = /^(?:OPENCODE_|XDG_)/;

/** How the adapter finds and starts OpenCode. */
export interface OpenCodeOptions {
  /** Runs every command. Create it without `inheritEnv`; the environment is built here. */
  readonly runner: Runner;
  /** The `opencode` executable. Defaults to `opencode`, looked up on the allowlisted `PATH`. */
  readonly opencode?: string;
  /** Model passed as `--model`, as `provider/model`. Defaults to OpenCode's own choice. */
  readonly model?: string;
  /** Which variable holds the model key. Defaults to `ANTHROPIC_API_KEY`. */
  readonly modelKeyName?: OpenCodeModelKeyName;
  /** Names copied from `parentEnv`. Defaults to `PATH`; secret-looking, `OPENCODE_*` and `XDG_*` names are refused. */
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
  readonly opencode: string;
  readonly model: string | undefined;
  readonly modelKeyName: OpenCodeModelKeyName;
  readonly envAllowlist: readonly string[];
  readonly parentEnv: Readonly<Record<string, string | undefined>>;
  readonly rootDir: string;
  readonly commandTimeoutMs: number;
}

/** Creates the OpenCode adapter. Bad options are programmer errors and throw. */
export function createOpenCodeAdapter(options: OpenCodeOptions): HarnessAdapter {
  const settings = resolveSettings(options);
  return {
    name: OPENCODE_NAME,
    version: () => openCodeVersion(settings),
    run: (task, worktree, limits) => runOpenCode(settings, task, worktree, limits),
  };
}

/** The arguments `opencode` is started with for `prompt`. Exported so callers can show or cache the command line. */
export function openCodeArgs(prompt: string, model?: string): string[] {
  return ['run', '--format', 'json', ...(model === undefined ? [] : ['--model', model]), '--', prompt];
}

/** The version in `opencode --version` output such as `1.0.150`, or null when there is none. */
export function parseOpenCodeVersion(output: string): string | null {
  const firstLine = output.trimStart().split('\n', 1)[0] ?? '';
  return VERSION_FORMAT.exec(firstLine.slice(0, 200))?.[1] ?? null;
}

/** The agent's environment without the key. Makes the XDG folders inside the run's home. */
async function agentEnv(settings: Settings, home: RunHome): Promise<Record<string, string>> {
  const xdg: Record<string, string> = {};
  for (const [name, relative] of Object.entries(OPENCODE_XDG_DIRS)) {
    const path = join(home.path, relative);
    await mkdir(path, { recursive: true });
    xdg[name] = path;
  }
  return {
    ...commandEnv(settings.envAllowlist, settings.parentEnv, home),
    ...xdg,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(OPENCODE_CONFIG_OVERRIDES),
  };
}

async function openCodeVersion(settings: Settings): Promise<Result<string, ForgeError>> {
  return withRunHome(settings.rootDir, async (home) => {
    const run = await settings.runner.run(settings.opencode, ['--version'], { cwd: home.path, env: await agentEnv(settings, home), timeoutMs: OPENCODE_VERSION_TIMEOUT_MS });
    if (!run.ok) return run;
    if (run.value.timedOut) return err(new ForgeError('TIMEOUT', `opencode --version timed out after ${OPENCODE_VERSION_TIMEOUT_MS} ms`));
    const version = run.value.exitCode === 0 ? parseOpenCodeVersion(run.value.stdout) : null;
    if (version !== null) return ok(version);
    return err(new ForgeError('UPSTREAM', 'opencode --version did not print a version', {
      details: { exitCode: run.value.exitCode, output: maskedTail(run.value.stdout + run.value.stderr, 200) },
    }));
  });
}

async function runOpenCode(settings: Settings, task: Task, worktree: Worktree, limits: RunLimits): Promise<Result<HarnessRun, ForgeError>> {
  const timeoutMs = checkRunLimits(limits, task);
  if (typeof worktree?.path !== 'string' || !isAbsolute(worktree.path)) throw new TypeError('worktree.path must be an absolute path');
  const key = settings.parentEnv[settings.modelKeyName];
  if (typeof key !== 'string' || key === '') {
    return err(new ForgeError('UNAUTHORIZED', `${settings.modelKeyName} is not set; OpenCode needs a model key`));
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
    const agent = await settings.runner.run(settings.opencode, openCodeArgs(task.prompt, settings.model), {
      cwd: worktree.path, env, timeoutMs, maxOutputBytes: MAX_TRANSCRIPT_LENGTH,
    });
    if (!agent.ok) return agent;
    const transcript = parseOpenCodeTranscript(hideSecrets(agent.value.stdout, [key]));
    const exit = agentExit(agent.value, key);
    const check = exit.status === 'timeout' ? ok(skippedCheck(task.check)) : await runCheck(commands, task.check);
    if (!check.ok) return check;
    return ok({
      agent: exit,
      transcriptStatus: transcriptStatus(transcript, exit.outputTruncated),
      transcript,
      check: check.value,
      unenforcedLimits: OPENCODE_UNENFORCED_LIMITS,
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

function resolveSettings(options: OpenCodeOptions): Settings {
  if (typeof options?.runner?.run !== 'function') throw new TypeError('runner must be a forge-core Runner');
  const opencode = options.opencode ?? 'opencode';
  if (typeof opencode !== 'string' || opencode === '' || opencode.startsWith('-')) throw new TypeError('opencode must be a command name or path');
  if (options.model !== undefined && (typeof options.model !== 'string' || !MODEL_FORMAT.test(options.model))) {
    throw new TypeError(`invalid model (expected provider/model): ${JSON.stringify(options.model)}`);
  }
  const modelKeyName = options.modelKeyName ?? 'ANTHROPIC_API_KEY';
  if (!(OPENCODE_MODEL_KEY_NAMES as readonly string[]).includes(modelKeyName)) {
    throw new TypeError(`modelKeyName must be one of ${OPENCODE_MODEL_KEY_NAMES.join(', ')}`);
  }
  const envAllowlist = options.envAllowlist ?? DEFAULT_ADAPTER_ENV_ALLOWLIST;
  checkEnvAllowlist(envAllowlist);
  const reserved = envAllowlist.find((name) => RESERVED_NAME.test(name));
  if (reserved !== undefined) throw new TypeError(`${reserved} is set by the adapter and cannot be allowlisted`);
  const rootDir = options.rootDir ?? tmpdir();
  if (typeof rootDir !== 'string' || !isAbsolute(rootDir)) throw new TypeError('rootDir must be an absolute path');
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  if (!Number.isFinite(commandTimeoutMs) || commandTimeoutMs <= 0 || commandTimeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`commandTimeoutMs must be a positive number of milliseconds, got ${commandTimeoutMs}`);
  }
  return {
    runner: options.runner, opencode, model: options.model, modelKeyName, envAllowlist: [...envAllowlist],
    parentEnv: options.parentEnv ?? process.env, rootDir, commandTimeoutMs,
  };
}
