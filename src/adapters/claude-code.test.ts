import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalRunner, type Runner } from 'forge-core/sandbox';
import type { Task } from '../tasks/model.ts';
import {
  CLAUDE_ENV,
  DEFAULT_ALLOWED_TOOLS,
  MAX_PROMPT_ARG_BYTES,
  claudeArgs,
  createClaudeCodeAdapter,
  parseClaudeVersion,
  transcriptStatus,
  type ClaudeCodeOptions,
} from './claude-code.ts';
import type { RunLimits } from './types.ts';

const FAKE_CLAUDE = fileURLToPath(new URL('../../test/fixtures/claude-code/fake-claude.mjs', import.meta.url));
const MODEL_KEY = 'sk-ant-api03-test-key-not-real';
/** The harness's own environment: the model key, but also secrets that must not reach the agent. */
const PARENT_ENV = {
  PATH: process.env['PATH'] ?? '/usr/bin:/bin',
  HOME: '/home/ci',
  ANTHROPIC_API_KEY: MODEL_KEY,
  GITHUB_TOKEN: 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
  AWS_SECRET_ACCESS_KEY: 'aws-secret',
  NPM_TOKEN: 'npm-secret',
  SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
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
}

describe('createClaudeCodeAdapter', () => {
  let base: string;
  let root: string;
  let options: ClaudeCodeOptions;
  const runner = createLocalRunner();

  before(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'harnessci-cc-test-')));
    root = join(base, 'homes');
    await mkdir(root);
    options = { runner, claude: FAKE_CLAUDE, parentEnv: PARENT_ENV, rootDir: root };
  });
  after(async () => {
    await rm(base, { recursive: true, force: true });
  });

  async function newWorktree() {
    return { path: await mkdtemp(join(base, 'tree-')), commit: 'a'.repeat(40) };
  }

  async function fakeCall(tree: string): Promise<FakeCall> {
    return JSON.parse(await readFile(join(tree, '.fake-claude-call.json'), 'utf8')) as FakeCall;
  }

  it('runs claude -p on the prompt, parses the transcript, runs the check and removes the home folder', async () => {
    const wt = await newWorktree();
    const task = makeTask();
    const result = await createClaudeCodeAdapter(options).run(task, wt, LIMITS);
    assert.ok(result.ok, result.ok ? '' : result.error.message);
    const run = result.value;
    assert.equal(run.agent.status, 'completed');
    assert.equal(run.agent.exitCode, 0);
    assert.equal(run.agent.outputTruncated, false);
    assert.equal(run.transcriptStatus, 'complete');
    assert.ok(run.transcript.ok);
    const summary = run.transcript.value.summary;
    assert.equal(summary.costUsd, 0.0587);
    assert.equal(summary.numTurns, 4);
    assert.equal(summary.toolCalls, 3);
    assert.equal(summary.toolErrors, 1);
    assert.deepEqual(summary.skills, [{ name: 'date-fixes', count: 1 }]);
    assert.deepEqual(run.check, { status: 'passed', exitCode: 0, expectExit: 0, wallTimeMs: run.check.wallTimeMs, outputTruncated: false, outputTail: '' });
    assert.ok(typeof run.check.wallTimeMs === 'number');

    const call = await fakeCall(wt.path);
    assert.deepEqual(call.args, claudeArgs(task.prompt, LIMITS));
    assert.equal(call.cwd, wt.path);
    assert.deepEqual(await readdir(root), [], 'the home folder is removed');
  });

  it('passes the real Claude Code flags', () => {
    const args = claudeArgs('do it', { maxTurns: 7, budgetUsd: 1.25 }, ['Read', 'Bash(npm test:*)'], 'claude-sonnet-5-5');
    assert.deepEqual(args, [
      '-p', '--output-format', 'stream-json', '--verbose',
      '--max-turns', '7', '--max-budget-usd', '1.25', '--permission-mode', 'default',
      '--model', 'claude-sonnet-5-5',
      '--allowedTools', 'Read', 'Bash(npm test:*)',
      '--disallowedTools', 'WebFetch', 'WebSearch',
      '--', 'do it',
    ]);
    assert.deepEqual(claudeArgs('x', LIMITS).slice(11, 11 + DEFAULT_ALLOWED_TOOLS.length), [...DEFAULT_ALLOWED_TOOLS]);
  });

  it('reports a check that does not exit with expectExit as failed, and one that does as passed', async () => {
    const adapter = createClaudeCodeAdapter(options);
    const failed = await adapter.run(makeTask({ check: { command: 'echo nope; exit 3', expectExit: 0 } }), await newWorktree(), LIMITS);
    assert.ok(failed.ok);
    assert.equal(failed.value.agent.status, 'completed');
    assert.equal(failed.value.check.status, 'failed');
    assert.equal(failed.value.check.exitCode, 3);
    assert.equal(failed.value.check.outputTail, 'nope\n');

    const expected = await adapter.run(makeTask({ check: { command: 'test -f missing.txt', expectExit: 1 } }), await newWorktree(), LIMITS);
    assert.ok(expected.ok);
    assert.equal(expected.value.check.status, 'passed');
    assert.equal(expected.value.check.exitCode, 1);
  });

  it('reports an agent that runs past the timeout, skips the check and cleans up', async () => {
    const wt = await newWorktree();
    const task = makeTask({ prompt: 'scenario=hang', check: { command: 'touch checked', expectExit: 0 } });
    const started = Date.now();
    const result = await createClaudeCodeAdapter(options).run(task, wt, { ...LIMITS, timeoutMs: 500 });
    assert.ok(result.ok);
    assert.ok(Date.now() - started < 10_000);
    assert.equal(result.value.agent.status, 'timeout');
    assert.equal(result.value.agent.exitCode, null);
    assert.equal(result.value.transcriptStatus, 'incomplete');
    assert.deepEqual(result.value.check, { status: 'skipped', exitCode: null, expectExit: 0, wallTimeMs: null, outputTruncated: false, outputTail: '' });
    assert.equal(existsSync(join(wt.path, 'checked')), false);
    assert.deepEqual(await readdir(root), []);
  });

  it('reports a malformed transcript as a status and still runs the check', async () => {
    const result = await createClaudeCodeAdapter(options).run(makeTask({ prompt: 'scenario=malformed', check: { command: 'true', expectExit: 0 } }), await newWorktree(), LIMITS);
    assert.ok(result.ok);
    assert.equal(result.value.agent.status, 'completed');
    assert.equal(result.value.transcriptStatus, 'malformed');
    assert.ok(result.value.transcript.ok);
    assert.ok(result.value.transcript.value.issues.some((issue) => issue.code === 'malformed-json'));
    assert.equal(result.value.check.status, 'passed');
  });

  it('reports a non-zero exit at the turn limit as failed, with the transcript and the check', async () => {
    const result = await createClaudeCodeAdapter(options).run(makeTask({ prompt: 'scenario=max-turns' }), await newWorktree(), LIMITS);
    assert.ok(result.ok);
    assert.equal(result.value.agent.status, 'failed');
    assert.equal(result.value.agent.exitCode, 1);
    assert.equal(result.value.transcriptStatus, 'complete');
    assert.ok(result.value.transcript.ok);
    assert.equal(result.value.transcript.value.summary.subtype, 'error_max_turns');
    assert.equal(result.value.check.status, 'failed');
  });

  it('passes the model key as the only secret, with a private HOME, and keeps it from the check', async () => {
    const wt = await newWorktree();
    const task = makeTask({ check: { command: 'env > check-env.txt', expectExit: 0 } });
    const result = await createClaudeCodeAdapter(options).run(task, wt, LIMITS);
    assert.ok(result.ok);
    const { env } = await fakeCall(wt.path);
    assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_API_KEY', ...Object.keys(CLAUDE_ENV), 'HOME', 'PATH', 'TMPDIR'].sort());
    assert.deepEqual(Object.keys(env).filter((name) => SECRET_NAME.test(name)), ['ANTHROPIC_API_KEY']);
    assert.equal(env['ANTHROPIC_API_KEY'], MODEL_KEY);
    assert.equal(env['PATH'], PARENT_ENV.PATH);
    assert.ok(env['HOME']?.startsWith(root + '/harnessci-home-'), String(env['HOME']));
    assert.equal(env['TMPDIR'], `${env['HOME']}/tmp`);
    for (const value of [PARENT_ENV.GITHUB_TOKEN, PARENT_ENV.AWS_SECRET_ACCESS_KEY, PARENT_ENV.NPM_TOKEN]) {
      assert.ok(!Object.values(env).includes(value));
    }

    const checkEnv = await readFile(join(wt.path, 'check-env.txt'), 'utf8');
    assert.doesNotMatch(checkEnv, /ANTHROPIC_API_KEY|ghp_|aws-secret|npm-secret/);
    assert.ok(checkEnv.split('\n').includes(`HOME=${env['HOME'] ?? ''}`));
  });

  it('takes the model key from CLAUDE_CODE_OAUTH_TOKEN when told to', async () => {
    const wt = await newWorktree();
    const parentEnv = { PATH: PARENT_ENV.PATH, ANTHROPIC_API_KEY: MODEL_KEY, CLAUDE_CODE_OAUTH_TOKEN: 'oauth-test' };
    const result = await createClaudeCodeAdapter({ ...options, parentEnv, modelKeyName: 'CLAUDE_CODE_OAUTH_TOKEN' }).run(makeTask(), wt, LIMITS);
    assert.ok(result.ok);
    const { env } = await fakeCall(wt.path);
    assert.equal(env['CLAUDE_CODE_OAUTH_TOKEN'], 'oauth-test');
    assert.equal(env['ANTHROPIC_API_KEY'], undefined);
  });

  it('hides the model key that the agent printed from the whole run', async () => {
    const oauthKey = 'oauth-"odd"\\shape-value';
    const cases = [
      { modelKeyName: 'ANTHROPIC_API_KEY', key: MODEL_KEY },
      { modelKeyName: 'CLAUDE_CODE_OAUTH_TOKEN', key: oauthKey },
    ] as const;
    for (const { modelKeyName, key } of cases) {
      const parentEnv = { PATH: PARENT_ENV.PATH, [modelKeyName]: key };
      const task = makeTask({ prompt: 'scenario=leak', check: { command: 'cat leaked.txt', expectExit: 0 } });
      const result = await createClaudeCodeAdapter({ ...options, parentEnv, modelKeyName }).run(task, await newWorktree(), LIMITS);
      assert.ok(result.ok, result.ok ? '' : result.error.message);
      const serialised = JSON.stringify(result.value);
      for (const form of [key, JSON.stringify(key).slice(1, -1)]) assert.ok(!serialised.includes(form), `${modelKeyName} leaked: ${serialised}`);
      assert.equal(result.value.transcriptStatus, 'complete');
      assert.ok(serialised.includes('ANTHROPIC_API_KEY=[REDACTED]'));
      assert.equal(result.value.agent.stderrTail, 'debug: using key [REDACTED]\n');
      assert.equal(result.value.check.outputTail, '[REDACTED]\n');
    }
  });

  it('passes the prompt as one argument after "--", never through a shell', async () => {
    const wt = await newWorktree();
    const prompt = '--dangerously-skip-permissions $(touch pwned) `touch pwned2`; "quoted" \'single\' scenario=success';
    const result = await createClaudeCodeAdapter(options).run(makeTask({ prompt }), wt, LIMITS);
    assert.ok(result.ok);
    const { args } = await fakeCall(wt.path);
    assert.deepEqual(args.slice(-2), ['--', prompt]);
    assert.ok(!args.includes('--dangerously-skip-permissions'));
    assert.equal(existsSync(join(wt.path, 'pwned')), false);
    assert.equal(existsSync(join(wt.path, 'pwned2')), false);
  });

  it('runs the setup in the worktree before the agent, without the model key', async () => {
    const wt = await newWorktree();
    const task = makeTask({ setup: 'test ! -e .fake-claude-call.json && env > setup-env.txt' });
    const result = await createClaudeCodeAdapter(options).run(task, wt, LIMITS);
    assert.ok(result.ok);
    assert.doesNotMatch(await readFile(join(wt.path, 'setup-env.txt'), 'utf8'), /ANTHROPIC_API_KEY/);
  });

  it('returns an error and does not start the agent when the setup fails or times out', async () => {
    const wt = await newWorktree();
    const failed = await createClaudeCodeAdapter(options).run(makeTask({ setup: 'echo broken >&2; exit 4' }), wt, LIMITS);
    assert.ok(!failed.ok);
    assert.equal(failed.error.code, 'UPSTREAM');
    assert.equal(failed.error.details['exitCode'], 4);
    assert.equal(failed.error.details['outputTail'], 'broken\n');
    const slow = await createClaudeCodeAdapter({ ...options, commandTimeoutMs: 200 }).run(makeTask({ setup: 'sleep 5' }), wt, LIMITS);
    assert.ok(!slow.ok);
    assert.equal(slow.error.code, 'TIMEOUT');
    assert.equal(existsSync(join(wt.path, '.fake-claude-call.json')), false);
    assert.deepEqual(await readdir(root), []);
  });

  it('reports a check that runs past its timeout', async () => {
    const result = await createClaudeCodeAdapter({ ...options, commandTimeoutMs: 300 }).run(makeTask({ check: { command: 'sleep 5', expectExit: 0 } }), await newWorktree(), LIMITS);
    assert.ok(result.ok);
    assert.equal(result.value.check.status, 'timeout');
    assert.equal(result.value.check.exitCode, null);
  });

  it('returns INVALID_INPUT before the setup for a prompt that cannot be one argument', async () => {
    const adapter = createClaudeCodeAdapter(options);
    const fits = 'scenario=success ' + 'x'.repeat(MAX_PROMPT_ARG_BYTES - 'scenario=success '.length);
    const fitted = await adapter.run(makeTask({ prompt: fits }), await newWorktree(), LIMITS);
    assert.ok(fitted.ok, fitted.ok ? '' : fitted.error.message);
    assert.equal(fitted.value.agent.status, 'completed');

    // 49,000 CJK characters pass the task loader's 50,000-character limit but are 147,000 bytes.
    for (const prompt of ['漢'.repeat(49_000), fits + 'x', 'scenario=success \0']) {
      const wt = await newWorktree();
      const result = await adapter.run(makeTask({ prompt, setup: 'touch setup-ran' }), wt, LIMITS);
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'INVALID_INPUT');
      assert.equal(existsSync(join(wt.path, 'setup-ran')), false, 'the setup did not run');
      assert.equal(existsSync(join(wt.path, '.fake-claude-call.json')), false);
    }
    assert.deepEqual(await readdir(root), []);
  });

  it('returns UNAUTHORIZED without running anything when the model key is not set', async () => {
    let calls = 0;
    const counting: Runner = { run: (...args) => ((calls += 1), runner.run(...args)) };
    const parentEnv = { PATH: PARENT_ENV.PATH, ANTHROPIC_API_KEY: '' };
    const result = await createClaudeCodeAdapter({ ...options, runner: counting, parentEnv }).run(makeTask(), await newWorktree(), LIMITS);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UNAUTHORIZED');
    assert.equal(calls, 0);
  });

  it('returns NOT_FOUND when claude cannot be started', async () => {
    const adapter = createClaudeCodeAdapter({ ...options, claude: join(base, 'no-such-claude') });
    const run = await adapter.run(makeTask(), await newWorktree(), LIMITS);
    assert.ok(!run.ok);
    assert.equal(run.error.code, 'NOT_FOUND');
    const version = await adapter.version();
    assert.ok(!version.ok);
    assert.equal(version.error.code, 'NOT_FOUND');
    assert.deepEqual(await readdir(root), []);
  });

  it('reads the version from claude --version', async () => {
    const result = await createClaudeCodeAdapter(options).version();
    assert.deepEqual(result, { ok: true, value: '2.3.0' });
    assert.equal(createClaudeCodeAdapter(options).name, 'claude-code');
  });

  it('returns UPSTREAM when claude --version prints no version', async () => {
    const script = join(base, 'odd-claude');
    await writeFile(script, '#!/bin/sh\necho "Welcome to Claude"\n');
    await chmod(script, 0o755);
    const result = await createClaudeCodeAdapter({ ...options, claude: script }).version();
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
  });

  it('throws for bad options and limits', async () => {
    assert.throws(() => createClaudeCodeAdapter({ ...options, runner: undefined as unknown as Runner }), TypeError);
    assert.throws(() => createClaudeCodeAdapter({ ...options, claude: '--help' }), TypeError);
    assert.throws(() => createClaudeCodeAdapter({ ...options, model: '--dangerously-skip-permissions' }), TypeError);
    assert.throws(() => createClaudeCodeAdapter({ ...options, allowedTools: [] }), TypeError);
    assert.throws(() => createClaudeCodeAdapter({ ...options, allowedTools: ['-p'] }), TypeError);
    assert.throws(() => createClaudeCodeAdapter({ ...options, allowedTools: ['WebFetch(domain:x.com)'] }), /always denied/);
    assert.throws(() => createClaudeCodeAdapter({ ...options, envAllowlist: ['GITHUB_TOKEN'] }), /looks like a secret/);
    assert.throws(() => createClaudeCodeAdapter({ ...options, envAllowlist: ['ANTHROPIC_API_KEY'] }), /looks like a secret/);
    assert.throws(() => createClaudeCodeAdapter({ ...options, modelKeyName: 'GITHUB_TOKEN' as 'ANTHROPIC_API_KEY' }), TypeError);
    assert.throws(() => createClaudeCodeAdapter({ ...options, rootDir: 'relative' }), TypeError);
    const adapter = createClaudeCodeAdapter(options);
    const wt = await newWorktree();
    for (const limits of [{ maxTurns: 0, budgetUsd: 1 }, { maxTurns: 1.5, budgetUsd: 1 }, { maxTurns: 5, budgetUsd: 0 }, { maxTurns: 5, budgetUsd: Number.NaN }, { maxTurns: 5, budgetUsd: 1, timeoutMs: -1 }]) {
      await assert.rejects(adapter.run(makeTask(), wt, limits), RangeError, JSON.stringify(limits));
    }
    await assert.rejects(adapter.run(makeTask(), { path: 'relative', commit: 'x' }, LIMITS), TypeError);
  });
});

