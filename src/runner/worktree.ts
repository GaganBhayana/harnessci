/**
 * Throwaway git worktrees, one per run.
 *
 * {@link withWorktree} adds a detached worktree of a local clone at a commit, applies the task's
 * start-state patch, copies in the config under test (the base or the PR's files), hands the
 * folder to the run and removes it afterwards, whether the run returns, fails or throws.
 *
 * Every git call goes through a forge-core `Runner`: an argument array (never a shell), the
 * environment built here (allowlisted names plus {@link GIT_ENV}, nothing else) and a timeout.
 * Create the runner without `inheritEnv`, so this environment is all git sees. Repository hooks
 * and fsmonitor are turned off for every call, and system and global git config are not read.
 *
 * A worktree shares the clone's git folder with the run: its config, `info/attributes`, refs
 * (branches, tags, the stash) and objects. A run that sets a filter driver there could make the
 * next run's checkout execute a command, so the clone's `config` and `info/attributes` are put
 * back as they were before each run. Refs and objects are not: branches, tags or stashes a run
 * leaves are seen by later runs, and a run can read every commit the clone holds. Pass full
 * commit ids, and use a clone without history the tasks should not see.
 */

import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { ForgeError, err, ok, type ErrorCode, type Result } from 'forge-core';
import type { RunOutput, Runner } from 'forge-core/sandbox';

/** Timeout for one git call when {@link WorktreeOptions.gitTimeoutMs} is not set. */
export const DEFAULT_GIT_TIMEOUT_MS = 120_000;

/** Parent environment variables passed to git by default. */
export const DEFAULT_ENV_ALLOWLIST: readonly string[] = ['PATH'];

/** Set for every git call, on top of the allowlisted variables. */
export const GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
};

/** Passed before every git subcommand: no repository hooks, no fsmonitor daemon. */
const GIT_FLAGS: readonly string[] = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

/** Files in the clone's git folder that can make git run commands, put back after every run. */
const GUARDED_FILES: readonly string[] = ['config', 'info/attributes'];

/** Longest ref or config path accepted. */
const MAX_REF_LENGTH = 256;
const MAX_PATH_LENGTH = 4096;
/** Most bytes of git's stderr quoted in an error message. */
const MAX_STDERR_IN_MESSAGE = 500;

/** Where worktrees come from and how git is called. */
export interface WorktreeOptions {
  /** Runs git. Create it without `inheritEnv`; the environment comes from {@link envAllowlist}. */
  readonly runner: Runner;
  /** Absolute path to the local clone worktrees are added from. */
  readonly repoDir: string;
  /** Absolute folder that holds the throwaway worktrees. Defaults to the OS temp folder. */
  readonly rootDir?: string;
  /** The git executable. Defaults to `git`, looked up on the allowlisted `PATH`. */
  readonly git?: string;
  /** Names copied from `parentEnv` into git's environment. Defaults to {@link DEFAULT_ENV_ALLOWLIST}. `GIT_*` names are refused. */
  readonly envAllowlist?: readonly string[];
  /** Where allowlisted values come from. Defaults to `process.env`. */
  readonly parentEnv?: Readonly<Record<string, string | undefined>>;
  /** Timeout for each git call. Defaults to {@link DEFAULT_GIT_TIMEOUT_MS}. */
  readonly gitTimeoutMs?: number;
}

/** One config file under test. `content: null` removes the file from the worktree. */
export interface ConfigFile {
  /** Repository-relative POSIX path, such as `.claude/skills/x/SKILL.md`. */
  readonly path: string;
  readonly content: string | Uint8Array | null;
}

/** What to put in the worktree before the run. */
export interface WorktreeSpec {
  /** Commit, tag or branch to check out (detached). Untrusted: a value starting with `-` is refused. */
  readonly commit: string;
  /** Patch applied with `git apply` after checkout, such as a mined task's `startStatePatch`. */
  readonly startStatePatch?: string;
  /** Config files written after the patch, so they win over it. */
  readonly config?: readonly ConfigFile[];
}

