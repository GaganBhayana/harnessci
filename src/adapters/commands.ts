/**
 * Steps of a run that are the same for every harness: the private home folder each run gets, the
 * environment commands see, and the task's setup and check commands.
 *
 * Setup and check commands are shell commands from task files (see `src/tasks/model.ts`), so
 * they run as `/bin/sh -c <command>` through the forge-core `Runner`: the command is one argument
 * of the shell and nothing else is interpolated into it. They get only the allowlisted variables,
 * `HOME` and `TMPDIR` pointing into the run's home folder, and never the model key.
 */

import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ForgeError, REDACTED, err, ok, redactString, type Result } from 'forge-core';
import { buildChildEnv, type RunOutput, type Runner } from 'forge-core/sandbox';
import type { TaskCheck } from '../tasks/model.ts';
import type { CheckRun } from './types.ts';

/** Timeout for the setup and for the check when an adapter is not given one: ten minutes. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 600_000;
/** Parent environment variables passed to the harness and to setup and check by default. */
export const DEFAULT_ADAPTER_ENV_ALLOWLIST: readonly string[] = ['PATH'];
/** Shell that runs setup and check commands. */
export const TASK_SHELL = '/bin/sh';
/** Most characters of output kept in a tail. */
export const MAX_OUTPUT_TAIL = 4000;
/**
 * Bytes of stdout, and separately of stderr, kept from setup and check commands by default. The
 * runner keeps the start of the output, so this is large enough for verbose test suites to end,
 * with their summary, inside it.
 */
export const MAX_COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024;
/** Starts a tail whose output went past the kept bytes, so it is not read as the end of the output. */
export const OUTPUT_CUT_MARKER = '[output cut: only the start of the output was kept; this is the end of that part]\n';

/** Names that look like they hold a secret; {@link checkEnvAllowlist} refuses them. */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|COOKIE|SESSION/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RM_TREE = { recursive: true, force: true } as const;

/** A run's private home folder, removed after the run. */
export interface RunHome {
  /** Absolute real path, set as `HOME`. */
  readonly path: string;
  /** A folder inside it, set as `TMPDIR`. */
  readonly tmp: string;
}

/** Where and how a task command runs. */
export interface CommandContext {
  /** Create it without `inheritEnv`, so {@link CommandContext.env} is all the command sees. */
  readonly runner: Runner;
  /** The worktree folder. */
  readonly cwd: string;
  /** The command's whole environment, such as from {@link commandEnv}. */
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** Bytes of stdout, and separately of stderr, kept. Defaults to {@link MAX_COMMAND_OUTPUT_BYTES}. */
  readonly maxOutputBytes?: number;
  /**
   * Exact values hidden from output tails (see {@link hideSecrets}), such as the model key: the
   * command never gets it, but an agent that ran before could have written it into a file the
   * check prints.
   */
  readonly secrets?: readonly string[];
}

/**
 * Throws a `TypeError` for an invalid variable name or one that looks like a secret (it contains
 * `KEY`, `TOKEN`, `SECRET`, `PASSW`, `CREDENTIAL`, `AUTH`, `COOKIE` or `SESSION`), so an
 * allowlist cannot pass a credential to the agent or to task commands.
 */
export function checkEnvAllowlist(names: readonly string[]): void {
  if (!Array.isArray(names)) throw new TypeError('envAllowlist must be an array');
  for (const name of names) {
    if (typeof name !== 'string' || !ENV_NAME.test(name)) {
      throw new TypeError(`invalid environment variable name: ${JSON.stringify(name)}`);
    }
    if (SECRET_NAME.test(name)) throw new TypeError(`${name} looks like a secret and cannot be allowlisted`);
  }
}

/** The environment of setup and check: allowlisted names set in `parentEnv`, then `HOME` and `TMPDIR` from `home`. */
export function commandEnv(
  allowlist: readonly string[],
  parentEnv: Readonly<Record<string, string | undefined>>,
  home: RunHome,
): Record<string, string> {
  return buildChildEnv(allowlist, parentEnv, { HOME: home.path, TMPDIR: home.tmp });
}

/**
 * Runs `work` with a fresh home folder made in `rootDir` and removes the folder afterwards, also
 * when `work` throws (the error is thrown again). Fails with `UPSTREAM` when the folder cannot be
 * made, or cannot be removed after a successful `work`.
 */
export async function withRunHome<T>(
  rootDir: string,
  work: (home: RunHome) => Promise<Result<T, ForgeError>>,
): Promise<Result<T, ForgeError>> {
  let path: string;
  try {
    path = await realpath(await mkdtemp(join(rootDir, 'harnessci-home-')));
  } catch (error) {
    return err(new ForgeError('UPSTREAM', `cannot create a home folder in ${rootDir}`, { cause: error }));
  }
  let outcome: Result<T, ForgeError>;
  try {
    const tmp = join(path, 'tmp');
    await mkdir(tmp);
    outcome = await work({ path, tmp });
  } catch (error) {
    await rm(path, RM_TREE).catch(() => undefined);
    throw error;
  }
  try {
    await rm(path, RM_TREE);
  } catch (error) {
    if (outcome.ok) return err(new ForgeError('UPSTREAM', `cannot remove the run's home folder ${path}`, { cause: error }));
  }
  return outcome;
}

