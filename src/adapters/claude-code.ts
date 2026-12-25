/**
 * The Claude Code adapter: runs `claude -p` headless on one task.
 *
 * The agent is started through the forge-core `Runner` with an argument array (no shell):
 *
 * ```
 * claude -p --output-format stream-json --verbose --max-turns <n> --max-budget-usd <usd>
 *   --permission-mode default [--model <model>] --allowedTools <tool>... --disallowedTools <tool>...
 *   -- <prompt>
 * ```
 *
 * The prompt comes last, after `--`, so a prompt that starts with `-` is never read as an option.
 * The tool allowlist is fixed per adapter ({@link DEFAULT_ALLOWED_TOOLS} unless set) and web tools
 * are always denied. Its environment is built from scratch: the allowlisted names (default
 * `PATH`), `HOME` and `TMPDIR` in a fresh folder outside the worktree (so no user-level Claude
 * settings, skills or memory leak into the run), two variables that turn off the updater and
 * telemetry, and the one model key. The task's setup and check never see the key, and the key's
 * value is replaced with `[REDACTED]` in the transcript and in every output tail, since the
 * agent's tools inherit it and can print it.
 *
 * Its stream-JSON output is parsed with `parseClaudeTranscript`. A timeout, a non-zero exit and a
 * malformed transcript are statuses of the run, not errors; the check runs after every run except
 * one that timed out.
 */

import { isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { ForgeError, err, ok, type Result } from 'forge-core';
import type { RunOutput, Runner } from 'forge-core/sandbox';
import type { Worktree } from '../runner/worktree.ts';
import type { Task } from '../tasks/model.ts';
import { MAX_TRANSCRIPT_LENGTH, parseClaudeTranscript, type TranscriptResult } from '../transcripts/claude.ts';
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
} from './commands.ts';
import type { AgentExit, HarnessAdapter, HarnessRun, RunLimits, TranscriptStatus } from './types.ts';

/** The adapter's name in cache keys and reports. */
export const CLAUDE_CODE_NAME = 'claude-code';
/** Tools the agent may use when {@link ClaudeCodeOptions.allowedTools} is not set: files, search, shell, skills, subagents, todos. */
export const DEFAULT_ALLOWED_TOOLS: readonly string[] = ['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Skill', 'Task', 'TodoWrite', 'Write'];
/** Always denied, whatever the config under test allows: the agent works offline on the worktree. */
export const DENIED_TOOLS: readonly string[] = ['WebFetch', 'WebSearch'];
/** Variables that can hold the model key. */
export const MODEL_KEY_NAMES = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'] as const;
/** One of {@link MODEL_KEY_NAMES}. */
export type ModelKeyName = (typeof MODEL_KEY_NAMES)[number];
/** Set for every agent run: no auto-update, telemetry or error reporting from inside a run. */
export const CLAUDE_ENV: Readonly<Record<string, string>> = {
  DISABLE_AUTOUPDATER: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
};
/** Timeout for `claude --version`. */
export const VERSION_TIMEOUT_MS = 30_000;
/** Most turns a run may be given. */
export const MAX_TURNS_LIMIT = 10_000;
/** Most dollars a run may be given. */
export const MAX_BUDGET_USD = 1000;
/** Fewest dollars a run may be given; a smaller budget would not pay for one turn. */
export const MIN_BUDGET_USD = 0.01;
/**
 * Longest prompt in UTF-8 bytes. The prompt is one command-line argument, and Linux limits one
 * argument to 128 KiB including its closing NUL (`MAX_ARG_STRLEN`). The task loader counts
 * characters, so a long non-ASCII prompt can pass it and still not fit.
 */
export const MAX_PROMPT_ARG_BYTES = 128 * 1024 - 1;