/** The prepared worktree handed to the run. */
export interface Worktree {
  /** Absolute, real path of the worktree folder. */
  readonly path: string;
  /** Full id of the checked-out commit. */
  readonly commit: string;
}

interface Settings {
  readonly runner: Runner;
  readonly repoDir: string;
  readonly rootDir: string;
  readonly git: string;
  readonly env: Readonly<Record<string, string>>;
  readonly gitTimeoutMs: number;
}

/**
 * Runs `work` in a fresh worktree prepared from `spec`, then removes the worktree.
 *
 * Returns the value of `work`, or an error when the worktree cannot be prepared or removed:
 * `INVALID_INPUT` for a bad ref, config path or a patch that does not apply, `NOT_FOUND` for an
 * unknown commit, `TIMEOUT` when a git call times out and `UPSTREAM` for other git or file
 * failures. If `work` throws, the worktree is removed and the error is thrown again. Bad options
 * are programmer errors and throw.
 */
export async function withWorktree<T>(
  options: WorktreeOptions,
  spec: WorktreeSpec,
  work: (worktree: Worktree) => Promise<T>,
): Promise<Result<T, ForgeError>> {
  const settings = resolveSettings(options);
  if (typeof work !== 'function') throw new TypeError('work must be a function');
  const invalid = checkRef(spec.commit) ?? checkConfig(spec.config ?? []);
  if (invalid !== undefined) return err(invalid);

  const commit = await resolveCommit(settings, spec.commit);
  if (!commit.ok) return commit;
  const guarded = await snapshotGuardedFiles(settings);
  if (!guarded.ok) return guarded;
  const runDir = await makeRunDir(settings.rootDir);
  if (!runDir.ok) return runDir;
  const tree = join(runDir.value, 'tree');

  let outcome: Result<T, ForgeError>;
  try {
    outcome = await prepareAndRun(settings, runDir.value, tree, commit.value, spec, work);
  } catch (error) {
    await restoreGuardedFiles(guarded.value);
    await removeWorktree(settings, runDir.value, tree);
    throw error;
  }
  const restored = await restoreGuardedFiles(guarded.value);
  const removed = await removeWorktree(settings, runDir.value, tree);
  const cleanup = !restored.ok ? restored : removed;
  if (cleanup.ok) return outcome;
  if (outcome.ok) return cleanup;
  return err(withDetails(outcome.error, { cleanup: cleanup.error.message }));
}

async function prepareAndRun<T>(
  settings: Settings,
  runDir: string,
  tree: string,
  commit: string,
  spec: WorktreeSpec,
  work: (worktree: Worktree) => Promise<T>,
): Promise<Result<T, ForgeError>> {
  const added = await git(settings, settings.repoDir, ['worktree', 'add', '--detach', '--quiet', '--', tree, commit]);
  if (!added.ok) return added;
  if (added.value.exitCode !== 0) return err(gitFailure('UPSTREAM', 'git worktree add failed', added.value));

  const patched = await applyPatch(settings, runDir, tree, spec.startStatePatch ?? '');
  if (!patched.ok) return patched;
  for (const file of spec.config ?? []) {
    const written = await writeConfigFile(tree, file);
    if (!written.ok) return written;
  }
  return ok(await work({ path: tree, commit }));
}

