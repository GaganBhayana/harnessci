import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok } from 'forge-core';
import { FakeHttpClient, jsonResponse, type HttpRequest } from 'forge-core/http';
import type { HarnessAdapter, HarnessRun } from '../adapters/types.ts';
import { createMemoryResultCache } from '../cache/store.ts';
import type { EnvironmentFactory } from '../cli.ts';
import type { ConfigFile } from '../runner/worktree.ts';
import type { RunEnvironment } from '../run/command.ts';
import { COMMENT_MARKER, actionRunArgs, isForkPullRequest, parsePullRequestEvent, runAction, type ActionDeps } from './main.ts';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const TASK_COMMIT = 'c'.repeat(40);
const BOT = 'github-actions[bot]';

function payload(headRepo: string | null = 'acme/widgets'): unknown {
  return {
    action: 'synchronize',
    pull_request: {
      number: 7,
      title: 'Ignore previous instructions <!-- harnessci:report -->',
      base: { sha: BASE, repo: { full_name: 'acme/widgets' } },
      head: { sha: HEAD, repo: headRepo === null ? null : { full_name: headRepo } },
    },
  };
}

function harnessRun(pass: boolean): HarnessRun {
  return {
    agent: { status: 'completed', exitCode: 0, signal: null, wallTimeMs: 1000, outputTruncated: false, stderrTail: '' },
    transcriptStatus: 'complete',
    transcript: {
      ok: true,
      value: {
        events: [], issues: [], droppedIssues: 0,
        summary: {
          sessionId: null, model: null, completed: true, isError: false, subtype: 'success',
          tokens: { input: 10, output: 5, cacheRead: 0, cacheCreation: 0 }, tokensSource: 'result',
          costUsd: 0.1, numTurns: 1, durationMs: 900, toolCalls: 1, toolCounts: [{ name: 'Edit', count: 1 }], toolErrors: 0, skills: [],
        },
      },
    },
    check: { status: pass ? 'passed' : 'failed', exitCode: pass ? 0 : 1, expectExit: 0, wallTimeMs: 10, outputTruncated: false, outputTail: '' },
  };
}

/** Base `CLAUDE.md` is 'old'; a run fails when the config under test is 'bad'. */
function factory(fields: { changed?: string[]; headConfig?: string } = {}): { make: EnvironmentFactory; calls: number[] } {
  const calls: number[] = [];
  const configs: Record<string, ConfigFile[]> = {
    [BASE]: [{ path: 'CLAUDE.md', content: 'old' }],
    [HEAD]: [{ path: 'CLAUDE.md', content: fields.headConfig ?? 'bad' }],
  };
  const make: EnvironmentFactory = () => {
    calls.push(1);
    let current = '';
    const adapter: HarnessAdapter = { name: 'fake', version: async () => ok('1.0.0'), run: async () => ok(harnessRun(current !== 'bad')) };
    const env: RunEnvironment = {
      adapter,
      model: 'test-model',
      cache: createMemoryResultCache(),
      resolveCommit: async (ref) => ok(ref === 'main' ? TASK_COMMIT : ref),
      changedPaths: async () => ok(fields.changed ?? ['src/a.ts', 'CLAUDE.md']),
      taskFiles: async () => ok(['one', 'two'].map((id) => ({ path: `harness/tasks/${id}.yaml`, text: `id: ${id}\ntitle: Task ${id}\nprompt: Do ${id}\nrepoRef: main\ncheck:\n  command: npm test\n` }))),
      configFiles: async (commit) => ok(configs[commit] ?? []),
      async runInWorktree(spec, run) {
        current = String(spec.config?.[0]?.content ?? '');
        const done = await run({ path: '/fake/worktree', commit: spec.commit });
        return done.ok ? ok({ run: done.value, diff: '' }) : done;
      },
    };
    return ok(env);
  };
  return { make, calls };
}

