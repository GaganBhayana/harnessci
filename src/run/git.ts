/**
 * The real {@link RunEnvironment} for `harnessci run`: git plumbing on a local clone, worktrees
 * from `src/runner/worktree.ts`, a harness adapter and a result cache.
 *
 * Every git call goes through the forge-core `Runner` with an argument array, the environment from
 * `gitEnv` (allowlisted names, no system or global config), hooks and fsmonitor turned off, a
 * timeout and an output cap. Files are read from git objects (`git cat-file blob`), never from a
 * working tree, so the bytes hashed into cache keys are the committed ones. Paths come from the
 * repository and are untrusted: they are passed as separate arguments after `--` or inside
 * `<commit>:<path>`, never through a shell.
 *
 * The agent's change is measured inside the worktree: before the adapter runs, `git add -A` and
 * `git write-tree` record the prepared tree (patch and config included) as an object without
 * moving any ref; afterwards `git add -A` and `git diff --cached <tree>` give everything the
 * setup, agent and check changed. Files ignored by `.gitignore` are not seen.
 */

import { ForgeError, err, ok, type Result } from 'forge-core';
import type { Runner } from 'forge-core/sandbox';
import type { HarnessAdapter } from '../adapters/types.ts';
import type { ResultCache } from '../cache/store.ts';
import { DEFAULT_ENV_ALLOWLIST, DEFAULT_GIT_TIMEOUT_MS, gitEnv, withWorktree } from '../runner/worktree.ts';
import type { ConfigFile } from '../runner/worktree.ts';
import { TASKS_DIR, isTaskFile } from '../tasks/model.ts';
import type { TaskSourceFile } from '../tasks/model.ts';
import type { RunEnvironment } from './command.ts';

/** Most task files read from one commit. */
export const MAX_TASK_FILES = 1000;
/** Most bytes git may print for one call (a file, a diff or a listing). */
export const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;

const GIT_FLAGS: readonly string[] = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false'];
const REF = /^[A-Za-z0-9._/@^~{}+-]{1,256}$/;
const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** Options for {@link createGitRunEnvironment}. */
export interface GitRunEnvironmentOptions {
  /** Runs git. Create it without `inheritEnv`. */
  readonly runner: Runner;
  /** Absolute path of the local clone. */
  readonly repoDir: string;
  readonly adapter: HarnessAdapter;
  readonly model: string;
  /** Must live outside any checkout the code under review can write (see `src/cache/store.ts`). */
  readonly cache: ResultCache;
  /** Absolute folder for the throwaway worktrees. Defaults to the OS temp folder. */
  readonly rootDir?: string;
  readonly git?: string;
  readonly parentEnv?: Readonly<Record<string, string | undefined>>;
  readonly gitTimeoutMs?: number;
}