function resolveSettings(options: WorktreeOptions): Settings {
  if (typeof options?.runner?.run !== 'function') throw new TypeError('runner must be a forge-core Runner');
  if (typeof options.repoDir !== 'string' || !isAbsolute(options.repoDir)) {
    throw new TypeError('repoDir must be an absolute path');
  }
  const rootDir = options.rootDir ?? tmpdir();
  if (typeof rootDir !== 'string' || !isAbsolute(rootDir)) throw new TypeError('rootDir must be an absolute path');
  const gitCommand = options.git ?? 'git';
  if (typeof gitCommand !== 'string' || gitCommand === '') throw new TypeError('git must be a non-empty string');
  const gitTimeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  if (!Number.isFinite(gitTimeoutMs) || gitTimeoutMs <= 0) {
    throw new RangeError(`gitTimeoutMs must be a positive finite number, got ${gitTimeoutMs}`);
  }
  const env = gitEnv(options.envAllowlist ?? DEFAULT_ENV_ALLOWLIST, options.parentEnv ?? process.env);
  return { runner: options.runner, repoDir: options.repoDir, rootDir, git: gitCommand, env, gitTimeoutMs };
}

/**
 * The environment git runs with: the allowlisted names that are set in `parentEnv`, then
 * {@link GIT_ENV}. Throws for an invalid name or a `GIT_*` name, which could point git at
 * another repository or config.
 */
export function gitEnv(
  allowlist: readonly string[],
  parentEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of allowlist) {
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new TypeError(`invalid environment variable name: ${JSON.stringify(name)}`);
    }
    if (name.toUpperCase().startsWith('GIT_')) throw new TypeError(`${name} cannot be passed to git`);
    const value = Object.hasOwn(parentEnv, name) ? parentEnv[name] : undefined;
    if (typeof value === 'string') env[name] = value;
  }
  return { ...env, ...GIT_ENV };
}

/** An error for a ref that is not a plain commit, tag or branch name, or `undefined` when it is fine. */
function checkRef(ref: unknown): ForgeError | undefined {
  if (typeof ref !== 'string' || ref === '') return new ForgeError('INVALID_INPUT', 'commit must be a non-empty string');
  if (ref.startsWith('-')) return new ForgeError('INVALID_INPUT', 'commit must not start with "-"');
  if (ref.length > MAX_REF_LENGTH || !/^[A-Za-z0-9._/@^~{}+-]+$/.test(ref)) {
    return new ForgeError('INVALID_INPUT', 'commit must be a commit id, tag or branch name');
  }
  return undefined;
}

/** An error for the first config path that could leave the worktree or touch `.git`, or a repeated path. */
function checkConfig(files: readonly ConfigFile[]): ForgeError | undefined {
  if (!Array.isArray(files)) throw new TypeError('config must be an array');
  const seen = new Set<string>();
  for (const file of files) {
    const content: unknown = file?.content;
    if (content !== null && typeof content !== 'string' && !(content instanceof Uint8Array)) {
      throw new TypeError('config file content must be a string, a Uint8Array or null');
    }
    const problem = configPathProblem(file.path);
    if (problem !== undefined) return new ForgeError('INVALID_INPUT', `config path ${problem}`, { details: { path: String(file.path).slice(0, 200) } });
    if (seen.has(file.path)) return new ForgeError('INVALID_INPUT', 'config path is listed twice', { details: { path: file.path } });
    seen.add(file.path);
  }
  return undefined;
}

function configPathProblem(path: unknown): string | undefined {
  if (typeof path !== 'string' || path === '') return 'must be a non-empty string';
  if (path.length > MAX_PATH_LENGTH) return 'is too long';
  // Control characters and backslashes are refused outright; they never name a config file.
  if (/[\u0000-\u001f\u007f\\]/.test(path)) return 'contains a control character or backslash';
  if (path.startsWith('/')) return 'must be relative';
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return 'must not contain empty, "." or ".." segments';
    if (segment.toLowerCase() === '.git') return 'must not touch .git';
  }
  return undefined;
}

