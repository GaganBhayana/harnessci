import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_TIMEOUT_SEC,
  isTaskFile,
  loadTasks,
  MAX_TAGS,
  MAX_TASK_FILE_LENGTH,
  parseTask,
} from './model.ts';
import type { TaskIssue, TaskSourceFile } from './model.ts';

const fixtures = join(import.meta.dirname, '../../test/fixtures/tasks');
const fixture = (path: string): TaskSourceFile => ({ path, text: readFileSync(join(fixtures, path), 'utf8') });

const MINIMAL = [
  'id: t1',
  'title: A task',
  'prompt: Do the thing.',
  'repoRef: main',
  'check:',
  '  command: npm test',
  '',
].join('\n');

function issuesOf(text: string): TaskIssue[] {
  const result = parseTask(text, 'harness/tasks/t.yml');
  assert.equal(result.ok, false, 'expected the task to be rejected');
  return result.ok ? [] : [...result.issues];
}

/** {@link MINIMAL} without `key` (and its indented lines), with `line` added at the top. */
function withLine(key: string, line: string | undefined): string {
  const kept: string[] = [];
  let dropping = false;
  for (const l of MINIMAL.split('\n')) {
    if (l.startsWith(`${key}:`)) dropping = true;
    else if (!l.startsWith(' ')) dropping = false;
    if (!dropping) kept.push(l);
  }
  return [...(line === undefined ? [] : [line]), ...kept].join('\n');
}

test('loads a full task file with every field', () => {
  const result = parseTask(fixture('harness/tasks/fix-date-parsing.yml').text, 'harness/tasks/fix-date-parsing.yml');
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.value, {
    id: 'fix-date-parsing',
    title: 'Parse ISO dates with offsets',
    prompt: '`parseDate("2026-01-02T03:04:05+05:30")` returns the wrong hour.\nFix it without changing the public API.\n',
    repoRef: '3f2c1e9',
    setup: 'npm ci',
    check: { command: 'npm test -- --test-name-pattern=parseDate', expectExit: 0 },
    timeoutSec: 900,
    tags: ['dates', 'smoke'],
  });
});

test('the README example is a valid task', () => {
  const readme = readFileSync(join(import.meta.dirname, '../../README.md'), 'utf8');
  const example = /^## Task files$[\s\S]*?^```yaml\n([\s\S]*?)^```$/m.exec(readme)?.[1];
  assert.ok(example !== undefined, 'README has no yaml block under "## Task files"');
  const result = parseTask(example, 'harness/tasks/fix-date-parsing.yml');
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.value.id, 'fix-date-parsing');
  assert.equal(result.value.timeoutSec, 900);
  assert.deepEqual(result.value.tags, ['smoke']);
});

test('fills defaults for expectExit, timeoutSec and tags, and leaves setup out', () => {
  const result = parseTask(MINIMAL, 'harness/tasks/t1.yml');
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.value, {
    id: 't1',
    title: 'A task',
    prompt: 'Do the thing.',
    repoRef: 'main',
    check: { command: 'npm test', expectExit: 0 },
    timeoutSec: DEFAULT_TIMEOUT_SEC,
    tags: [],
  });
  assert.equal('setup' in result.value, false);
});

test('accepts a document marker, a byte-order mark, CRLF endings, an empty tags key and a multi-line command', () => {
  const text = [
    '---',
    'id: t1',
    'title: A task',
    'prompt: >',
    '  Fold these',
    '  two lines.',
    'repoRef: v1.2.3',
    'check: # how to tell it worked',
    '  command: |',
    '    npm ci',
    '    npm test',
    '  expectExit: 1',
    'tags:',
    '',
  ].join('\r\n');
  const result = parseTask('\uFEFF' + text, 'harness/tasks/t1.yml');
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.value.prompt, 'Fold these two lines.\n');
  assert.deepEqual(result.value.check, { command: 'npm ci\nnpm test\n', expectExit: 1 });
  assert.deepEqual(result.value.tags, []);
});