/** Creates the {@link RunEnvironment} that works on a local git clone. */
export function createGitRunEnvironment(options: GitRunEnvironmentOptions): RunEnvironment {
  const gitCommand = options.git ?? 'git';
  const timeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const env = gitEnv(DEFAULT_ENV_ALLOWLIST, options.parentEnv ?? process.env);
  const git = async (cwd: string, args: readonly string[]): Promise<Result<{ exitCode: number | null; stdout: string; stderr: string }, ForgeError>> => {
    const run = await options.runner.run(gitCommand, [...GIT_FLAGS, ...args], { cwd, env, timeoutMs, maxOutputBytes: MAX_GIT_OUTPUT_BYTES });
    if (!run.ok) return run;
    if (run.value.timedOut) return err(new ForgeError('TIMEOUT', `git ${args[0]} timed out after ${timeoutMs} ms`));
    if (run.value.truncated) return err(new ForgeError('UPSTREAM', `git ${args[0]} printed more than ${MAX_GIT_OUTPUT_BYTES} bytes`));
    return ok(run.value);
  };
  const failed = (what: string, out: { exitCode: number | null; stderr: string }): ForgeError =>
    new ForgeError('UPSTREAM', `${what} failed: ${out.stderr.trim().slice(0, 500) || `exit ${out.exitCode}`}`);
  const repo = options.repoDir;
  const readBlob = async (commit: string, path: string): Promise<Result<string, ForgeError>> => {
    const out = await git(repo, ['cat-file', 'blob', `${commit}:${path}`]);
    if (!out.ok) return out;
    return out.value.exitCode === 0 ? ok(out.value.stdout) : err(failed(`git cat-file ${path}`, out.value));
  };

  return {
    adapter: options.adapter,
    model: options.model,
    cache: options.cache,
    async resolveCommit(ref) {
      if (typeof ref !== 'string' || ref.startsWith('-') || !REF.test(ref)) {
        return err(new ForgeError('INVALID_INPUT', 'a ref must be a commit id, tag or branch name and must not start with "-"'));
      }
      const out = await git(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
      if (!out.ok) return out;
      const id = out.value.stdout.trim();
      if (out.value.exitCode === 0 && COMMIT_ID.test(id)) return ok(id);
      if (out.value.exitCode === 1) return err(new ForgeError('NOT_FOUND', `no commit named ${ref}`));
      return err(failed('git rev-parse', out.value));
    },
    async changedPaths(base, head) {
      const out = await git(repo, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', '--no-commit-id', base, head]);
      if (!out.ok) return out;
      if (out.value.exitCode !== 0) return err(failed('git diff-tree', out.value));
      return ok(out.value.stdout.split('\0').filter((path) => path !== ''));
    },
    async taskFiles(commit) {
      const out = await git(repo, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', TASKS_DIR]);
      if (!out.ok) return out;
      if (out.value.exitCode !== 0) return err(failed('git ls-tree', out.value));
      const paths = parseLsTree(out.value.stdout).filter((entry) => entry.type === 'blob' && isTaskFile(entry.path)).map((entry) => entry.path);
      if (paths.length > MAX_TASK_FILES) return err(new ForgeError('INVALID_INPUT', `more than ${MAX_TASK_FILES} task files`));
      const files: TaskSourceFile[] = [];
      for (const path of paths) {
        const text = await readBlob(commit, path);
        if (!text.ok) return text;
        files.push({ path, text: text.value });
      }
      return ok(files);
    },
    async configFiles(commit, paths) {
      const files: ConfigFile[] = [];
      for (const path of paths) {
        const out = await git(repo, ['ls-tree', '-z', '--full-tree', commit, '--', path]);
        if (!out.ok) return out;
        if (out.value.exitCode !== 0) return err(failed('git ls-tree', out.value));
        const entry = parseLsTree(out.value.stdout).find((item) => item.path === path);
        if (entry === undefined) {
          files.push({ path, content: null });
          continue;
        }
        if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) {
          return err(new ForgeError('INVALID_INPUT', `config path ${path} is not a regular file at ${commit.slice(0, 12)}`));
        }
        const text = await readBlob(commit, path);
        if (!text.ok) return text;
        files.push({ path, content: text.value });
      }
      return ok(files);
    },
    async runInWorktree(spec, run) {
      const worktreeOptions = {
        runner: options.runner,
        repoDir: repo,
        git: gitCommand,
        gitTimeoutMs: timeoutMs,
        ...(options.rootDir !== undefined && { rootDir: options.rootDir }),
        ...(options.parentEnv !== undefined && { parentEnv: options.parentEnv }),
      };
      const outcome = await withWorktree(worktreeOptions, spec, async (worktree) => {
        const before = await snapshotTree(git, worktree.path);
        if (!before.ok) return before;
        const ran = await run(worktree);
        if (!ran.ok) return ran;
        const after = await snapshotTree(git, worktree.path);
        if (!after.ok) return after;
        const diff = await git(worktree.path, ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--binary', before.value, '--']);
        if (!diff.ok) return diff;
        if (diff.value.exitCode !== 0) return err(failed('git diff', diff.value));
        return ok({ run: ran.value, diff: diff.value.stdout });
      });
      return outcome.ok ? outcome.value : outcome;
    },
  };
}

type Git = (cwd: string, args: readonly string[]) => Promise<Result<{ exitCode: number | null; stdout: string; stderr: string }, ForgeError>>;

/** Stages everything in the worktree and returns the tree id, without moving any ref. */
async function snapshotTree(git: Git, tree: string): Promise<Result<string, ForgeError>> {
  const added = await git(tree, ['add', '-A', '--', '.']);
  if (!added.ok) return added;
  if (added.value.exitCode !== 0) return err(new ForgeError('UPSTREAM', `git add failed: ${added.value.stderr.trim().slice(0, 500)}`));
  const written = await git(tree, ['write-tree']);
  if (!written.ok) return written;
  const id = written.value.stdout.trim();
  if (written.value.exitCode !== 0 || !COMMIT_ID.test(id)) return err(new ForgeError('UPSTREAM', 'git write-tree failed'));
  return ok(id);
}

interface LsTreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly path: string;
}

/** Parses `git ls-tree -z` output: `<mode> SP <type> SP <id> TAB <path> NUL`. */
function parseLsTree(output: string): LsTreeEntry[] {
  const entries: LsTreeEntry[] = [];
  for (const record of output.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode = '', type = ''] = record.slice(0, tab).split(' ');
    entries.push({ mode, type, path: record.slice(tab + 1) });
  }
  return entries;
}