describe('parseClaudeVersion', () => {
  it('reads the version from the first line', () => {
    const cases: [string, string | null][] = [
      ['2.3.0 (Claude Code)\n', '2.3.0'],
      ['  v1.0.128\n', '1.0.128'],
      ['2.4.0-beta.1 (Claude Code)', '2.4.0-beta.1'],
      ['Claude Code 2.3.0', null],
      ['2.3', null],
      ['2.3.0abc', null],
      ['', null],
      ['\n2.3.0', '2.3.0'],
    ];
    for (const [output, expected] of cases) assert.equal(parseClaudeVersion(output), expected, JSON.stringify(output));
  });
});

describe('transcriptStatus', () => {
  const summary = { completed: true } as never;
  it('is malformed when the transcript could not be parsed or was cut', () => {
    assert.equal(transcriptStatus({ ok: false, issues: [{ code: 'too-large', message: 'x' }] }, false), 'malformed');
    assert.equal(transcriptStatus({ ok: true, value: { events: [], summary, issues: [], droppedIssues: 0 } }, true), 'malformed');
  });
  it('does not count unknown message types as malformed', () => {
    const value = { events: [], summary, issues: [{ code: 'unknown-type' as const, message: 'x', line: 2 }], droppedIssues: 0 };
    assert.equal(transcriptStatus({ ok: true, value }, false), 'complete');
    assert.equal(transcriptStatus({ ok: true, value: { ...value, droppedIssues: 1 } }, false), 'malformed');
  });
});