const MAX_TIMEOUT_MS = 2_147_483_647;
const MODEL_FORMAT = /^[A-Za-z0-9][A-Za-z0-9._:@[\]-]{0,127}$/;
/** A tool name such as `Read` or `mcp__srv__tool`, optionally with a rule such as `Bash(npm test:*)`. */
const TOOL_FORMAT = /^[A-Za-z][A-Za-z0-9_]{0,127}(?:\([^\u0000-\u001f\u007f()]{1,256}\))?$/;
const VERSION_FORMAT = /^v?(\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,64})?)(?=\s|$)/;

/** How the adapter finds and starts Claude Code. */
export interface ClaudeCodeOptions {
  /** Runs every command. Create it without `inheritEnv`; the environment is built here. */
  readonly runner: Runner;
  /** The `claude` executable. Defaults to `claude`, looked up on the allowlisted `PATH`. */
  readonly claude?: string;
  /** Model passed as `--model`. Defaults to Claude Code's own choice. */
  readonly model?: string;
  /** The tool allowlist. Defaults to {@link DEFAULT_ALLOWED_TOOLS}; {@link DENIED_TOOLS} are refused. */
  readonly allowedTools?: readonly string[];
  /** Which variable holds the model key. Defaults to `ANTHROPIC_API_KEY`. */
  readonly modelKeyName?: ModelKeyName;
  /** Names copied from `parentEnv`. Defaults to {@link DEFAULT_ADAPTER_ENV_ALLOWLIST}; secret-looking names are refused. */
  readonly envAllowlist?: readonly string[];
  /** Where the model key and allowlisted values come from. Defaults to `process.env`. */
  readonly parentEnv?: Readonly<Record<string, string | undefined>>;
  /** Absolute folder for the runs' home folders. Defaults to the OS temp folder. */
  readonly rootDir?: string;
  /** Timeout of the setup and of the check. Defaults to {@link DEFAULT_COMMAND_TIMEOUT_MS}. */
  readonly commandTimeoutMs?: number;
}

interface Settings {
  readonly runner: Runner;
  readonly claude: string;
  readonly model: string | undefined;
  readonly allowedTools: readonly string[];
  readonly modelKeyName: ModelKeyName;
  readonly envAllowlist: readonly string[];
  readonly parentEnv: Readonly<Record<string, string | undefined>>;
  readonly rootDir: string;
  readonly commandTimeoutMs: number;
}

/** Creates the Claude Code adapter. Bad options are programmer errors and throw. */
export function createClaudeCodeAdapter(options: ClaudeCodeOptions): HarnessAdapter {
  const settings = resolveSettings(options);
  return {
    name: CLAUDE_CODE_NAME,
    version: () => claudeVersion(settings),
    run: (task, worktree, limits) => runClaude(settings, task, worktree, limits),
  };
}

/**
 * The arguments `claude` is started with for `prompt`. Exported so callers can show or cache the
 * exact command line.
 */
export function claudeArgs(prompt: string, limits: RunLimits, allowedTools: readonly string[] = DEFAULT_ALLOWED_TOOLS, model?: string): string[] {
  return [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--max-turns', String(limits.maxTurns),
    '--max-budget-usd', String(limits.budgetUsd),
    '--permission-mode', 'default',
    ...(model === undefined ? [] : ['--model', model]),
    '--allowedTools', ...allowedTools,
    '--disallowedTools', ...DENIED_TOOLS,
    '--',
    prompt,
  ];
}

/** The version in `claude --version` output such as `2.3.0 (Claude Code)`, or null when there is none. */
export function parseClaudeVersion(output: string): string | null {
  const firstLine = output.trimStart().split('\n', 1)[0] ?? '';
  return VERSION_FORMAT.exec(firstLine.slice(0, 200))?.[1] ?? null;
}

/**
 * How readable a parsed transcript is (see {@link TranscriptStatus}). `truncated` is true when
 * the output was cut at the limit.
 */
export function transcriptStatus(transcript: TranscriptResult, truncated: boolean): TranscriptStatus {
  if (!transcript.ok || truncated) return 'malformed';
  const { issues, droppedIssues, summary } = transcript.value;
  const broken = issues.some((issue) => issue.code === 'malformed-json' || issue.code === 'invalid-message' || issue.code === 'multiple-results');
  if (broken || droppedIssues > 0) return 'malformed';
  return summary.completed ? 'complete' : 'incomplete';
}