/**
 * Runs the task's setup command. Fails with `TIMEOUT` when it runs past the limit and `UPSTREAM`
 * when it exits non-zero, with the end of its output in the error's details.
 */
export async function runSetup(context: CommandContext, command: string): Promise<Result<void, ForgeError>> {
  const run = await runShell(context, command);
  if (!run.ok) return run;
  const details = { exitCode: run.value.exitCode, outputTruncated: run.value.truncated, outputTail: outputTail(run.value, context.secrets) };
  if (run.value.timedOut) {
    return err(new ForgeError('TIMEOUT', `task setup timed out after ${context.timeoutMs} ms`, { details }));
  }
  if (run.value.exitCode !== 0) {
    return err(new ForgeError('UPSTREAM', `task setup failed with exit code ${String(run.value.exitCode)}`, { details }));
  }
  return ok(undefined);
}

/** Runs the task's check command and compares its exit code with `check.expectExit`. */
export async function runCheck(context: CommandContext, check: TaskCheck): Promise<Result<CheckRun, ForgeError>> {
  const run = await runShell(context, check.command);
  if (!run.ok) return run;
  const { exitCode, timedOut, durationMs } = run.value;
  const status = timedOut ? 'timeout' : exitCode === check.expectExit ? 'passed' : 'failed';
  return ok({
    status,
    exitCode: timedOut ? null : exitCode,
    expectExit: check.expectExit,
    wallTimeMs: durationMs,
    outputTruncated: run.value.truncated,
    outputTail: outputTail(run.value, context.secrets),
  });
}

/** The check of a run whose check did not run. */
export function skippedCheck(check: TaskCheck): CheckRun {
  return { status: 'skipped', exitCode: null, expectExit: check.expectExit, wallTimeMs: null, outputTruncated: false, outputTail: '' };
}

/**
 * `text` with every occurrence of each secret replaced by forge-core's `REDACTED`, both as
 * written and as escaped inside a JSON string, so it also works on stream-JSON output. Matching
 * the exact value catches any key shape, which pattern-based masking cannot. Empty secrets are
 * ignored. A secret that was encoded or split before it was printed is not found.
 */
export function hideSecrets(text: string, secrets: readonly string[]): string {
  let hidden = text;
  for (const secret of secrets) {
    if (secret === '') continue;
    const escaped = JSON.stringify(secret).slice(1, -1);
    hidden = hidden.replaceAll(escaped, REDACTED);
    if (escaped !== secret) hidden = hidden.replaceAll(secret, REDACTED);
  }
  return hidden;
}

/**
 * The tail of captured output: {@link maskedTail} of `text` with `secrets` hidden first, and
 * {@link OUTPUT_CUT_MARKER} in front when the output was cut at the runner's cap (`truncated`),
 * all within {@link MAX_OUTPUT_TAIL} characters.
 */
export function keptTail(text: string, truncated: boolean, secrets: readonly string[] = []): string {
  const hidden = hideSecrets(text, secrets);
  return truncated ? OUTPUT_CUT_MARKER + maskedTail(hidden, MAX_OUTPUT_TAIL - OUTPUT_CUT_MARKER.length) : maskedTail(hidden);
}

/**
 * The last `max` characters of `text` with token-shaped strings masked. Masking runs on a
 * slightly longer tail first, so a token cut by the slice is still recognised.
 */
export function maskedTail(text: string, max = MAX_OUTPUT_TAIL): string {
  const masked = redactString(text.slice(-(max + 512)));
  return masked.length <= max ? masked : masked.slice(masked.length - max);
}

function runShell(context: CommandContext, command: string): Promise<Result<RunOutput, ForgeError>> {
  if (typeof command !== 'string' || command.trim() === '') throw new TypeError('a task command must be a non-empty string');
  const maxOutputBytes = context.maxOutputBytes ?? MAX_COMMAND_OUTPUT_BYTES;
  return context.runner.run(TASK_SHELL, ['-c', command], { cwd: context.cwd, env: context.env, timeoutMs: context.timeoutMs, maxOutputBytes });
}

/** Stdout then stderr, on a new line when stdout does not end with one, as a {@link keptTail}. */
function outputTail(output: RunOutput, secrets: readonly string[] = []): string {
  const { stdout, stderr } = output;
  const gap = stdout !== '' && stderr !== '' && !stdout.endsWith('\n') ? '\n' : '';
  return keptTail(stdout + gap + stderr, output.truncated, secrets);
}