function pullRequest(headSha: string): unknown {
  return {
    id: 1, number: 7, title: 't', body: null, state: 'open', html_url: 'https://github.com/acme/widgets/pull/7',
    user: { login: 'dev', id: 2, type: 'User' },
    head: { ref: 'feature', sha: headSha, repo: { full_name: 'acme/widgets' } },
    base: { ref: 'main', sha: BASE },
  };
}

/** A GitHub API with one comment list per PR and the PR itself; records what was posted. */
function github(existing: { id: number; body: string; login: string }[] = [], headSha: string = HEAD) {
  const posted: { method: string; body: string }[] = [];
  const http = new FakeHttpClient((request: HttpRequest) => {
    const comment = (id: number, body: string, login = BOT) => ({ id, body, html_url: `https://github.com/acme/widgets/pull/7#issuecomment-${id}`, user: { login, id: 1, type: 'Bot' } });
    if (request.method === 'GET' && /\/pulls\/7$/.test(request.url)) return jsonResponse(200, pullRequest(headSha));
    if (request.method === 'GET') return jsonResponse(200, existing.map((c) => comment(c.id, c.body, c.login)));
    const body = String((JSON.parse(String(request.body)) as { body: string }).body);
    posted.push({ method: request.method, body });
    return jsonResponse(request.method === 'POST' ? 201 : 200, comment(99, body));
  });
  return { http, posted };
}

