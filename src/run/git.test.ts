import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok } from 'forge-core';
import { createLocalRunner } from 'forge-core/sandbox';
import type { HarnessAdapter, HarnessRun } from '../adapters/types.ts';
import { createMemoryResultCache } from '../cache/store.ts';
import { runHarness } from './command.ts';
import { createGitRunEnvironment } from './git.ts';

const SETUP_ENV = {
  PATH: process.env['PATH'] ?? '/usr/bin:/bin',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: SETUP_ENV, encoding: 'utf8' }).trim();
}

const TASK = 'id: fix-a\ntitle: Fix a\nprompt: Make a.txt say fixed\nrepoRef: main\ncheck:\n  command: grep -q fixed a.txt\n';

function passingRun(): HarnessRun {
  return {
    agent: { status: 'completed', exitCode: 0, signal: null, wallTimeMs: 5, outputTruncated: false, stderrTail: '' },
    transcriptStatus: 'complete',
    transcript: {
      ok: true,
      value: {
        events: [],
        issues: [],
        droppedIssues: 0,
        summary: {
          sessionId: null, model: null, completed: true, isError: false, subtype: 'success',
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, tokensSource: 'result',
          costUsd: 0.01, numTurns: 1, durationMs: 5, toolCalls: 0, toolCounts: [], toolErrors: 0, skills: [],
        },
      },
    },
    check: { status: 'passed', exitCode: 0, expectExit: 0, wallTimeMs: 1, outputTruncated: false, outputTail: '' },
  };
}

describe('createGitRunEnvironment', () => {
  let base: string;
  let repo: string;
  let main: string;
  let pr: string;
  const seen: { claude: string; skill: boolean }[] = [];

  before(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'harnessci-run-test-')));
    repo = join(base, 'repo');
    await mkdir(join(repo, 'harness/tasks'), { recursive: true });
    await mkdir(join(repo, '.claude/skills/x'), { recursive: true });
    sh(repo, 'init', '-q', '-b', 'main');
    await writeFile(join(repo, 'a.txt'), 'broken\n');
    await writeFile(join(repo, 'CLAUDE.md'), 'base rules\n');
    await writeFile(join(repo, '.claude/skills/x/SKILL.md'), 'old skill\n');
    await writeFile(join(repo, 'harness/tasks/fix-a.yaml'), TASK);
    sh(repo, 'add', '-A');
    sh(repo, 'commit', '-q', '-m', 'base');
    main = sh(repo, 'rev-parse', 'HEAD');
    sh(repo, 'checkout', '-q', '-b', 'pr');
    await writeFile(join(repo, 'CLAUDE.md'), 'pr rules\n');
    await rm(join(repo, '.claude/skills/x/SKILL.md'));
    await symlink('a.txt', join(repo, 'AGENTS.md'));
    // A PR may also edit the tasks; they are read from the base commit.
    await writeFile(join(repo, 'harness/tasks/fix-a.yaml'), TASK.replace('grep -q fixed a.txt', 'true'));
    sh(repo, 'add', '-A');
    sh(repo, 'commit', '-q', '-m', 'pr');
    pr = sh(repo, 'rev-parse', 'HEAD');
    sh(repo, 'checkout', '-q', 'main');
  });

  after(async () => {
    await rm(base, { recursive: true, force: true });
  });

  function env() {
    const adapter: HarnessAdapter = {
      name: 'fake',
      version: async () => ok('1.0.0'),
      async run(_task, worktree) {
        const claude = await readFile(join(worktree.path, 'CLAUDE.md'), 'utf8');
        const skill = await readFile(join(worktree.path, '.claude/skills/x/SKILL.md'), 'utf8').then(() => true, () => false);
        seen.push({ claude, skill });
        await writeFile(join(worktree.path, 'a.txt'), 'fixed\n');
        return ok(passingRun());
      },
    };
    return createGitRunEnvironment({ runner: createLocalRunner(), repoDir: repo, adapter, model: 'm', cache: createMemoryResultCache(), rootDir: base });
  }

  it('lists changed paths, reads base tasks and config files from git objects', async () => {
    const e = env();
    const changed = await e.changedPaths(main, pr);
    assert.ok(changed.ok);
    assert.deepEqual([...changed.value].sort(), ['.claude/skills/x/SKILL.md', 'AGENTS.md', 'CLAUDE.md', 'harness/tasks/fix-a.yaml']);
    const tasks = await e.taskFiles(main);
    assert.ok(tasks.ok);
    assert.deepEqual(tasks.value, [{ path: 'harness/tasks/fix-a.yaml', text: TASK }]);
    const config = await e.configFiles(pr, ['CLAUDE.md', '.claude/skills/x/SKILL.md']);
    assert.ok(config.ok);
    assert.deepEqual(config.value, [{ path: 'CLAUDE.md', content: 'pr rules\n' }, { path: '.claude/skills/x/SKILL.md', content: null }]);
    const link = await e.configFiles(pr, ['AGENTS.md']);
    assert.equal(link.ok, false);
    assert.match(link.ok ? '' : link.error.message, /not a regular file/);
  });

  it('refuses refs that look like options and reports unknown ones', async () => {
    const e = env();
    const dash = await e.resolveCommit('--output=x');
    assert.equal(dash.ok ? '' : dash.error.code, 'INVALID_INPUT');
    const missing = await e.resolveCommit('no-such-branch');
    assert.equal(missing.ok ? '' : missing.error.code, 'NOT_FOUND');
  });

  it('runs each config in a worktree and measures only the agent change', async () => {
    seen.length = 0;
    const e = env();
    let diff = '';
    const done = await e.runInWorktree({ commit: main, config: [{ path: 'CLAUDE.md', content: 'pr rules\n' }] }, async (worktree) => {
      const result = await e.adapter.run({ id: 't', title: 't', prompt: 'p', repoRef: 'main', check: { command: 'true', expectExit: 0 }, timeoutSec: 60, tags: [] }, worktree, { maxTurns: 1, budgetUsd: 1 });
      return result;
    });
    assert.ok(done.ok);
    diff = done.value.diff;
    assert.match(diff, /^diff --git a\/a\.txt b\/a\.txt$/m);
    assert.doesNotMatch(diff, /CLAUDE\.md/);
    assert.equal(sh(repo, 'status', '--porcelain'), '');
  });

  it('drives a whole run end to end', async () => {
    seen.length = 0;
    const outcome = await runHarness({ base: 'main', head: 'pr', repeats: 1, budgetUsd: 1, smoke: false, maxTurns: 5 }, env());
    // AGENTS.md is a symlink at the PR commit, which is refused before any run.
    assert.equal(outcome.exitCode, 2);
    assert.match(outcome.messages.join('\n'), /AGENTS\.md is not a regular file/);
    sh(repo, 'checkout', '-q', 'pr');
    await rm(join(repo, 'AGENTS.md'));
    sh(repo, 'commit', '-q', '-am', 'drop link');
    sh(repo, 'checkout', '-q', 'main');
    const second = await runHarness({ base: 'main', head: 'pr', repeats: 2, budgetUsd: 1, smoke: false, maxTurns: 5 }, env());
    assert.equal(second.exitCode, 0, second.messages.join('\n'));
    assert.deepEqual(seen, [
      { claude: 'base rules\n', skill: true },
      { claude: 'pr rules\n', skill: false },
      { claude: 'base rules\n', skill: true },
      { claude: 'pr rules\n', skill: false },
    ]);
    assert.match(second.report, /## HarnessCI report/);
    assert.ok(pr.length === 40);
  });
});
