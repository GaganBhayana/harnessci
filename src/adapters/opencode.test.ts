import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalRunner } from 'forge-core/sandbox';
import type { Task } from '../tasks/model.ts';
import {
  OPENCODE_CONFIG_OVERRIDES,
  OPENCODE_UNENFORCED_LIMITS,
  createOpenCodeAdapter,
  openCodeArgs,
  parseOpenCodeVersion,
  type OpenCodeOptions,
} from './opencode.ts';
import type { RunLimits } from './types.ts';

const FAKE_OPENCODE = fileURLToPath(new URL('../../test/fixtures/opencode/fake-opencode.mjs', import.meta.url));
const MODEL_KEY = 'sk-ant-api03-test-key-not-real';
const PARENT_ENV = {
  PATH: process.env['PATH'] ?? '/usr/bin:/bin',
  HOME: '/home/ci',
  ANTHROPIC_API_KEY: MODEL_KEY,
  OPENAI_API_KEY: 'sk-other-not-passed',
  OPENROUTER_API_KEY: 'sk-or-not-passed',
  GITHUB_TOKEN: 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  OPENCODE_CONFIG: '/home/ci/.config/opencode/opencode.json',
  XDG_CONFIG_HOME: '/home/ci/.config',
};
const LIMITS: RunLimits = { maxTurns: 12, budgetUsd: 0.5 };
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|SSH|AWS|GITHUB|NPM/i;

function makeTask(fields: Partial<Task> = {}): Task {
  return {
    id: 'fix-date',
    title: 'Fix date parsing',
    prompt: 'Fix parseDate. scenario=success',
    repoRef: 'main',
    check: { command: 'test -f fixed.txt', expectExit: 0 },
    timeoutSec: 60,
    tags: [],
    ...fields,
  };
}

interface FakeCall {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly dirsExist: boolean;
}