async function claudeVersion(settings: Settings): Promise<Result<string, ForgeError>> {
  return withRunHome(settings.rootDir, async (home) => {
    const env = commandEnv(settings.envAllowlist, settings.parentEnv, home);
    const run = await settings.runner.run(settings.claude, ['--version'], { cwd: home.path, env: { ...env, ...CLAUDE_ENV }, timeoutMs: VERSION_TIMEOUT_MS });
    if (!run.ok) return run;
    if (run.value.timedOut) return err(new ForgeError('TIMEOUT', `claude --version timed out after ${VERSION_TIMEOUT_MS} ms`));
    const version = run.value.exitCode === 0 ? parseClaudeVersion(run.value.stdout) : null;
    if (version !== null) return ok(version);
    return err(new ForgeError('UPSTREAM', 'claude --version did not print a version', {
      details: { exitCode: run.value.exitCode, output: maskedTail(run.value.stdout + run.value.stderr, 200) },
    }));
  });
}

async function runClaude(settings: Settings, task: Task, worktree: Worktree, limits: RunLimits): Promise<Result<HarnessRun, ForgeError>> {
  const timeoutMs = checkRunLimits(limits, task);
  if (typeof worktree?.path !== 'string' || !isAbsolute(worktree.path)) throw new TypeError('worktree.path must be an absolute path');
  const key = settings.parentEnv[settings.modelKeyName];
  if (typeof key !== 'string' || key === '') {
    return err(new ForgeError('UNAUTHORIZED', `${settings.modelKeyName} is not set; Claude Code needs a model key`));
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
    const agent = await startAgent(settings, commands, key, task.prompt, limits, timeoutMs);
    if (!agent.ok) return agent;
    // The agent's Bash inherits the key, so a tool call such as `env` prints it; hide it before
    // the text is kept in the transcript or the stderr tail.
    const transcript = parseClaudeTranscript(hideSecrets(agent.value.stdout, [key]));
    const exit = agentExit(agent.value, key);
    const check = exit.status === 'timeout' ? ok(skippedCheck(task.check)) : await runCheck(commands, task.check);
    if (!check.ok) return check;
    return ok({ agent: exit, transcriptStatus: transcriptStatus(transcript, exit.outputTruncated), transcript, check: check.value });
  });
}

function startAgent(
  settings: Settings,
  commands: CommandContext,
  key: string,
  prompt: string,
  limits: RunLimits,
  timeoutMs: number,
): Promise<Result<RunOutput, ForgeError>> {
  const args = claudeArgs(prompt, limits, settings.allowedTools, settings.model);
  // The command environment already ends with HOME and TMPDIR; the fixed variables and the key go last.
  const env = { ...commands.env, ...CLAUDE_ENV, [settings.modelKeyName]: key };
  return settings.runner.run(settings.claude, args, { cwd: commands.cwd, env, timeoutMs, maxOutputBytes: MAX_TRANSCRIPT_LENGTH });
}

function agentExit(output: RunOutput, key: string): AgentExit {
  const status = output.timedOut ? 'timeout' : output.exitCode === 0 ? 'completed' : 'failed';
  return {
    status,
    exitCode: output.timedOut ? null : output.exitCode,
    signal: output.signal,
    wallTimeMs: output.durationMs,
    outputTruncated: output.stdoutBytes > MAX_TRANSCRIPT_LENGTH,
    stderrTail: keptTail(output.stderr, output.stderrBytes > MAX_TRANSCRIPT_LENGTH, [key]),
  };
}

/**
 * Fails with `INVALID_INPUT` for a prompt that cannot be passed as one argument, before anything
 * runs. Shared by the adapters that pass the prompt on the command line.
 */
