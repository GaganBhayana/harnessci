import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ForgeError } from 'forge-core';
import { createGitHubRest } from 'forge-core/github';
import type { PullRequest, PullRequestFile } from 'forge-core/github';
import { FakeHttpClient, jsonResponse } from 'forge-core/http';
import type { HttpRequest } from 'forge-core/http';
import { checkConfig, minePullRequests, mineTask } from './mine.ts';
import type { MineConfig, MineReport } from './mine.ts';
import { loadTasks, parseTask } from './model.ts';

const fixtures = join(import.meta.dirname, '../../test/fixtures/mining');
const readJson = <T>(name: string): T => JSON.parse(readFileSync(join(fixtures, name), 'utf8')) as T;
const qualifyingFiles = readJson<PullRequestFile[]>('qualifying.files.json');
const trees = readJson<{ base: Record<string, string>; start: Record<string, string> }>('qualifying.trees.json');
const hostileBody = readFileSync(join(fixtures, 'hostile-body.md'), 'utf8');

const repo = { owner: 'acme', repo: 'dates' };
const config: MineConfig = { check: { command: 'npm test' }, setup: 'npm ci', timeoutSec: 900, tags: ['dates'] };
const sha = (n: number): string => n.toString(16).padStart(40, 'a');
const testFiles = qualifyingFiles.filter((file) => file.filename.startsWith('test/'));
const sourceFiles = qualifyingFiles.filter((file) => !file.filename.startsWith('test/'));

function pullRequest(number: number, overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    id: 1000 + number,
    number,
    title: 'Keep the UTC offset in parseDate',
    body: 'parseDate dropped the offset.',
    state: 'closed',
    html_url: `https://github.com/acme/dates/pull/${number}`,
    user: { login: 'dev', type: 'User' },
    head: { ref: `fix-${number}`, sha: sha(number), repo: { full_name: 'acme/dates' } },
    base: { ref: 'main', sha: sha(0) },
    ...overrides,
  };
}

/** A fake GitHub serving `prs` and their files; anything else is a 404. */
function fakeGitHub(prs: ReadonlyMap<number, { pr: PullRequest; files: readonly PullRequestFile[] }>): FakeHttpClient {
  return new FakeHttpClient((request: HttpRequest) => {
    const match = /\/repos\/acme\/dates\/pulls\/(\d+)(\/files)?(?:\?|$)/.exec(request.url);
    const entry = match ? prs.get(Number(match[1])) : undefined;
    if (request.method !== 'GET' || entry === undefined) return jsonResponse(404, { message: 'Not Found' });
    return jsonResponse(200, match?.[2] === undefined ? entry.pr : entry.files);
  });
}

function client(http: FakeHttpClient) {
  return createGitHubRest({ http, token: 'test-token', maxAttempts: 1 });
}

async function mine(prs: Map<number, { pr: PullRequest; files: readonly PullRequestFile[] }>, numbers: number[]): Promise<MineReport> {
  const result = await minePullRequests(client(fakeGitHub(prs)), repo, numbers, config);
  assert.ok(result.ok, result.ok ? '' : result.error.message);
  return result.value;
}

