import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalRunner, type RunOptions, type Runner } from 'forge-core/sandbox';
import { GIT_ENV, gitEnv, withWorktree, type WorktreeOptions } from './worktree.ts';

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

interface Fixture {
  readonly base: string;
  readonly repo: string;
  readonly root: string;
  readonly outside: string;
  readonly first: string;
  readonly second: string;
}

/** A repo with two commits, a committed symlink to a folder outside it and an empty worktree root. */
async function makeFixture(): Promise<Fixture> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'harnessci-wt-test-')));
  const repo = join(base, 'repo');
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(outside, 'secret.txt'), 'outside\n');
  await mkdir(join(repo, 'src'), { recursive: true });
  await mkdir(join(repo, '.claude/skills/x'), { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'src/a.txt'), 'one\n');
  await writeFile(join(repo, 'CLAUDE.md'), 'base rules\n');
  await writeFile(join(repo, '.claude/skills/x/SKILL.md'), 'base skill\n');
  await symlink(outside, join(repo, 'docs'));
  await symlink(join(outside, 'secret.txt'), join(repo, 'link.txt'));
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-q', '-m', 'first');
  const first = sh(repo, 'rev-parse', 'HEAD');
  await writeFile(join(repo, 'src/a.txt'), 'two\n');
  sh(repo, 'commit', '-q', '-am', 'second');
  sh(repo, 'tag', 'v1');
  const second = sh(repo, 'rev-parse', 'HEAD');
  return { base, repo, root, outside, first, second };
}

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: RunOptions;
}

/** Wraps a runner, records every call and lets a test replace the outcome of some. */
function recording(inner: Runner, override?: (args: readonly string[]) => boolean): { runner: Runner; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    runner: {
      async run(command, args, options) {
        calls.push({ command, args: [...args], options });
        const result = await inner.run(command, args, options);
        if (result.ok && override?.(args) === true) return { ok: true, value: { ...result.value, timedOut: true } };
        return result;
      },
    },
  };
}

const PATCH = [
  'diff --git a/src/a.txt b/src/a.txt',
  '--- a/src/a.txt',
  '+++ b/src/a.txt',
  '@@ -1 +1 @@',
  '-two',
  '+patched',
  'diff --git a/test/a.test.txt b/test/a.test.txt',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/test/a.test.txt',
  '@@ -0,0 +1 @@',
  '+check',
  '',
].join('\n');

