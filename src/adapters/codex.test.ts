import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalRunner } from 'forge-core/sandbox';
import type { Task } from '../tasks/model.ts';
import { CODEX_UNENFORCED_LIMITS, codexArgs, createCodexAdapter, parseCodexVersion, type CodexOptions } from './codex.ts';
import type { RunLimits } from './types.ts';

const FAKE_CODEX = fileURLToPath(new URL('../../test/fixtures/codex/fake-codex.mjs', import.meta.url));
const MODEL_KEY = 'sk-proj-test-key-not-real';
const PARENT_ENV = {
  PATH: process.env['PATH'] ?? '/usr/bin:/bin',
  HOME: '/home/ci',
  CODEX_API_KEY: MODEL_KEY,
  OPENAI_API_KEY: 'sk-other-not-passed',
  ANTHROPIC_API_KEY: 'sk-ant-not-passed',
  GITHUB_TOKEN: 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  CODEX_HOME: '/home/ci/.codex',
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
  readonly codexHomeExists: boolean;
}

describe('createCodexAdapter', () => {
  let base: string;
  let root: string;
  let options: CodexOptions;
  const runner = createLocalRunner();

  before(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'harnessci-codex-test-')));
    root = join(base, 'homes');
    await mkdir(root);
    options = { runner, codex: FAKE_CODEX, parentEnv: PARENT_ENV, rootDir: root };
  });
  after(async () => {
    await rm(base, { recursive: true, force: true });
  });

  async function newWorktree() {
    return { path: await mkdtemp(join(base, 'tree-')), commit: 'a'.repeat(40) };
  }
  async function fakeCall(tree: string): Promise<FakeCall> {
    return JSON.parse(await readFile(join(tree, '.fake-codex-call.json'), 'utf8')) as FakeCall;
  }

  it('runs codex exec on the prompt, parses the transcript, runs the check and reports unenforced limits', async () => {
    const wt = await newWorktree();
    const task = makeTask();
    const result = await createCodexAdapter(options).run(task, wt, LIMITS);
    assert.ok(result.ok, result.ok ? '' : result.error.message);
    const run = result.value;
    assert.equal(run.agent.status, 'completed');
    assert.equal(run.transcriptStatus, 'complete');
    assert.ok(run.transcript.ok);
    const summary = run.transcript.value.summary;
    assert.equal(summary.costUsd, null);
    assert.equal(summary.toolCalls, 3);
    assert.equal(summary.toolErrors, 1);
    assert.deepEqual(summary.tokens, { input: 315, output: 122, cacheRead: 24448, cacheCreation: 0 });
    assert.equal(run.check.status, 'passed');
    assert.deepEqual(run.unenforcedLimits, ['maxTurns', 'budgetUsd']);
    assert.deepEqual(CODEX_UNENFORCED_LIMITS, ['maxTurns', 'budgetUsd']);

    const call = await fakeCall(wt.path);
    assert.deepEqual(call.args, codexArgs(task.prompt));
    assert.equal(call.cwd, wt.path);
    assert.equal(call.codexHomeExists, true);
    assert.deepEqual(await readdir(root), [], 'the home folder is removed');
  });

  it('passes the codex exec flags with the prompt last, after "--"', () => {
    assert.deepEqual(codexArgs('-x do it', 'gpt-5.2-codex'), [
      'exec', '--json', '--color', 'never', '--sandbox', 'workspace-write', '--skip-git-repo-check',
      '--model', 'gpt-5.2-codex', '--', '-x do it',
    ]);
  });

  it('reports a failed turn and non-zero exit as failed and still runs the check', async () => {
    const result = await createCodexAdapter(options).run(makeTask({ prompt: 'scenario=failed' }), await newWorktree(), LIMITS);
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
    const result = await createCodexAdapter(options).run(task, wt, { ...LIMITS, timeoutMs: 500 });
    assert.ok(result.ok);
    assert.equal(result.value.agent.status, 'timeout');
    assert.equal(result.value.transcriptStatus, 'incomplete');
    assert.equal(result.value.check.status, 'skipped');
    assert.equal(existsSync(join(wt.path, 'checked')), false);
    assert.deepEqual(await readdir(root), []);
  });

  it('reports malformed output as a status', async () => {
    const result = await createCodexAdapter(options).run(makeTask({ prompt: 'scenario=malformed', check: { command: 'true', expectExit: 0 } }), await newWorktree(), LIMITS);
    assert.ok(result.ok);
    assert.equal(result.value.transcriptStatus, 'malformed');
    assert.equal(result.value.check.status, 'passed');
  });

  it('passes the model key as the only secret, with a private HOME and CODEX_HOME', async () => {
    const wt = await newWorktree();
    const task = makeTask({ check: { command: 'env > check-env.txt', expectExit: 0 } });
    assert.ok((await createCodexAdapter(options).run(task, wt, LIMITS)).ok);
    const { env } = await fakeCall(wt.path);
    assert.deepEqual(Object.keys(env).sort(), ['CODEX_API_KEY', 'CODEX_HOME', 'HOME', 'PATH', 'TMPDIR']);
    assert.deepEqual(Object.keys(env).filter((name) => SECRET_NAME.test(name)), ['CODEX_API_KEY']);
    assert.equal(env['CODEX_API_KEY'], MODEL_KEY);
    assert.ok(env['HOME']?.startsWith(root + '/harnessci-home-'));
    assert.equal(env['CODEX_HOME'], `${env['HOME']}/.codex`);
    const checkEnv = await readFile(join(wt.path, 'check-env.txt'), 'utf8');
    assert.doesNotMatch(checkEnv, /CODEX_API_KEY|sk-|ghp_/);
  });

  it('takes the key from OPENAI_API_KEY when told to', async () => {
    const wt = await newWorktree();
    assert.ok((await createCodexAdapter({ ...options, modelKeyName: 'OPENAI_API_KEY' }).run(makeTask(), wt, LIMITS)).ok);
    const { env } = await fakeCall(wt.path);
    assert.equal(env['OPENAI_API_KEY'], 'sk-other-not-passed');
    assert.equal(env['CODEX_API_KEY'], undefined);
  });

  it('hides the model key the agent printed from the whole run', async () => {
    const task = makeTask({ prompt: 'scenario=leak', check: { command: 'cat leaked.txt', expectExit: 0 } });
    const result = await createCodexAdapter(options).run(task, await newWorktree(), LIMITS);
    assert.ok(result.ok);
    const serialised = JSON.stringify(result.value);
    assert.ok(!serialised.includes(MODEL_KEY), serialised);
    assert.ok(serialised.includes('CODEX_API_KEY=[REDACTED]'));
    assert.equal(result.value.agent.stderrTail, 'debug: using key [REDACTED]\n');
    assert.equal(result.value.check.outputTail, '[REDACTED]\n');
  });

  it('returns UNAUTHORIZED without running anything when the key is not set', async () => {
    const wt = await newWorktree();
    const result = await createCodexAdapter({ ...options, parentEnv: { PATH: PARENT_ENV.PATH } }).run(makeTask(), wt, LIMITS);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UNAUTHORIZED');
    assert.equal(existsSync(join(wt.path, '.fake-codex-call.json')), false);
  });

  it('reads the version from codex --version', async () => {
    const version = await createCodexAdapter(options).version();
    assert.ok(version.ok);
    assert.equal(version.value, '0.46.0');
    assert.equal(parseCodexVersion('codex-cli 0.46.0\n'), '0.46.0');
    assert.equal(parseCodexVersion('0.47.1-alpha.2'), '0.47.1-alpha.2');
    assert.equal(parseCodexVersion('error: unknown'), null);
  });

  it('throws for bad options', () => {
    assert.throws(() => createCodexAdapter({ ...options, codex: '--flag' }), TypeError);
    assert.throws(() => createCodexAdapter({ ...options, model: 'a b' }), TypeError);
    assert.throws(() => createCodexAdapter({ ...options, envAllowlist: ['PATH', 'OPENAI_API_KEY'] }), TypeError);
    assert.throws(() => createCodexAdapter({ ...options, envAllowlist: ['CODEX_HOME'] }), TypeError);
    assert.throws(() => createCodexAdapter({ ...options, modelKeyName: 'ANTHROPIC_API_KEY' as never }), TypeError);
  });
});