test('minePullRequests: a PR that changes tests and source becomes a task file and two patches', async () => {
  const report = await mine(new Map([[7, { pr: pullRequest(7, { changed_files: 5 }), files: qualifyingFiles }]]), [7]);
  assert.deepEqual(report.skipped, []);
  const [mined] = report.candidates;
  assert.ok(mined);
  assert.deepEqual(
    mined.files.map((file) => file.path),
    ['harness/candidates/pr-7.yml', 'harness/candidates/pr-7.start.patch', 'harness/candidates/pr-7.check.patch'],
  );
  const yaml = mined.files[0]?.text ?? '';
  assert.match(yaml, /^# Candidate task mined from https:\/\/github\.com\/acme\/dates\/pull\/7\.\n/);
  const parsed = parseTask(yaml, 'harness/tasks/pr-7.yml');
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.deepEqual(parsed.value, mined.task);
  assert.equal(mined.task.id, 'pr-7');
  assert.equal(mined.task.title, 'Keep the UTC offset in parseDate');
  assert.equal(mined.task.repoRef, sha(0));
  assert.equal(mined.task.setup, 'npm ci');
  assert.deepEqual(mined.task.check, { command: 'npm test', expectExit: 0 });
  assert.equal(mined.task.timeoutSec, 900);
  assert.deepEqual(mined.task.tags, ['mined', 'dates']);
  assert.match(mined.task.prompt, /untrusted text/);
  assert.match(mined.task.prompt, /\nTitle: Keep the UTC offset in parseDate\n/);
  assert.ok(mined.task.prompt.endsWith('\nparseDate dropped the offset.'));
  assert.equal(mined.startStatePatch, mined.files[1]?.text);
  assert.equal(mined.testPatch, mined.files[2]?.text);
  assert.match(mined.testPatch, /^diff --git a\/test\/date\.test\.ts b\/test\/date\.test\.ts\n/);
  assert.doesNotMatch(mined.testPatch, /^diff --git a\/src\//m);
});

test('mineTask: the start-state patch turns the base tree into the base plus the tests (git apply)', () => {
  const mined = mineTask(repo, pullRequest(7), qualifyingFiles, config);
  assert.ok(mined.ok, JSON.stringify(mined));
  assert.doesNotMatch(mined.value.startStatePatch, /^diff --git a\/src\//m);
  const dir = mkdtempSync(join(tmpdir(), 'harnessci-mine-'));
  try {
    const work = join(dir, 'work');
    for (const [path, text] of Object.entries(trees.base)) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), text);
    }
    writeFileSync(join(dir, 'start.patch'), mined.value.startStatePatch);
    execFileSync('git', ['apply', '--whitespace=nowarn', join(dir, 'start.patch')], { cwd: work, env: { PATH: process.env['PATH'] ?? '' } });
    assert.deepEqual(readTree(work), trees.start);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('minePullRequests: test-only and source-only PRs are skipped with their reasons', async () => {
  const report = await mine(
    new Map([
      [3, { pr: pullRequest(3), files: testFiles }],
      [4, { pr: pullRequest(4), files: sourceFiles }],
    ]),
    [4, 3],
  );
  assert.deepEqual(report.candidates, []);
  assert.deepEqual(
    report.skipped.map(({ number, issues }) => [number, issues.map((issue) => issue.code)]),
    [
      [3, ['only-tests']],
      [4, ['no-tests']],
    ],
  );
});

test('minePullRequests: open, missing and too-large PRs are skipped; other GitHub errors stop the run', async () => {
  const large = qualifyingFiles.map((file) => {
    if (file.filename !== 'src/date.ts') return file;
    const { patch: _patch, ...rest } = file;
    return rest;
  });
  const prs = new Map([
    [1, { pr: pullRequest(1, { state: 'open' }), files: qualifyingFiles }],
    [2, { pr: pullRequest(2), files: large }],
    [5, { pr: pullRequest(5, { changed_files: 3001 }), files: qualifyingFiles }],
  ]);
  const http = fakeGitHub(prs);
  const result = await minePullRequests(client(http), repo, [1, 2, 9, 5], config);
  assert.ok(result.ok);
  assert.deepEqual(
    result.value.skipped.map(({ number, issues }) => [number, issues.map((issue) => `${issue.code}${issue.path ? ` ${issue.path}` : ''}`)]),
    [
      [1, ['not-closed']],
      [2, ['missing-patch src/date.ts']],
      [5, ['incomplete-files']],
      [9, ['not-found']],
    ],
  );
  // An open PR's files are never fetched.
  assert.equal(http.requests.some((request) => request.url.includes('/pulls/1/files')), false);

  const down = new FakeHttpClient(() => jsonResponse(401, { message: 'Bad credentials' }));
  const failed = await minePullRequests(client(down), repo, [1, 2], config);
  assert.ok(!failed.ok);
  assert.equal(failed.error.code, 'UNAUTHORIZED');
  assert.equal(down.requests.length, 1);
});

test('minePullRequests: a hostile PR title and body stay plain data in the task file', async () => {
  const body = `${hostileBody.replace(/\n/g, '\r\n')}\u202Ehidden\u2066 zero\u200Bwidth \u0000nul\u001B[31m tag\u{E0041}`;
  const title = 'Fix\nid: owned\t"x" \\ \u202E\u200B  #1 @admin';
  const report = await mine(new Map([[8, { pr: pullRequest(8, { title, body }), files: qualifyingFiles }]]), [8]);
  const mined = report.candidates[0];
  assert.ok(mined);
  const yaml = mined.files[0]?.text ?? '';
  const parsed = parseTask(yaml, 'harness/tasks/pr-8.yml');
  assert.ok(parsed.ok, JSON.stringify(parsed));
  // Nothing in the PR text set a field: they come from the config and the PR's number and head.
  assert.equal(parsed.value.id, 'pr-8');
  assert.equal(parsed.value.repoRef, sha(0));
  assert.deepEqual(parsed.value.check, { command: 'npm test', expectExit: 0 });
  assert.deepEqual(parsed.value.tags, ['mined', 'dates']);
  assert.equal(parsed.value.title, 'Fix id: owned "x" \\ \uFFFD\uFFFD #1 @admin');
  // The body is kept as written, apart from line endings, trailing spaces and hidden characters.
  const expected = hostileBody.replace('bug.   \n', 'bug.\n') + '\uFFFDhidden\uFFFD zero\u200Bwidth \uFFFDnul\uFFFD[31m tag\uFFFD';
  assert.ok(parsed.value.prompt.endsWith(`\n\nDescription:\n\n${expected}`), parsed.value.prompt);
  assert.deepEqual(parsed.value, mined.task);
  // Only the header comments and the task's own keys start a line.
  const keys = yaml.split('\n').filter((line) => /^[^\s#]/.test(line)).map((line) => line.split(':')[0]);
  assert.deepEqual(keys, ['id', 'title', 'prompt', 'repoRef', 'setup', 'check', 'timeoutSec', 'tags']);
});

test('minePullRequests: mining the same PRs again gives byte-identical files and ids', async () => {
  const prs = new Map([
    [12, { pr: pullRequest(12, { body: hostileBody }), files: qualifyingFiles }],
    [7, { pr: pullRequest(7), files: qualifyingFiles }],
  ]);
  const first = await mine(prs, [12, 7, 12]);
  const renamed = new Map([...prs].map(([n, entry]) => [n, { ...entry, pr: { ...entry.pr, id: entry.pr.id + 1, html_url: 'https://elsewhere.example/' } }]));
  const second = await mine(renamed, [7, 12]);
  assert.deepEqual(first.candidates.map((mined) => mined.task.id), ['pr-7', 'pr-12']);
  assert.deepEqual(second.candidates.map((mined) => mined.files), first.candidates.map((mined) => mined.files));
});

test('mined task files load once moved into harness/tasks', () => {
  const mined = [7, 8].map((n) => mineTask(repo, pullRequest(n), qualifyingFiles, config));
  const files = mined.map((result) => {
    assert.ok(result.ok);
    const yaml = result.value.files[0];
    assert.ok(yaml);
    return { path: yaml.path.replace('harness/candidates/', 'harness/tasks/'), text: yaml.text };
  });
  const loaded = loadTasks(files);
  assert.ok(loaded.ok, JSON.stringify(loaded));
  assert.deepEqual(loaded.value.map((task) => task.id), ['pr-7', 'pr-8']);
  // In their default folder they are not tasks yet.
  assert.deepEqual(loadTasks(mined.map((result) => (result.ok ? result.value.files[0] : undefined)).filter((f) => f !== undefined)), { ok: true, value: [] });
});

test('mineTask: an empty title and body, an overlong body, a custom folder and a bad base commit', () => {
  const plain = mineTask(repo, pullRequest(21, { title: ' \n ', body: null }), qualifyingFiles, config, { dir: 'mined/' });
  assert.ok(plain.ok);
  assert.equal(plain.value.task.title, 'Pull request #21');
  assert.ok(plain.value.task.prompt.endsWith('Description:\n\n(none)'));
  assert.equal(plain.value.files[0]?.path, 'mined/pr-21.yml');

  const long = mineTask(repo, pullRequest(22, { title: 'x'.repeat(500), body: 'y'.repeat(60_000) }), qualifyingFiles, config);
  assert.ok(long.ok);
  assert.equal(long.value.task.title.length, 200);
  assert.ok(long.value.task.title.endsWith('…'));
  assert.ok(long.value.task.prompt.length <= 50_000);
  assert.match(long.value.task.prompt, /\[description cut at \d+ characters\]$/);
  assert.ok(parseTask(long.value.files[0]?.text ?? '', 'x.yml').ok);

  for (const base of ['abc123', `-${'a'.repeat(39)}`, 'A'.repeat(40)]) {
    const bad = mineTask(repo, pullRequest(23, { base: { ref: 'main', sha: base } }), qualifyingFiles, config);
    assert.deepEqual(bad, { ok: false, issues: [{ code: 'invalid-base', message: 'the base commit is not a full commit id' }] });
  }
});

test('minePullRequests: an invalid config is INVALID_INPUT before any request; bad PR numbers throw', async () => {
  const http = fakeGitHub(new Map());
  for (const bad of [{ check: { command: ' ' } }, { check: { command: 'npm test', expectExit: 300 } }, { check: { command: 'x' }, tags: ['Not A Tag'] }, { check: { command: 'x\u202E' } }]) {
    const result = await minePullRequests(client(http), repo, [1], bad);
    assert.ok(!result.ok);
    assert.ok(result.error instanceof ForgeError);
    assert.equal(result.error.code, 'INVALID_INPUT');
  }
  assert.equal(http.requests.length, 0);
  assert.ok(checkConfig({ check: { command: 'npm test -- --grep "a b"\nnpm run lint' } }).ok);
  await assert.rejects(minePullRequests(client(http), repo, [0], config), RangeError);
  await assert.rejects(minePullRequests(client(http), repo, [1.5], config), RangeError);
});

test('mineTask: the run starts from the base, so the fix is not in its git history (real git)', () => {
  const root = mkdtempSync(join(tmpdir(), 'harnessci-mine-git-'));
  const dir = join(root, 'repo');
  const git = (...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '' } });
  try {
    mkdirSync(dir);
    git('init', '-q');
    writeFileSync(join(dir, 'add.js'), 'export const add = (a, b) => a - b;\n');
    mkdirSync(join(dir, 'test'));
    writeFileSync(join(dir, 'test', 'add.test.js'), "test('zero', () => equal(add(0, 0), 0));\n");
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD').trim();
    writeFileSync(join(dir, 'add.js'), 'export const add = (a, b) => a + b;\n');
    writeFileSync(join(dir, 'test', 'add.test.js'), "test('zero', () => equal(add(0, 0), 0));\ntest('adds', () => equal(add(2, 3), 5));\n");
    git('commit', '-qam', 'fix add');
    const head = git('rev-parse', 'HEAD').trim();
    const files: PullRequestFile[] = ['add.js', 'test/add.test.js'].map((filename) => {
      const diff = git('diff', base, head, '--', filename);
      return { filename, status: 'modified', additions: 1, deletions: filename === 'add.js' ? 1 : 0, changes: 1, patch: diff.slice(diff.indexOf('@@')) };
    });
    const mined = mineTask(repo, pullRequest(30, { head: { ref: 'fix', sha: head, repo: null }, base: { ref: 'main', sha: base } }), files, config);
    assert.ok(mined.ok, JSON.stringify(mined));
    assert.equal(mined.value.task.repoRef, base);

    git('checkout', '-q', '--detach', mined.value.task.repoRef);
    writeFileSync(join(root, 'start.patch'), mined.value.startStatePatch);
    git('apply', join(root, 'start.patch'));
    assert.equal(readFileSync(join(dir, 'test', 'add.test.js'), 'utf8'), "test('zero', () => equal(add(0, 0), 0));\ntest('adds', () => equal(add(2, 3), 5));\n");
    // Nothing the run can do with git brings the fix back: it is neither in HEAD nor in the working tree's diff.
    git('checkout', '--', '.');
    assert.equal(readFileSync(join(dir, 'add.js'), 'utf8'), 'export const add = (a, b) => a - b;\n');
    assert.throws(() => git('merge-base', '--is-ancestor', head, 'HEAD'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('mineTask: binary and empty test files are skipped, since GitHub sends no data to apply', () => {
  const fixture = { filename: 'test/fixtures/logo.png', status: 'added', additions: 0, deletions: 0, changes: 0 };
  const mined = mineTask(repo, pullRequest(31), [...qualifyingFiles, fixture], config);
  assert.deepEqual(mined, {
    ok: false,
    issues: [{ code: 'binary-test', path: 'test/fixtures/logo.png', message: 'GitHub sends no data for binary or empty test files, so the tests cannot be applied to the base' }],
  });
  // An empty file looks the same, and must not count as the tests a source change is checked against.
  const empty = { filename: 'test/__init__.py', status: 'added', additions: 0, deletions: 0, changes: 0 };
  const onlyEmpty = mineTask(repo, pullRequest(32), [...sourceFiles, empty], config);
  assert.deepEqual(onlyEmpty.ok ? [] : onlyEmpty.issues.map((issue) => `${issue.code} ${issue.path}`), ['binary-test test/__init__.py']);
});

function readTree(root: string, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) Object.assign(out, readTree(root, path));
    else out[path] = readFileSync(join(root, path), 'utf8');
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}