async function resolveCommit(settings: Settings, ref: string): Promise<Result<string, ForgeError>> {
  const args = ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`];
  const run = await git(settings, settings.repoDir, args);
  if (!run.ok) return run;
  const id = run.value.stdout.trim();
  if (run.value.exitCode === 0 && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(id)) return ok(id);
  if (run.value.exitCode === 1) return err(new ForgeError('NOT_FOUND', `no commit named ${ref}`));
  return err(gitFailure('UPSTREAM', 'git rev-parse failed', run.value));
}

/** One guarded file of the clone and its bytes before the run (`undefined`: it did not exist). */
interface GuardedFile {
  readonly path: string;
  readonly content: Buffer | undefined;
}

/** Reads the clone's {@link GUARDED_FILES} from its common git folder, before the worktree is added. */
async function snapshotGuardedFiles(settings: Settings): Promise<Result<GuardedFile[], ForgeError>> {
  const run = await git(settings, settings.repoDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!run.ok) return run;
  const gitDir = run.value.stdout.trim();
  if (run.value.exitCode !== 0 || !isAbsolute(gitDir)) return err(gitFailure('UPSTREAM', 'cannot find the clone\'s git folder', run.value));
  try {
    const files: GuardedFile[] = [];
    for (const name of GUARDED_FILES) {
      const path = join(gitDir, name);
      const kind = await entryKind(path);
      // A link or folder there is the owner's own setup; it is left alone.
      if (kind === 'file' || kind === 'missing') files.push({ path, content: kind === 'file' ? await readFile(path) : undefined });
    }
    return ok(files);
  } catch (error) {
    return err(new ForgeError('UPSTREAM', 'cannot read the clone\'s git config', { cause: error }));
  }
}

/**
 * Puts each guarded file back as it was before the run. A changed file, or a link or folder put
 * in its place or its folder's, is removed and the old bytes written anew, so nothing outside the
 * git folder is read, written or deleted through a link.
 */
async function restoreGuardedFiles(files: readonly GuardedFile[]): Promise<Result<void, ForgeError>> {
  try {
    for (const file of files) {
      const parent = dirname(file.path);
      const parentKind = await entryKind(parent);
      if (parentKind === 'missing' && file.content === undefined) continue;
      if (parentKind === 'link' || parentKind === 'file') await rm(parent);
      if (parentKind !== 'dir') {
        if (file.content !== undefined) await mkdir(parent);
      } else if (await isUnchanged(file)) continue;
      await rm(file.path, { recursive: true, force: true });
      if (file.content !== undefined) await writeFile(file.path, file.content, { flag: 'wx' });
    }
    return ok(undefined);
  } catch (error) {
    return err(new ForgeError('UPSTREAM', 'cannot restore the clone\'s git config after the run', { cause: error }));
  }
}

async function isUnchanged(file: GuardedFile): Promise<boolean> {
  const kind = await entryKind(file.path);
  if (file.content === undefined) return kind === 'missing';
  return kind === 'file' && (await readFile(file.path)).equals(file.content);
}

async function makeRunDir(rootDir: string): Promise<Result<string, ForgeError>> {
  try {
    return ok(await realpath(await mkdtemp(join(rootDir, 'harnessci-'))));
  } catch (error) {
    return err(new ForgeError('UPSTREAM', `cannot create a run folder in ${rootDir}`, { cause: error }));
  }
}

async function applyPatch(settings: Settings, runDir: string, tree: string, patch: string): Promise<Result<void, ForgeError>> {
  if (typeof patch !== 'string') throw new TypeError('startStatePatch must be a string');
  if (patch === '') return ok(undefined);
  // The runner gives git no stdin, so the patch goes through a file next to (not in) the worktree.
  const file = join(runDir, 'start-state.patch');
  try {
    await writeFile(file, patch, { flag: 'wx' });
  } catch (error) {
    return err(new ForgeError('UPSTREAM', 'cannot write the start-state patch', { cause: error }));
  }
  const run = await git(settings, tree, ['apply', '--whitespace=nowarn', '--', file]);
  if (!run.ok) return run;
  if (run.value.exitCode !== 0) return err(gitFailure('INVALID_INPUT', 'start-state patch does not apply', run.value));
  return ok(undefined);
}

/**
 * Writes or removes one config file. Folders on the way are created one at a time and a
 * symlinked folder is refused, so a link committed in the repository cannot send the write
 * outside the worktree. An existing file or link at the path is replaced, never written through.
 */
async function writeConfigFile(tree: string, file: ConfigFile): Promise<Result<void, ForgeError>> {
  const segments = file.path.split('/');
  let dir = tree;
  try {
    for (const segment of segments.slice(0, -1)) {
      dir = join(dir, segment);
      const kind = await entryKind(dir);
      if (kind === 'missing' && file.content === null) return ok(undefined);
      if (kind === 'missing') await mkdir(dir);
      else if (kind !== 'dir') return err(configError(file.path, 'goes through a symlink or file'));
    }
    const target = join(dir, segments.at(-1) ?? '');
    const kind = await entryKind(target);
    if (kind === 'dir') return err(configError(file.path, 'is a folder in the worktree'));
    if (kind !== 'missing') await rm(target);
    if (file.content !== null) await writeFile(target, file.content, { flag: 'wx' });
    return ok(undefined);
  } catch (error) {
    return err(new ForgeError('UPSTREAM', 'cannot write a config file', { cause: error, details: { path: file.path } }));
  }
}

async function entryKind(path: string): Promise<'missing' | 'dir' | 'link' | 'file'> {
  try {
    const stats = await lstat(path);
    if (stats.isSymbolicLink()) return 'link';
    return stats.isDirectory() ? 'dir' : 'file';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

/**
 * Removes the worktree and its run folder. `git worktree remove` is tried first; the folder is
 * then deleted whatever git said and `git worktree prune` drops git's record of it, so a worktree
 * that git cannot remove (or that was never fully added) still goes. Only a folder that cannot be
 * deleted is an error.
 */
async function removeWorktree(settings: Settings, runDir: string, tree: string): Promise<Result<void, ForgeError>> {
  if ((await entryKind(tree).catch(() => 'missing' as const)) !== 'missing') {
    await git(settings, settings.repoDir, ['worktree', 'remove', '--force', '--force', '--', tree]);
  }
  try {
    await rm(runDir, { recursive: true, force: true });
  } catch (error) {
    return err(new ForgeError('UPSTREAM', `cannot remove the worktree at ${tree}`, { cause: error }));
  }
  // A record left behind holds no files, only a path; a failed prune is not worth failing the run.
  await git(settings, settings.repoDir, ['worktree', 'prune']);
  return ok(undefined);
}

/** One git call through the runner. A timed-out call is a `TIMEOUT` error. */
async function git(settings: Settings, cwd: string, args: readonly string[]): Promise<Result<RunOutput, ForgeError>> {
  const run = await settings.runner.run(settings.git, [...GIT_FLAGS, ...args], {
    cwd,
    env: settings.env,
    timeoutMs: settings.gitTimeoutMs,
  });
  if (!run.ok) return run;
  if (run.value.timedOut) {
    return err(new ForgeError('TIMEOUT', `git ${args[0]} timed out after ${settings.gitTimeoutMs} ms`));
  }
  return run;
}

function gitFailure(code: ErrorCode, message: string, output: RunOutput): ForgeError {
  const stderr = output.stderr.trim().slice(0, MAX_STDERR_IN_MESSAGE);
  return new ForgeError(code, stderr === '' ? message : `${message}: ${stderr}`, {
    details: { exitCode: output.exitCode },
  });
}

function configError(path: string, problem: string): ForgeError {
  return new ForgeError('INVALID_INPUT', `config path ${problem}`, { details: { path } });
}

function withDetails(error: ForgeError, extra: Readonly<Record<string, unknown>>): ForgeError {
  return new ForgeError(error.code, error.message, { cause: error.cause, details: { ...error.details, ...extra } });
}