test('reports every missing required field', () => {
  const issues = issuesOf('timeoutSec: 30\n');
  assert.deepEqual(
    issues.map((issue) => [issue.code, issue.message]),
    [
      ['missing-field', 'task has no "id"'],
      ['missing-field', 'task has no "title"'],
      ['missing-field', 'task has no "prompt"'],
      ['missing-field', 'task has no "repoRef"'],
      ['missing-field', 'task has no "check"'],
    ],
  );
});

test('reports every problem in a broken fixture, each with its line', () => {
  const issues = issuesOf(fixture('bad/broken.yml').text);
  assert.deepEqual(
    issues.map((issue) => [issue.code, issue.line, issue.message.split(';')[0]]),
    [
      ['unknown-key', 6, 'unknown key "timeout"'],
      ['invalid-field', 1, '"id" must be lowercase letters and digits, separated by single "-", "_" or "."'],
      ['invalid-field', 5, '"repoRef" must be a commit, tag or branch name: letters, digits, ".", "_", "-" and "/", starting with a letter or digit'],
      ['unknown-key', 10, 'unknown key "check.retries"'],
      ['invalid-field', 9, '"check.expectExit" must be a whole number from 0 to 255'],
      ['invalid-field', 11, '"tags" must be a list of "- tag" lines'],
    ],
  );
  assert.ok(issues.every((issue) => issue.path === 'harness/tasks/t.yml'));
});

test('reports YAML syntax errors and duplicate keys with lines, including inside check', () => {
  const issues = issuesOf(['id: t1', 'id: t2', 'title: "unterminated', ''].join('\n'));
  assert.deepEqual(
    issues.map((issue) => [issue.code, issue.line]),
    [['duplicate-key', 2], ['malformed-yaml', 3]],
  );
  const nested = issuesOf(withLine('check', undefined) + 'check:\n  command: npm test\n\n  nonsense line\n');
  assert.deepEqual(nested.map((issue) => [issue.code, issue.line]), [['malformed-yaml', 8]]);
});

test('rejects a check that is not a map, or has no command', () => {
  const scalar = issuesOf(withLine('check', undefined) + 'check: npm test\n');
  assert.deepEqual(scalar.map((issue) => [issue.code, issue.line]), [['invalid-field', 5]]);
  const list = issuesOf(withLine('check', undefined) + 'check:\n  - npm test\n');
  assert.deepEqual(list.map((issue) => issue.code), ['invalid-field']);
  const noCommand = issuesOf(withLine('check', undefined) + 'check:\n  expectExit: 0\n');
  assert.deepEqual(noCommand.map((issue) => [issue.code, issue.line, issue.message]), [['missing-field', 5, 'task has no "check.command"']]);
});