export function checkPromptArgument(prompt: string): Result<void, ForgeError> {
  if (typeof prompt !== 'string') throw new TypeError('task.prompt must be a string');
  if (prompt.includes('\0')) return err(new ForgeError('INVALID_INPUT', 'the prompt contains a NUL character, which no command-line argument can hold'));
  const bytes = Buffer.byteLength(prompt, 'utf8');
  if (bytes > MAX_PROMPT_ARG_BYTES) {
    return err(new ForgeError('INVALID_INPUT', `the prompt is ${bytes} bytes in UTF-8; one command-line argument holds at most ${MAX_PROMPT_ARG_BYTES}`, {
      details: { promptBytes: bytes, maxBytes: MAX_PROMPT_ARG_BYTES },
    }));
  }
  return ok(undefined);
}

/** Throws for limits outside their ranges; returns the agent's timeout in milliseconds. Shared by the adapters. */
export function checkRunLimits(limits: RunLimits, task: Task): number {
  const { maxTurns, budgetUsd } = limits ?? {};
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 1 || maxTurns > MAX_TURNS_LIMIT) {
    throw new RangeError(`maxTurns must be a whole number from 1 to ${MAX_TURNS_LIMIT}, got ${maxTurns}`);
  }
  if (!Number.isFinite(budgetUsd) || budgetUsd < MIN_BUDGET_USD || budgetUsd > MAX_BUDGET_USD) {
    throw new RangeError(`budgetUsd must be from ${MIN_BUDGET_USD} to ${MAX_BUDGET_USD}, got ${budgetUsd}`);
  }
  const timeoutMs = limits.timeoutMs ?? task.timeoutSec * 1000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`the agent timeout must be a positive number of milliseconds up to ${MAX_TIMEOUT_MS}, got ${timeoutMs}`);
  }
  return timeoutMs;
}

function resolveSettings(options: ClaudeCodeOptions): Settings {
  if (typeof options?.runner?.run !== 'function') throw new TypeError('runner must be a forge-core Runner');
  const claude = options.claude ?? 'claude';
  if (typeof claude !== 'string' || claude === '' || claude.startsWith('-')) throw new TypeError('claude must be a command name or path');
  if (options.model !== undefined && (typeof options.model !== 'string' || !MODEL_FORMAT.test(options.model))) {
    throw new TypeError(`invalid model: ${JSON.stringify(options.model)}`);
  }
  const allowedTools = options.allowedTools ?? DEFAULT_ALLOWED_TOOLS;
  checkTools(allowedTools);
  const modelKeyName = options.modelKeyName ?? 'ANTHROPIC_API_KEY';
  if (!(MODEL_KEY_NAMES as readonly string[]).includes(modelKeyName)) throw new TypeError(`modelKeyName must be one of ${MODEL_KEY_NAMES.join(', ')}`);
  const envAllowlist = options.envAllowlist ?? DEFAULT_ADAPTER_ENV_ALLOWLIST;
  checkEnvAllowlist(envAllowlist);
  const rootDir = options.rootDir ?? tmpdir();
  if (typeof rootDir !== 'string' || !isAbsolute(rootDir)) throw new TypeError('rootDir must be an absolute path');
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  if (!Number.isFinite(commandTimeoutMs) || commandTimeoutMs <= 0 || commandTimeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`commandTimeoutMs must be a positive number of milliseconds, got ${commandTimeoutMs}`);
  }
  const parentEnv = options.parentEnv ?? process.env;
  return { runner: options.runner, claude, model: options.model, allowedTools: [...allowedTools], modelKeyName, envAllowlist: [...envAllowlist], parentEnv, rootDir, commandTimeoutMs };
}

function checkTools(tools: readonly string[]): void {
  if (!Array.isArray(tools) || tools.length === 0) throw new TypeError('allowedTools must be a non-empty array');
  for (const tool of tools) {
    if (typeof tool !== 'string' || !TOOL_FORMAT.test(tool)) throw new TypeError(`invalid tool: ${JSON.stringify(tool)}`);
    const name = tool.replace(/\(.*$/, '');
    if (DENIED_TOOLS.includes(name)) throw new TypeError(`${name} is always denied and cannot be allowed`);
  }
}
