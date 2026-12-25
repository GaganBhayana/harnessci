/**
 * The `harnessci` command line. One subcommand so far:
 *
 * ```
 * harnessci run --base <ref> --head <ref> --budget-usd <x> [--tasks <glob>] [--repeats <n>]
 *               [--smoke] [--max-turns <n>] [--model <id>] [--cache-dir <abs path>]
 * ```
 *
 * Run it from the repository's clone: `node src/cli.ts run …` (Node 22.18+ runs the TypeScript
 * sources directly). The report goes to stdout and progress to stderr. Exit codes: 0 no
 * significant regression or nothing to run, 1 significant regression, 2 invalid arguments or a
 * run that could not happen. `--budget-usd` is required: every run costs money. The cache folder
 * defaults to `~/.cache/harnessci` and may not be inside the repository, because whoever can write
 * it can plant results (see `src/cache/store.ts`).
 *
 * The `--head` config steers an agent that holds the model key and has a shell, so run it only on
 * heads whose authors you would trust with the key (see `src/run/command.ts`).
 */

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ForgeError, err, ok, type Result } from 'forge-core';
import { createLocalRunner } from 'forge-core/sandbox';
import { MAX_BUDGET_USD, MAX_TURNS_LIMIT, createClaudeCodeAdapter } from './adapters/claude-code.ts';
import { createFileResultCache } from './cache/store.ts';
import { DEFAULT_MAX_TURNS, DEFAULT_REPEATS, MIN_RUN_BUDGET_USD, runHarness } from './run/command.ts';
import type { RunCommandOptions, RunEnvironment } from './run/command.ts';
import { createGitRunEnvironment } from './run/git.ts';

/** Most repeats per task and side. */
export const MAX_REPEATS = 100;
/** Model id used in cache keys when `--model` is left out (Claude Code picks the model). */
export const DEFAULT_MODEL_KEY = 'default';

/** Parsed `harnessci run` arguments. */
export interface RunArgs extends RunCommandOptions {
  readonly model?: string;
  readonly cacheDir?: string;
}

const USAGE = 'usage: harnessci run --base <ref> --head <ref> --budget-usd <x> [--tasks <glob>] [--repeats <n> | --smoke] [--max-turns <n>] [--model <id>] [--cache-dir <path>]';

/** Parses the arguments after `run`. Errors are `INVALID_INPUT` with a message for the user. */
export function parseRunArgs(args: readonly string[]): Result<RunArgs, ForgeError> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        base: { type: 'string' },
        head: { type: 'string' },
        tasks: { type: 'string' },
        repeats: { type: 'string' },
        'budget-usd': { type: 'string' },
        smoke: { type: 'boolean', default: false },
        'max-turns': { type: 'string' },
        model: { type: 'string' },
        'cache-dir': { type: 'string' },
      },
    });
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error));
  }
  const v = parsed.values;
  for (const name of ['base', 'head'] as const) {
    const ref = v[name];
    if (ref === undefined || ref === '') return invalid(`--${name} is required`);
    if (ref.startsWith('-')) return invalid(`--${name} must not start with "-"`);
  }
  if (v['budget-usd'] === undefined) return invalid('--budget-usd is required');
  const budget = Number(v['budget-usd']);
  if (!/^\d+(\.\d+)?$/.test(v['budget-usd']) || budget < MIN_RUN_BUDGET_USD || budget > MAX_BUDGET_USD) {
    return invalid(`--budget-usd must be a number from ${MIN_RUN_BUDGET_USD} to ${MAX_BUDGET_USD}`);
  }
  if (v.smoke && v.repeats !== undefined) return invalid('--smoke runs 1 repeat; leave out --repeats');
  const repeats = wholeNumber(v.repeats, DEFAULT_REPEATS);
  if (repeats === null || repeats < 1 || repeats > MAX_REPEATS) return invalid(`--repeats must be a whole number from 1 to ${MAX_REPEATS}`);
  const maxTurns = wholeNumber(v['max-turns'], DEFAULT_MAX_TURNS);
  if (maxTurns === null || maxTurns < 1 || maxTurns > MAX_TURNS_LIMIT) return invalid(`--max-turns must be a whole number from 1 to ${MAX_TURNS_LIMIT}`);
  if (v.tasks === '') return invalid('--tasks must not be empty');
  if (v['cache-dir'] !== undefined && !isAbsolute(v['cache-dir'])) return invalid('--cache-dir must be an absolute path');
  return ok({
    base: v.base!,
    head: v.head!,
    budgetUsd: budget,
    repeats,
    smoke: v.smoke ?? false,
    maxTurns,
    ...(v.tasks !== undefined && { tasks: v.tasks }),
    ...(v.model !== undefined && { model: v.model }),
    ...(v['cache-dir'] !== undefined && { cacheDir: v['cache-dir'] }),
  });
}

/** Where the command writes. */
export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

/** Builds the environment for a run; replaced in tests. */
export type EnvironmentFactory = (args: RunArgs, cwd: string) => Result<RunEnvironment, ForgeError>;

/** Runs the command line `argv` (without `node` and the script) and returns the exit code. */
export async function main(argv: readonly string[], io: CliIo, makeEnvironment: EnvironmentFactory = defaultEnvironment, cwd = process.cwd()): Promise<number> {
  const [command, ...rest] = argv;
  if (command !== 'run') {
    io.stderr(`${command === undefined ? 'missing command' : `unknown command: ${command.slice(0, 50)}`}\n${USAGE}\n`);
    return 2;
  }
  const args = parseRunArgs(rest);
  if (!args.ok) {
    io.stderr(`${args.error.message}\n${USAGE}\n`);
    return 2;
  }
  const env = makeEnvironment(args.value, cwd);
  if (!env.ok) {
    io.stderr(`${env.error.message}\n`);
    return 2;
  }
  const outcome = await runHarness(args.value, env.value);
  for (const message of outcome.messages) io.stderr(`${message}\n`);
  if (outcome.report !== '') io.stdout(outcome.report);
  return outcome.exitCode;
}

/** The real environment: git in `cwd`, Claude Code, and the file cache outside the repository. */
export function defaultEnvironment(args: RunArgs, cwd: string): Result<RunEnvironment, ForgeError> {
  const cacheDir = args.cacheDir ?? join(homedir(), '.cache', 'harnessci');
  if (isInside(cacheDir, cwd)) return err(new ForgeError('INVALID_INPUT', '--cache-dir must be outside the repository: code under review could plant results there'));
  const runner = createLocalRunner();
  const adapter = createClaudeCodeAdapter({ runner, ...(args.model !== undefined && { model: args.model }) });
  return ok(createGitRunEnvironment({ runner, repoDir: resolve(cwd), adapter, model: args.model ?? DEFAULT_MODEL_KEY, cache: createFileResultCache({ root: cacheDir }) }));
}

/** True when `path` is `dir` or inside it, comparing real paths where they exist. */
export function isInside(path: string, dir: string): boolean {
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const rel = relative(real(dir), real(path));
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function isEntryPoint(entry: string | undefined): boolean {
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

function wholeNumber(text: string | undefined, fallback: number): number | null {
  if (text === undefined) return fallback;
  return /^\d{1,9}$/.test(text) ? Number(text) : null;
}

function invalid(message: string): Result<never, ForgeError> {
  return err(new ForgeError('INVALID_INPUT', message));
}

if (isEntryPoint(process.argv[1])) {
  const code = await main(process.argv.slice(2), { stdout: (t) => process.stdout.write(t), stderr: (t) => process.stderr.write(t) });
  process.exitCode = code;
}