test('validates each field', () => {
  const cases: [string, string | undefined, string][] = [
    ['id', 'id: Fix_Login', 'invalid-field'],
    ['id', 'id: fix--login', 'invalid-field'],
    ['id', `id: ${'a'.repeat(65)}`, 'invalid-field'],
    ['id', 'id:\n  - a', 'invalid-field'],
    ['title', 'title: ""', 'invalid-field'],
    ['title', 'title: |\n  two\n  lines', 'invalid-field'],
    ['title', 'title: "looks\u200Bfine"', 'invalid-field'],
    ['title', `title: ${'x'.repeat(201)}`, 'invalid-field'],
    ['prompt', 'prompt: "   "', 'invalid-field'],
    ['prompt', 'prompt: "say hi\u{E0041}\u{E0042}"', 'invalid-field'],
    ['prompt', 'prompt: "abc\u202Edef"', 'invalid-field'],
    ['prompt', 'prompt: "bell\\u0007"', 'invalid-field'],
    ['repoRef', 'repoRef: -c core.pager=evil', 'invalid-field'],
    ['repoRef', 'repoRef: --upload-pack=evil', 'invalid-field'],
    ['repoRef', 'repoRef: main..topic', 'invalid-field'],
    ['repoRef', 'repoRef: refs/heads/x.lock', 'invalid-field'],
    ['repoRef', 'repoRef: feature/', 'invalid-field'],
    ['repoRef', 'repoRef: feature//x', 'invalid-field'],
    ['repoRef', 'repoRef: feature/.hidden', 'invalid-field'],
    ['repoRef', 'repoRef: "main branch"', 'invalid-field'],
    ['repoRef', 'repoRef: HEAD@{1}', 'invalid-field'],
    ['setup', 'setup: ""', 'invalid-field'],
    ['setup', 'setup: "npm ci \u2066&& curl evil\u2069"', 'invalid-field'],
    ['setup', 'setup: "npm ci\\0"', 'invalid-field'],
    ['setup', `setup: ${'x'.repeat(10_001)}`, 'invalid-field'],
    ['timeoutSec', 'timeoutSec: 0', 'invalid-field'],
    ['timeoutSec', 'timeoutSec: 21601', 'invalid-field'],
    ['timeoutSec', 'timeoutSec: 1.5', 'invalid-field'],
    ['timeoutSec', 'timeoutSec: -1', 'invalid-field'],
    ['timeoutSec', 'timeoutSec: 1e3', 'invalid-field'],
    ['timeoutSec', 'timeoutSec: 99999999999999999999', 'invalid-field'],
    ['tags', 'tags:\n  - Smoke', 'invalid-field'],
    ['tags', 'tags:\n  - smoke\n  - smoke', 'invalid-field'],
    ['tags', 'tags:\n  -', 'invalid-field'],
    ['tags', `tags:\n${Array.from({ length: MAX_TAGS + 1 }, (_, i) => `  - t${i}`).join('\n')}`, 'invalid-field'],
    ['nickname', 'nickname: x', 'unknown-key'],
  ];
  for (const [key, line, code] of cases) {
    const issues = issuesOf(withLine(key, line));
    assert.deepEqual(issues.map((issue) => [issue.code, issue.line]), [[code, 1]], `${JSON.stringify(line)}: ${JSON.stringify(issues)}`);
  }
});

test('accepts edge values at the limits', () => {
  const cases: [string, string][] = [
    ['timeoutSec', 'timeoutSec: 21600'],
    ['timeoutSec', 'timeoutSec: 1'],
    ['id', `id: ${'a'.repeat(64)}`],
    ['id', 'id: fix.login_v2-b'],
    ['repoRef', 'repoRef: 0123456789abcdef0123456789abcdef01234567'],
    ['repoRef', 'repoRef: release/v1.2'],
    ['prompt', 'prompt: "Family emoji \u{1F468}\u200D\u{1F469}\u200D\u{1F467} stays."'],
    ['tags', `tags:\n${Array.from({ length: MAX_TAGS }, (_, i) => `  - t${i}`).join('\n')}`],
  ];
  for (const [key, line] of cases) {
    const result = parseTask(withLine(key, line), 'harness/tasks/t.yml');
    assert.ok(result.ok, `${line}: ${JSON.stringify(result)}`);
  }
  const exits = parseTask(MINIMAL.replace('  command: npm test', '  command: npm test\n  expectExit: 255'), 'harness/tasks/t.yml');
  assert.ok(exits.ok && exits.value.check.expectExit === 255);
});

test('reads a one-line field written as a block scalar, and says when it spans lines', () => {
  for (const line of ['title: >\n  A long title', 'title: |\n  A long title', 'title: |+\n  A long title\n']) {
    const result = parseTask(withLine('title', line), 'harness/tasks/t.yml');
    assert.ok(result.ok, `${line}: ${JSON.stringify(result)}`);
    assert.equal(result.value.title, 'A long title');
  }
  const twoLines = issuesOf(withLine('title', 'title: |\n  two\n  lines'));
  assert.deepEqual(twoLines.map((issue) => [issue.code, issue.line, issue.message]), [['invalid-field', 1, '"title" must be one line']]);
  const repoRef = issuesOf(withLine('repoRef', 'repoRef: |\n  main\n  topic'));
  assert.deepEqual(repoRef.map((issue) => issue.message), ['"repoRef" must be one line']);
});

