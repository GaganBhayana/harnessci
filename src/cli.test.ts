import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForgeError, err, ok } from 'forge-core';
import { defaultEnvironment, isInside, main, parseRunArgs, type RunArgs } from './cli.ts';
import { createMemoryResultCache } from './cache/store.ts';
import type { RunEnvironment } from './run/command.ts';

const REQUIRED = ['--base', 'main', '--head', 'pr', '--budget-usd', '2'];

function capture() {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: (t: string) => (out.stdout += t), stderr: (t: string) => (out.stderr += t) } };
}

describe('parseRunArgs', () => {
  it('parses every flag and applies defaults', () => {
    const parsed = parseRunArgs([...REQUIRED, '--tasks', 'harness/tasks/a*', '--repeats', '4', '--max-turns', '12', '--model', 'claude-x', '--cache-dir', '/var/cache/h']);
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value, { base: 'main', head: 'pr', budgetUsd: 2, repeats: 4, smoke: false, maxTurns: 12, tasks: 'harness/tasks/a*', model: 'claude-x', cacheDir: '/var/cache/h' });
    const defaults = parseRunArgs([...REQUIRED, '--smoke']);
    assert.ok(defaults.ok);
    assert.equal(defaults.value.smoke, true);
    assert.equal(defaults.value.repeats, 3);
    assert.equal(defaults.value.maxTurns, 30);
  });

  it('refuses invalid arguments with a message', () => {
    const cases: [string[], RegExp][] = [
      [['--head', 'pr', '--budget-usd', '1'], /--base is required/],
      [['--base', '--head', '--budget-usd', '1'], /ambiguous/],
      [['--base=-x', '--head', 'pr', '--budget-usd', '1'], /--base must not start with "-"/],
      [['--base', 'main', '--head', 'pr'], /--budget-usd is required/],
      [[...REQUIRED.slice(0, 4), '--budget-usd=-1'], /--budget-usd must be/],
      [[...REQUIRED.slice(0, 4), '--budget-usd', 'lots'], /--budget-usd must be/],
      [[...REQUIRED.slice(0, 4), '--budget-usd', '5000'], /--budget-usd must be/],
      [[...REQUIRED, '--repeats', '0'], /--repeats must be/],
      [[...REQUIRED, '--repeats', '1.5'], /--repeats must be/],
      [[...REQUIRED, '--smoke', '--repeats', '2'], /--smoke runs 1 repeat/],
      [[...REQUIRED, '--max-turns', '0'], /--max-turns must be/],
      [[...REQUIRED, '--cache-dir', 'relative'], /--cache-dir must be an absolute path/],
      [[...REQUIRED, '--unknown'], /Unknown option/],
      [[...REQUIRED, 'extra'], /positional/],
    ];
    for (const [args, message] of cases) {
      const parsed = parseRunArgs(args);
      assert.equal(parsed.ok, false, args.join(' '));
      assert.equal(parsed.ok ? '' : parsed.error.code, 'INVALID_INPUT');
      assert.match(parsed.ok ? '' : parsed.error.message, message, args.join(' '));
    }
  });
});

describe('main', () => {
  it('prints usage and exits 2 for a missing or unknown command or bad flags', async () => {
    for (const argv of [[], ['lint'], ['run', '--base', 'main']]) {
      const { out, io } = capture();
      assert.equal(await main(argv, io, () => assert.fail('no environment for bad arguments')), 2);
      assert.match(out.stderr, /usage: harnessci run/);
      assert.equal(out.stdout, '');
    }
  });

  it('exits early with a message when no agent config changed', async () => {
    const env: RunEnvironment = {
      adapter: { name: 'fake', version: async () => ok('1'), run: async () => assert.fail('nothing runs') },
      model: 'm',
      cache: createMemoryResultCache(),
      resolveCommit: async (ref) => ok(ref === 'main' ? 'a'.repeat(40) : 'b'.repeat(40)),
      changedPaths: async () => ok(['src/x.ts']),
      taskFiles: async () => ok([]),
      configFiles: async () => ok([]),
      runInWorktree: async () => assert.fail('nothing runs'),
    };
    const { out, io } = capture();
    let given: RunArgs | undefined;
    const code = await main(['run', ...REQUIRED], io, (args) => ((given = args), ok(env)));
    assert.equal(code, 0);
    assert.equal(given?.budgetUsd, 2);
    assert.match(out.stderr, /No agent config changed/);
    assert.equal(out.stdout, '');
  });

  it('exits 2 when the environment cannot be built', async () => {
    const { out, io } = capture();
    const code = await main(['run', ...REQUIRED], io, () => err(new ForgeError('INVALID_INPUT', 'bad cache dir')));
    assert.equal(code, 2);
    assert.match(out.stderr, /bad cache dir/);
  });
});

describe('defaultEnvironment', () => {
  it('refuses a cache folder inside the repository', () => {
    const repo = join(tmpdir(), 'some-repo');
    const built = defaultEnvironment({ base: 'a', head: 'b', budgetUsd: 1, repeats: 1, smoke: false, maxTurns: 1, cacheDir: join(repo, '.harnessci') }, repo);
    assert.equal(built.ok, false);
    assert.match(built.ok ? '' : built.error.message, /outside the repository/);
    assert.ok(defaultEnvironment({ base: 'a', head: 'b', budgetUsd: 1, repeats: 1, smoke: false, maxTurns: 1, cacheDir: join(tmpdir(), 'elsewhere') }, repo).ok);
  });

  it('isInside compares paths, not prefixes', () => {
    assert.equal(isInside('/a/b/c', '/a/b'), true);
    assert.equal(isInside('/a/b', '/a/b'), true);
    assert.equal(isInside('/a/bc', '/a/b'), false);
    assert.equal(isInside('/x', '/a/b'), false);
  });
});