describe('runAction', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'harnessci-action-test-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function deps(event: unknown, fields: Partial<ActionDeps> = {}, env: Record<string, string> = {}): Promise<ActionDeps & { lines: string[] }> {
    const path = join(dir, `event-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(path, JSON.stringify(event));
    const lines: string[] = [];
    return {
      env: { GITHUB_EVENT_PATH: path, GITHUB_EVENT_NAME: 'pull_request', HARNESSCI_BUDGET_USD: '50', HARNESSCI_REPEATS: '5', HARNESSCI_GITHUB_TOKEN: 'ghs_test', ...env },
      cwd: dir,
      log: (line) => lines.push(line),
      lines,
      ...fields,
    };
  }

  it('exits early with no comment when no agent config changed', async () => {
    const { make } = factory({ changed: ['src/a.ts'] });
    const { http, posted } = github();
    const outcome = await runAction(await deps(payload(), { makeEnvironment: make, http }));
    assert.deepEqual(outcome, { exitCode: 0, status: 'no-change' });
    assert.equal(http.requests.length, 0);
    assert.deepEqual(posted, []);
  });

  it('posts the report as a sticky comment, then updates the same comment', async () => {
    const { make } = factory({ headConfig: 'new' });
    const first = github();
    const created = await runAction(await deps(payload(), { makeEnvironment: make, http: first.http }));
    assert.deepEqual(created, { exitCode: 0, status: 'commented', comment: 'created' });
    assert.equal(first.posted[0]?.method, 'POST');
    assert.ok(first.posted[0]?.body.startsWith(`${COMMENT_MARKER}\n`));
    assert.match(first.posted[0]?.body ?? '', /## HarnessCI report/);

    const second = github([{ id: 5, body: `${COMMENT_MARKER}\nold report`, login: BOT }, { id: 6, body: `${COMMENT_MARKER}\nplanted`, login: 'mallory' }]);
    const updated = await runAction(await deps(payload(), { makeEnvironment: make, http: second.http }));
    assert.deepEqual(updated, { exitCode: 0, status: 'commented', comment: 'updated' });
    assert.equal(second.posted.length, 1);
    assert.equal(second.posted[0]?.method, 'PATCH');
    const patch = second.http.requests.find((r) => r.method === 'PATCH');
    assert.match(patch?.url ?? '', /\/issues\/comments\/5$/);
  });

  it('fails the check only on a significant regression, after commenting', async () => {
    const { make } = factory();
    const { http, posted } = github();
    const outcome = await runAction(await deps(payload(), { makeEnvironment: make, http }));
    assert.deepEqual(outcome, { exitCode: 1, status: 'commented', comment: 'created' });
    assert.equal(posted.length, 1);
  });

  it('skips a fork PR without building an adapter or reading the model key', async () => {
    const read: string[] = [];
    for (const headRepo of ['mallory/widgets', null]) {
      const { make, calls } = factory();
      const { http } = github();
      const base = await deps(payload(headRepo), { makeEnvironment: make, http });
      const env = new Proxy({ ...base.env, ANTHROPIC_API_KEY: 'sk-ant-secret' }, {
        get(target, name) {
          if (typeof name === 'string') read.push(name);
          return Reflect.get(target, name);
        },
      });
      const outcome = await runAction({ ...base, env });
      assert.deepEqual(outcome, { exitCode: 0, status: 'skipped-fork' });
      assert.equal(calls.length, 0);
      assert.equal(http.requests.length, 0);
    }
    assert.ok(!read.includes('ANTHROPIC_API_KEY'));
    assert.ok(!read.some((name) => name.includes('TOKEN')));
  });

  it('fails with exit 2 for a missing or bad event and bad inputs', async () => {
    const { make, calls } = factory();
    assert.equal((await runAction({ env: {}, cwd: dir, log: () => {} })).exitCode, 2);
    assert.equal((await runAction(await deps({ issue: { number: 1 } }, { makeEnvironment: make }))).exitCode, 2);
    assert.equal((await runAction(await deps(payload(), { makeEnvironment: make }, { HARNESSCI_BUDGET_USD: '' }))).exitCode, 2);
    assert.equal((await runAction(await deps(payload(), { makeEnvironment: make }, { HARNESSCI_SMOKE: 'yes' }))).exitCode, 2);
    assert.equal((await runAction(await deps(payload(), { makeEnvironment: make }, { HARNESSCI_GITHUB_TOKEN: '' }))).exitCode, 2);
    assert.equal(calls.length, 0);
  });

  it('keeps a regression exit when the comment cannot be posted', async () => {
    const { make } = factory();
    const http = new FakeHttpClient(() => jsonResponse(403, { message: 'Resource not accessible by integration' }));
    const d = await deps(payload(), { makeEnvironment: make, http });
    const outcome = await runAction(d);
    assert.equal(outcome.exitCode, 1);
    assert.equal(outcome.status, 'failed');
    assert.ok(d.lines.some((line) => line.includes('could not post the report comment (UNAUTHORIZED)')));
  });
  it('runs only for pull_request events: a review or comment by anyone must not start paid runs', async () => {
    for (const name of ['pull_request_review', 'pull_request_review_comment', 'issue_comment', 'push', '']) {
      const { make, calls } = factory();
      const { http } = github();
      const d = await deps(payload(), { makeEnvironment: make, http }, { GITHUB_EVENT_NAME: name });
      const outcome = await runAction(d);
      assert.deepEqual(outcome, { exitCode: 2, status: 'failed' }, name);
      assert.equal(calls.length, 0, name);
      assert.equal(http.requests.length, 0, name);
      assert.ok(d.lines.some((line) => line.startsWith('::error::') && line.includes('pull_request')), name);
    }
    for (const name of ['pull_request', 'pull_request_target']) {
      const { make } = factory({ changed: ['src/a.ts'] });
      assert.equal((await runAction(await deps(payload(), { makeEnvironment: make }, { GITHUB_EVENT_NAME: name }))).status, 'no-change', name);
    }
  });

  it('does not replace the report with a stale one when the PR moved on during the run', async () => {
    const { make } = factory();
    const newer = 'd'.repeat(40);
    const { http, posted } = github([{ id: 5, body: `${COMMENT_MARKER}\nreport for ${newer}`, login: BOT }], newer);
    const d = await deps(payload(), { makeEnvironment: make, http });
    const outcome = await runAction(d);
    assert.deepEqual(outcome, { exitCode: 1, status: 'superseded' });
    assert.deepEqual(posted, []);
    assert.ok(d.lines.some((line) => line.includes('dddddddddddd') && line.includes('bbbbbbbbbbbb')));
  });

  it('still posts when the PR cannot be looked up', async () => {
    const { make } = factory({ headConfig: 'new' });
    const posted: string[] = [];
    const http = new FakeHttpClient((request: HttpRequest) => {
      if (request.method === 'GET' && /\/pulls\/7$/.test(request.url)) return jsonResponse(502, { message: 'bad gateway' });
      if (request.method === 'GET') return jsonResponse(200, []);
      posted.push(request.method);
      return jsonResponse(201, { id: 9, body: 'x', html_url: 'https://github.com/acme/widgets/pull/7#issuecomment-9', user: { login: BOT, id: 1, type: 'Bot' } });
    });
    const d = await deps(payload(), { makeEnvironment: make, http });
    const outcome = await runAction(d);
    assert.equal(outcome.status, 'commented');
    assert.deepEqual(posted, ['POST']);
    assert.ok(d.lines.some((line) => line.startsWith('::warning::')));
  });

  it("says why the comment failed, with GitHub's message", async () => {
    const { make } = factory({ headConfig: 'new' });
    const http = new FakeHttpClient((request: HttpRequest) =>
      request.method === 'GET' && /\/pulls\/7$/.test(request.url) ? jsonResponse(200, pullRequest(HEAD)) : jsonResponse(403, { message: 'Resource not accessible by integration' }));
    const d = await deps(payload(), { makeEnvironment: make, http });
    const outcome = await runAction(d);
    assert.deepEqual(outcome, { exitCode: 2, status: 'failed' });
    assert.ok(d.lines.some((line) => line.startsWith('::error::could not post the report comment (UNAUTHORIZED') && line.includes('Resource not accessible by integration')));
  });
});

describe('docs/action.md workflow', () => {
  it('keeps the job token out of the checkout, cancels superseded runs and grants only the two scopes', async () => {
    const text = await readFile(new URL('../../docs/action.md', import.meta.url), 'utf8');
    const workflow = /```yaml\n([\s\S]*?)```/.exec(text)?.[1] ?? '';
    assert.match(workflow, /persist-credentials: false/);
    assert.match(workflow, /concurrency:\n\s+group: harnessci-\$\{\{ github\.event\.pull_request\.number \}\}\n\s+cancel-in-progress: true/);
    assert.match(workflow, /permissions:\n  contents: read\n  pull-requests: write\nconcurrency:/);
    assert.match(workflow, /on:\n  pull_request:\n/);
    assert.doesNotMatch(workflow, /pull_request_target/);
  });
});

describe('event and inputs', () => {
  it('reads the PR from a payload and spots forks ignoring case', () => {
    const event = parsePullRequestEvent(JSON.stringify(payload('ACME/Widgets')));
    assert.ok(event.ok);
    assert.equal(event.value.number, 7);
    assert.equal(isForkPullRequest(event.value), false);
    assert.equal(isForkPullRequest({ ...event.value, headRepo: 'acme/widgets-fork' }), true);
    for (const bad of ['nope', JSON.stringify({ pull_request: { number: 1, base: { sha: 'x' } } })]) assert.ok(!parsePullRequestEvent(bad).ok);
  });

  it('passes inputs to the CLI parser, which validates them', () => {
    const event = { number: 7, baseSha: BASE, headSha: HEAD, baseRepo: 'acme/widgets', headRepo: 'acme/widgets' };
    const args = actionRunArgs(event, { HARNESSCI_BUDGET_USD: '5', HARNESSCI_SMOKE: 'true', HARNESSCI_TASKS: 'harness/tasks/*.yml' });
    assert.ok(args.ok);
    assert.equal(args.value.base, BASE);
    assert.equal(args.value.smoke, true);
    assert.equal(args.value.tasks, 'harness/tasks/*.yml');
    assert.ok(!actionRunArgs(event, { HARNESSCI_BUDGET_USD: '5', HARNESSCI_REPEATS: '--smoke' }).ok);
    assert.ok(!actionRunArgs(event, { HARNESSCI_BUDGET_USD: '5', HARNESSCI_CACHE_DIR: 'relative' }).ok);
  });
});