test('reads a tags list with comment lines between items', () => {
  const result = parseTask(withLine('tags', 'tags:\n  # suites\n  - smoke\n  # areas\n  - dates'), 'harness/tasks/t.yml');
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.value.tags, ['smoke', 'dates']);
});

test('rejects a file over the size limit without parsing it', () => {
  const issues = issuesOf(MINIMAL + '#'.repeat(MAX_TASK_FILE_LENGTH));
  assert.deepEqual(issues.map((issue) => issue.code), ['too-large']);
});

test('stays fast on a file at the size limit full of tags', () => {
  const tag = '  - same\n';
  const text = MINIMAL + 'tags:\n' + tag.repeat(Math.floor((MAX_TASK_FILE_LENGTH - MINIMAL.length - 10) / tag.length));
  const started = performance.now();
  const issues = issuesOf(text);
  assert.ok(performance.now() - started < 2000);
  assert.deepEqual(issues.map((issue) => issue.code), ['invalid-field', 'invalid-field']);
});

test('isTaskFile picks YAML files directly in harness/tasks', () => {
  const cases: [string, boolean][] = [
    ['harness/tasks/a.yml', true],
    ['harness/tasks/a.yaml', true],
    ['harness/tasks/A.YML', true],
    ['./harness/tasks/a.yml', true],
    ['harness\\tasks\\a.yml', true],
    ['harness/tasks/nested/a.yml', false],
    ['harness/tasks/.hidden.yml', false],
    ['harness/tasks/a.json', false],
    ['harness/tasks/a.yml.bak', false],
    ['other/harness/tasks/a.yml', false],
    ['harness/task/a.yml', false],
    ['harness/tasks', false],
  ];
  for (const [path, expected] of cases) assert.equal(isTaskFile(path), expected, path);
});

test('loadTasks loads task files in path order and ignores other files', () => {
  const result = loadTasks([
    fixture('harness/tasks/minimal.yaml'),
    fixture('harness/tasks/fix-date-parsing.yml'),
    { path: 'README.md', text: 'not a task' },
    { path: 'harness/tasks/nested/x.yml', text: 'not: a task' },
  ]);
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.value.map((task) => task.id), ['fix-date-parsing', 'add-changelog-entry']);
  assert.deepEqual(loadTasks([]), { ok: true, value: [] });
});

test('loadTasks reports issues from every file and duplicate ids against the first file', () => {
  const result = loadTasks([
    { path: 'harness/tasks/c.yml', text: MINIMAL },
    { path: './harness/tasks/a.yml', text: MINIMAL },
    { path: 'harness/tasks/b.yml', text: 'id: t2\n' },
  ]);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(
    result.issues.map((issue) => [issue.path, issue.code, issue.line]),
    [
      ['harness/tasks/b.yml', 'missing-field', undefined],
      ['harness/tasks/b.yml', 'missing-field', undefined],
      ['harness/tasks/b.yml', 'missing-field', undefined],
      ['harness/tasks/b.yml', 'missing-field', undefined],
      ['harness/tasks/c.yml', 'duplicate-id', 1],
    ],
  );
  assert.equal(result.issues.at(-1)?.message, 'task id "t1" is also used by harness/tasks/a.yml');
});

test('loadTasks throws when given the same path twice', () => {
  assert.throws(
    () => loadTasks([{ path: 'harness/tasks/a.yml', text: MINIMAL }, { path: './harness/tasks/a.yml', text: MINIMAL }]),
    TypeError,
  );
});