describe('createOpenCodeAdapter', () => {
  let base: string;
  let root: string;
  let options: OpenCodeOptions;
  const runner = createLocalRunner();

  before(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'harnessci-opencode-test-')));
    root = join(base, 'homes');
    await mkdir(root);
    options = { runner, opencode: FAKE_OPENCODE, parentEnv: PARENT_ENV, rootDir: root };
  });
  after(async () => {
    await rm(base, { recursive: true, force: true });
  });

  async function newWorktree() {
    return { path: await mkdtemp(join(base, 'tree-')), commit: 'a'.repeat(40) };
  }
  async function fakeCall(tree: string): Promise<FakeCall> {
    return JSON.parse(await readFile(join(tree, '.fake-opencode-call.json'), 'utf8')) as FakeCall;
  }

  it('runs opencode run on the prompt, parses the transcript, runs the check and reports unenforced limits', async () => {
    const wt = await newWorktree();
    const task = makeTask();
    const result = await createOpenCodeAdapter(options).run(task, wt, LIMITS);
    assert.ok(result.ok, result.ok ? '' : result.error.message);
    const run = result.value;
    assert.equal(run.agent.status, 'completed');
    assert.equal(run.transcriptStatus, 'complete');
    assert.ok(run.transcript.ok);
    const summary = run.transcript.value.summary;
    assert.equal(summary.costUsd?.toFixed(4), '0.0250');
    assert.equal(summary.toolCalls, 4);
    assert.equal(summary.toolErrors, 1);
    assert.equal(run.check.status, 'passed');
    assert.deepEqual(run.unenforcedLimits, ['maxTurns', 'budgetUsd']);
    assert.deepEqual(OPENCODE_UNENFORCED_LIMITS, ['maxTurns', 'budgetUsd']);

    const call = await fakeCall(wt.path);
    assert.deepEqual(call.args, openCodeArgs(task.prompt));
    assert.equal(call.cwd, wt.path);
    assert.equal(call.dirsExist, true);
    assert.deepEqual(await readdir(root), [], 'the home folder is removed');
  });

  it('passes the opencode run flags with the prompt last, after "--"', () => {
    assert.deepEqual(openCodeArgs('-x do it', 'anthropic/claude-sonnet-4-5'), [
      'run', '--format', 'json', '--model', 'anthropic/claude-sonnet-4-5', '--', '-x do it',
    ]);
    assert.deepEqual(openCodeArgs('do it'), ['run', '--format', 'json', '--', 'do it']);
  });

  it('reports a session error and non-zero exit as failed and still runs the check', async () => {
    const result = await createOpenCodeAdapter(options).run(makeTask({ prompt: 'scenario=failed' }), await newWorktree(), LIMITS);
    assert.ok(result.ok);
    assert.equal(result.value.agent.status, 'failed');
    assert.equal(result.value.agent.exitCode, 1);
    assert.equal(result.value.transcriptStatus, 'complete');
    assert.ok(result.value.transcript.ok);
    assert.equal(result.value.transcript.value.summary.isError, true);
    assert.equal(result.value.check.status, 'failed');
  });

  it('reports an agent past the timeout, skips the check and cleans up', async () => {
    const wt = await newWorktree();
    const task = makeTask({ prompt: 'scenario=hang', check: { command: 'touch checked', expectExit: 0 } });
    const result = await createOpenCodeAdapter(options).run(task, wt, { ...LIMITS, timeoutMs: 500 });
    assert.ok(result.ok);
    assert.equal(result.value.agent.status, 'timeout');
    assert.equal(result.value.transcriptStatus, 'incomplete');
    assert.equal(result.value.check.status, 'skipped');
    assert.equal(existsSync(join(wt.path, 'checked')), false);
    assert.deepEqual(await readdir(root), []);
  });

  it('reports malformed output as a status', async () => {
    const result = await createOpenCodeAdapter(options).run(makeTask({ prompt: 'scenario=malformed', check: { command: 'true', expectExit: 0 } }), await newWorktree(), LIMITS);
    assert.ok(result.ok);
    assert.equal(result.value.transcriptStatus, 'malformed');
    assert.equal(result.value.check.status, 'passed');
  });

  it('passes the model key as the only secret, with a private HOME, XDG folders and the config overrides', async () => {
    const wt = await newWorktree();
    const task = makeTask({ check: { command: 'env > check-env.txt', expectExit: 0 } });
    assert.ok((await createOpenCodeAdapter(options).run(task, wt, LIMITS)).ok);
    const { env } = await fakeCall(wt.path);
    assert.deepEqual(Object.keys(env).sort(), [
      'ANTHROPIC_API_KEY', 'HOME', 'OPENCODE_CONFIG_CONTENT', 'PATH', 'TMPDIR',
      'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
    ]);
    assert.deepEqual(Object.keys(env).filter((name) => SECRET_NAME.test(name)), ['ANTHROPIC_API_KEY']);
    assert.equal(env['ANTHROPIC_API_KEY'], MODEL_KEY);
    const home = env['HOME'] ?? '';
    assert.ok(home.startsWith(root + '/harnessci-home-'));
    assert.equal(env['XDG_CONFIG_HOME'], `${home}/.config`);
    assert.equal(env['XDG_DATA_HOME'], `${home}/.local/share`);
    assert.equal(env['XDG_CACHE_HOME'], `${home}/.cache`);
    assert.equal(env['XDG_STATE_HOME'], `${home}/.local/state`);
    assert.deepEqual(JSON.parse(env['OPENCODE_CONFIG_CONTENT'] ?? ''), OPENCODE_CONFIG_OVERRIDES);
    assert.deepEqual(OPENCODE_CONFIG_OVERRIDES, { permission: { webfetch: 'deny', websearch: 'deny' }, autoupdate: false, share: 'disabled' });
    const checkEnv = await readFile(join(wt.path, 'check-env.txt'), 'utf8');
    assert.doesNotMatch(checkEnv, /API_KEY|sk-|ghp_|OPENCODE_/);
  });

  it('takes the key from another provider variable when told to', async () => {
    const wt = await newWorktree();
    assert.ok((await createOpenCodeAdapter({ ...options, modelKeyName: 'OPENROUTER_API_KEY' }).run(makeTask(), wt, LIMITS)).ok);
    const { env } = await fakeCall(wt.path);
    assert.equal(env['OPENROUTER_API_KEY'], 'sk-or-not-passed');
    assert.equal(env['ANTHROPIC_API_KEY'], undefined);
    assert.equal(env['OPENAI_API_KEY'], undefined);
  });

  it('hides the model key the agent printed from the whole run', async () => {
    const task = makeTask({ prompt: 'scenario=leak', check: { command: 'cat leaked.txt', expectExit: 0 } });
    const result = await createOpenCodeAdapter(options).run(task, await newWorktree(), LIMITS);
    assert.ok(result.ok);
    const serialised = JSON.stringify(result.value);
    assert.ok(!serialised.includes(MODEL_KEY), serialised);
    assert.ok(serialised.includes('ANTHROPIC_API_KEY=[REDACTED]'));
    assert.equal(result.value.agent.stderrTail, 'debug: using key [REDACTED]\n');
    assert.equal(result.value.check.outputTail, '[REDACTED]\n');
  });

  it('returns UNAUTHORIZED without running anything when the key is not set', async () => {
    const wt = await newWorktree();
    const result = await createOpenCodeAdapter({ ...options, parentEnv: { PATH: PARENT_ENV.PATH } }).run(makeTask(), wt, LIMITS);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UNAUTHORIZED');
    assert.equal(existsSync(join(wt.path, '.fake-opencode-call.json')), false);
  });

  it('reads the version from opencode --version', async () => {
    const version = await createOpenCodeAdapter(options).version();
    assert.ok(version.ok);
    assert.equal(version.value, '1.0.150');
    assert.equal(parseOpenCodeVersion('opencode 0.15.8\n'), '0.15.8');
    assert.equal(parseOpenCodeVersion('v1.1.0-beta.2'), '1.1.0-beta.2');
    assert.equal(parseOpenCodeVersion('error: unknown'), null);
  });

  it('throws for bad options', () => {
    assert.throws(() => createOpenCodeAdapter({ ...options, opencode: '--flag' }), TypeError);
    assert.throws(() => createOpenCodeAdapter({ ...options, model: 'claude-sonnet' }), TypeError, 'a model without a provider');
    assert.throws(() => createOpenCodeAdapter({ ...options, model: 'anthropic/a b' }), TypeError);
    assert.throws(() => createOpenCodeAdapter({ ...options, model: '-p/x' }), TypeError);
    assert.throws(() => createOpenCodeAdapter({ ...options, envAllowlist: ['PATH', 'ANTHROPIC_API_KEY'] }), TypeError);
    assert.throws(() => createOpenCodeAdapter({ ...options, envAllowlist: ['OPENCODE_CONFIG'] }), TypeError);
    assert.throws(() => createOpenCodeAdapter({ ...options, envAllowlist: ['XDG_CONFIG_HOME'] }), TypeError);
    assert.throws(() => createOpenCodeAdapter({ ...options, modelKeyName: 'CODEX_API_KEY' as never }), TypeError);
    assert.doesNotThrow(() => createOpenCodeAdapter({ ...options, model: 'openrouter/anthropic/claude-sonnet-4.5' }));
  });
});