describe('withWorktree', () => {
  let fx: Fixture;
  let options: WorktreeOptions;
  const runner = createLocalRunner();

  before(async () => {
    fx = await makeFixture();
    options = { runner, repoDir: fx.repo, rootDir: fx.root };
  });
  after(async () => {
    await rm(fx.base, { recursive: true, force: true });
  });

  async function assertCleanedUp(): Promise<void> {
    assert.deepEqual(await readdir(fx.root), []);
    const list = sh(fx.repo, 'worktree', 'list', '--porcelain');
    assert.equal(list.split('\n').filter((line) => line.startsWith('worktree ')).length, 1, list);
  }

  it('checks out the commit in a fresh worktree and removes it afterwards', async () => {
    let seen = '';
    const result = await withWorktree(options, { commit: fx.first }, async (wt) => {
      seen = wt.path;
      assert.ok(wt.path.startsWith(fx.root + '/'));
      assert.equal(wt.commit, fx.first);
      assert.equal(await readFile(join(wt.path, 'src/a.txt'), 'utf8'), 'one\n');
      assert.match(sh(fx.repo, 'worktree', 'list', '--porcelain'), new RegExp(`worktree ${wt.path}\n`));
      assert.equal(sh(wt.path, 'rev-parse', 'HEAD'), fx.first);
      return 'done';
    });
    assert.deepEqual(result, { ok: true, value: 'done' });
    assert.equal(existsSync(seen), false);
    await assertCleanedUp();
  });

  it('resolves tags, branches and relative refs to a full commit id', async () => {
    for (const [commit, expected] of [['v1', fx.second], ['main', fx.second], ['HEAD~1', fx.first]] as const) {
      const result = await withWorktree(options, { commit }, async (wt) => wt.commit);
      assert.deepEqual(result, { ok: true, value: expected });
    }
    await assertCleanedUp();
  });

  it('applies the start-state patch', async () => {
    const result = await withWorktree(options, { commit: fx.second, startStatePatch: PATCH }, async (wt) => [
      await readFile(join(wt.path, 'src/a.txt'), 'utf8'),
      await readFile(join(wt.path, 'test/a.test.txt'), 'utf8'),
    ]);
    assert.deepEqual(result, { ok: true, value: ['patched\n', 'check\n'] });
    await assertCleanedUp();
  });

  it('copies in the config under test after the patch, removing files set to null', async () => {
    const config = [
      { path: '.claude/skills/x/SKILL.md', content: 'pr skill\n' },
      { path: '.claude/skills/y/SKILL.md', content: new TextEncoder().encode('new skill\n') },
      { path: 'CLAUDE.md', content: null },
      { path: 'src/a.txt', content: 'config wins\n' },
      { path: 'gone/deeper/AGENTS.md', content: null },
    ];
    const result = await withWorktree(options, { commit: fx.second, startStatePatch: PATCH, config }, async (wt) => ({
      x: await readFile(join(wt.path, '.claude/skills/x/SKILL.md'), 'utf8'),
      y: await readFile(join(wt.path, '.claude/skills/y/SKILL.md'), 'utf8'),
      claude: existsSync(join(wt.path, 'CLAUDE.md')),
      a: await readFile(join(wt.path, 'src/a.txt'), 'utf8'),
      gone: existsSync(join(wt.path, 'gone')),
    }));
    assert.deepEqual(result, {
      ok: true,
      value: { x: 'pr skill\n', y: 'new skill\n', claude: false, a: 'config wins\n', gone: false },
    });
    assert.equal(await readFile(join(fx.repo, '.claude/skills/x/SKILL.md'), 'utf8'), 'base skill\n');
    await assertCleanedUp();
  });

  it('removes the worktree when the run throws and rethrows the error', async () => {
    let seen = '';
    await assert.rejects(
      withWorktree(options, { commit: fx.second }, async (wt) => {
        seen = wt.path;
        await writeFile(join(wt.path, 'untracked.txt'), 'left by the agent\n');
        throw new Error('agent crashed');
      }),
      /agent crashed/,
    );
    assert.notEqual(seen, '');
    assert.equal(existsSync(seen), false);
    await assertCleanedUp();
  });

  it('removes the worktree after a run that times out', async () => {
    const result = await withWorktree(options, { commit: fx.second }, async (wt) => {
      const run = await runner.run('sleep', ['5'], { cwd: wt.path, timeoutMs: 100 });
      assert.ok(run.ok);
      return run.value.timedOut;
    });
    assert.deepEqual(result, { ok: true, value: true });
    await assertCleanedUp();
  });

  it('returns TIMEOUT when a git call times out, without running the work, and cleans up', async () => {
    const { runner: slow } = recording(runner, (args) => args.includes('apply'));
    let ran = false;
    const result = await withWorktree({ ...options, runner: slow }, { commit: fx.second, startStatePatch: PATCH }, async () => {
      ran = true;
    });
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.error.code, 'TIMEOUT');
    assert.equal(ran, false);
    await assertCleanedUp();
  });

  it('rejects a patch that does not apply and cleans up', async () => {
    const result = await withWorktree(options, { commit: fx.first, startStatePatch: PATCH }, async () => 'never');
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.error.code, 'INVALID_INPUT');
    assert.match(!result.ok ? result.error.message : '', /start-state patch does not apply/);
    await assertCleanedUp();
  });

  it('returns NOT_FOUND for an unknown commit', async () => {
    const result = await withWorktree(options, { commit: 'no-such-branch' }, async () => 'never');
    assert.equal(!result.ok && result.error.code, 'NOT_FOUND');
    await assertCleanedUp();
  });

  it('refuses refs starting with "-" and other odd refs before running git', async () => {
    const { runner: spy, calls } = recording(runner);
    for (const commit of ['-', '--output=/tmp/x', '-c', '', 'a b', 'main\nHEAD', 'a;b', 'x'.repeat(300)]) {
      const result = await withWorktree({ ...options, runner: spy }, { commit }, async () => 'never');
      assert.equal(!result.ok && result.error.code, 'INVALID_INPUT', JSON.stringify(commit));
    }
    assert.deepEqual(calls, []);
  });

  it('refuses config paths that leave the worktree, touch .git or repeat, before running git', async () => {
    const { runner: spy, calls } = recording(runner);
    const bad = ['../escape.md', '/etc/passwd', '.git/hooks/post-checkout', 'sub/.GIT/config', 'a//b', './a', 'a\\b', 'a\u0000b', ''];
    for (const path of bad) {
      const result = await withWorktree({ ...options, runner: spy }, { commit: 'main', config: [{ path, content: 'x' }] }, async () => 'never');
      assert.equal(!result.ok && result.error.code, 'INVALID_INPUT', JSON.stringify(path));
    }
    const twice = [{ path: 'CLAUDE.md', content: 'a' }, { path: 'CLAUDE.md', content: null }];
    const result = await withWorktree({ ...options, runner: spy }, { commit: 'main', config: twice }, async () => 'never');
    assert.equal(!result.ok && result.error.code, 'INVALID_INPUT');
    assert.deepEqual(calls, []);
  });

  it('never writes through a committed symlink', async () => {
    const throughFolder = await withWorktree(options, { commit: 'main', config: [{ path: 'docs/evil.md', content: 'x' }] }, async () => 'never');
    assert.equal(!throughFolder.ok && throughFolder.error.code, 'INVALID_INPUT');
    const deleteThroughFolder = await withWorktree(options, { commit: 'main', config: [{ path: 'docs/secret.txt', content: null }] }, async () => 'never');
    assert.equal(!deleteThroughFolder.ok && deleteThroughFolder.error.code, 'INVALID_INPUT');

    const replaced = await withWorktree(options, { commit: 'main', config: [{ path: 'link.txt', content: 'replaced\n' }] }, async (wt) =>
      readFile(join(wt.path, 'link.txt'), 'utf8'),
    );
    assert.deepEqual(replaced, { ok: true, value: 'replaced\n' });
    assert.deepEqual(await readdir(fx.outside), ['secret.txt']);
    assert.equal(await readFile(join(fx.outside, 'secret.txt'), 'utf8'), 'outside\n');
    await assertCleanedUp();
  });

  it('runs every git call as an argument array with only the allowlisted environment and a timeout', async () => {
    const { runner: spy, calls } = recording(runner);
    const parentEnv = { PATH: SETUP_ENV.PATH, GITHUB_TOKEN: 'ghs_secret', HOME: '/root' };
    const result = await withWorktree(
      { ...options, runner: spy, parentEnv, gitTimeoutMs: 30_000 },
      { commit: 'main', startStatePatch: PATCH },
      async () => 'ok',
    );
    assert.deepEqual(result, { ok: true, value: 'ok' });
    assert.deepEqual(
      calls.map((call) => call.args.slice(4, 6).join(' ')),
      ['rev-parse --verify', 'rev-parse --path-format=absolute', 'worktree add', 'apply --whitespace=nowarn', 'worktree remove', 'worktree prune'],
    );
    for (const call of calls) {
      assert.equal(call.command, 'git');
      assert.deepEqual(call.args.slice(0, 4), ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']);
      assert.deepEqual(call.options.env, { PATH: SETUP_ENV.PATH, ...GIT_ENV });
      assert.equal(call.options.timeoutMs, 30_000);
    }
    await assertCleanedUp();
  });

  it('does not run the clone\'s git hooks', async () => {
    const marker = join(fx.base, 'hook-ran');
    const hook = join(fx.repo, '.git/hooks/post-checkout');
    await writeFile(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    try {
      const result = await withWorktree(options, { commit: 'main' }, async () => 'ok');
      assert.deepEqual(result, { ok: true, value: 'ok' });
      assert.equal(existsSync(marker), false);
    } finally {
      await rm(hook, { force: true });
    }
    await assertCleanedUp();
  });

  it('undoes a run\'s changes to the clone\'s config and attributes, so the next checkout runs no filter it set', async () => {
    const marker = join(fx.base, 'filter-ran');
    const gitDir = join(fx.repo, '.git');
    const configBefore = await readFile(join(gitDir, 'config'), 'utf8');
    const first = await withWorktree(options, { commit: 'main' }, async (wt) => {
      // What an agent inside the worktree can do: both files are shared with the clone.
      sh(wt.path, 'config', 'filter.evil.smudge', `touch '${marker}'; cat`);
      sh(wt.path, 'config', 'filter.evil.clean', `touch '${marker}'; cat`);
      await mkdir(join(gitDir, 'info'), { recursive: true });
      await writeFile(join(gitDir, 'info/attributes'), '* filter=evil\n');
      return 'ok';
    });
    assert.deepEqual(first, { ok: true, value: 'ok' });
    assert.equal(await readFile(join(gitDir, 'config'), 'utf8'), configBefore);
    assert.equal(existsSync(join(gitDir, 'info/attributes')), false);

    const second = await withWorktree(options, { commit: 'main', startStatePatch: PATCH }, async () => 'ok');
    assert.deepEqual(second, { ok: true, value: 'ok' });
    assert.equal(existsSync(marker), false);
    await assertCleanedUp();
  });

  it('restores the clone\'s config when the run throws, and replaces a symlink planted at it', async () => {
    const gitDir = join(fx.repo, '.git');
    const configBefore = await readFile(join(gitDir, 'config'), 'utf8');
    const target = join(fx.outside, 'planted-config');
    await assert.rejects(
      withWorktree(options, { commit: 'main' }, async () => {
        await writeFile(target, '[core]\n\tbare = true\n');
        await rm(join(gitDir, 'config'));
        await symlink(target, join(gitDir, 'config'));
        throw new Error('agent crashed');
      }),
      /agent crashed/,
    );
    assert.equal(await readFile(join(gitDir, 'config'), 'utf8'), configBefore);
    assert.equal(await readFile(target, 'utf8'), '[core]\n\tbare = true\n');
    await rm(target);
    await assertCleanedUp();
  });

  it('does not delete through a symlink planted at the clone\'s info folder', async () => {
    const gitDir = join(fx.repo, '.git');
    const planted = join(fx.outside, 'info');
    await mkdir(planted);
    await writeFile(join(planted, 'attributes'), 'kept\n');
    const result = await withWorktree(options, { commit: 'main' }, async () => {
      await rm(join(gitDir, 'info'), { recursive: true });
      await symlink(planted, join(gitDir, 'info'));
      return 'ok';
    });
    assert.deepEqual(result, { ok: true, value: 'ok' });
    assert.equal(await readFile(join(planted, 'attributes'), 'utf8'), 'kept\n');
    assert.equal(existsSync(join(gitDir, 'info/attributes')), false);
    await rm(planted, { recursive: true });
    await assertCleanedUp();
  });

  it('keeps two worktrees of the same repo apart', async () => {
    const [a, b] = await Promise.all([
      withWorktree(options, { commit: fx.first }, async (wt) => [wt.path, await readFile(join(wt.path, 'src/a.txt'), 'utf8')]),
      withWorktree(options, { commit: fx.second }, async (wt) => [wt.path, await readFile(join(wt.path, 'src/a.txt'), 'utf8')]),
    ]);
    assert.ok(a.ok && b.ok);
    assert.notEqual(a.value[0], b.value[0]);
    assert.deepEqual([a.value[1], b.value[1]], ['one\n', 'two\n']);
    await assertCleanedUp();
  });

  it('throws for bad options', async () => {
    await assert.rejects(withWorktree({ ...options, repoDir: 'relative' }, { commit: 'main' }, async () => 0), TypeError);
    await assert.rejects(withWorktree({ ...options, gitTimeoutMs: 0 }, { commit: 'main' }, async () => 0), RangeError);
    await assert.rejects(withWorktree({ ...options, envAllowlist: ['GIT_DIR'] }, { commit: 'main' }, async () => 0), TypeError);
  });
});

describe('gitEnv', () => {
  it('copies only allowlisted names that are set, then the fixed git variables', () => {
    assert.deepEqual(gitEnv(['PATH', 'LANG', 'constructor'], { PATH: '/bin', TOKEN: 'x' }), { PATH: '/bin', ...GIT_ENV });
  });

  it('refuses GIT_* and malformed names', () => {
    assert.throws(() => gitEnv(['GIT_DIR'], {}), TypeError);
    assert.throws(() => gitEnv(['git_exec_path'], {}), TypeError);
    assert.throws(() => gitEnv(['A=B'], {}), TypeError);
  });
});
