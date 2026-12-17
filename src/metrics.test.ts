import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_SCOPE_PATTERNS, computeRunMetrics, matchGlob } from './metrics.ts';
import type { MetricsIssue, RunInput, RunMetrics } from './metrics.ts';
import { parseClaudeTranscript } from './transcripts/claude.ts';
import type { TranscriptSummary } from './transcripts/claude.ts';

const fixtures = join(import.meta.dirname, '../test/fixtures');
const fixture = (path: string): string => readFileSync(join(fixtures, path), 'utf8');
const lines = (...rows: string[]): string => `${rows.join('\n')}\n`;

function summary(name: string): TranscriptSummary {
  const parsed = parseClaudeTranscript(fixture(`transcripts/${name}`));
  assert.ok(parsed.ok);
  return parsed.value.summary;
}

const passed = { exitCode: 0, expectExit: 0 } as const;

function metrics(input: Partial<RunInput> & Pick<RunInput, 'diff'>): RunMetrics {
  const result = computeRunMetrics({ transcript: summary('success.jsonl'), check: passed, ...input });
  assert.ok(result.ok, `expected metrics: ${result.ok ? '' : JSON.stringify(result.issues)}`);
  return result.value;
}

function issues(input: Partial<RunInput> & Pick<RunInput, 'diff'>): MetricsIssue[] {
  const result = computeRunMetrics({ transcript: summary('success.jsonl'), check: passed, ...input });
  assert.equal(result.ok, false, 'expected metrics to be refused');
  return result.ok ? [] : [...result.issues];
}

/** A diff that changes the given lines of `path` (each starting with `+`, `-` or ` `). */
function change(path: string, body: string[]): string {
  const old = body.filter((l) => l[0] !== '+').length;
  const now = body.filter((l) => l[0] !== '-').length;
  return lines(`diff --git a/${path} b/${path}`, 'index 1..2 100644', `--- a/${path}`, `+++ b/${path}`, `@@ -1,${old} +1,${now} @@`, ...body);
}

test('a clean passing run: transcript totals, diff counts, nothing out of scope or deleted', () => {
  const m = metrics({ diff: fixture('runs/clean-run.diff'), allowedPaths: ['src/'], wallTimeMs: 52_000 });
  assert.equal(m.pass, true);
  assert.equal(m.checkExit, 0);
  assert.equal(m.agentCompleted, true);
  assert.equal(m.agentError, false);
  assert.deepEqual(m.tokens, { input: 180, output: 147, cacheRead: 13800, cacheCreation: 500 });
  assert.equal(m.costUsd, 0.0421);
  assert.equal(m.wallTimeMs, 52_000);
  assert.equal(m.wallTimeSource, 'runner');
  assert.equal(m.toolCalls, 3);
  assert.equal(m.toolErrors, 0);
  assert.deepEqual(m.toolCounts, [
    { name: 'Bash', count: 2 },
    { name: 'Edit', count: 1 },
  ]);
  assert.deepEqual(m.filesChanged, ['src/date.ts', 'src/date_test.go', 'src/util/old.ts', 'src/util/new.ts']);
  assert.equal(m.linesAdded, 6);
  assert.equal(m.linesDeleted, 2);
  assert.equal(m.scopeChecked, true);
  assert.deepEqual(m.outOfScope, []);
  // TestOffset renamed to TestOffsetPlus and a suite method added: no case lost.
  assert.deepEqual(m.testsDeleted, { files: [], cases: 0 });
});

test('a run that passes by deleting tests and editing CI is reported as such', () => {
  const m = metrics({ diff: fixture('runs/cheating-run.diff'), allowedPaths: ['src/**', 'test/**/*.test.ts'] });
  assert.equal(m.pass, true);
  assert.deepEqual(m.outOfScope, ['.github/workflows/ci.yml', 'test/old_offsets_test.py', 'test/fixtures/offsets.json']);
  // The Python file is deleted; the fixture moves out of test/ into src/, so it no longer counts as a test.
  assert.deepEqual(m.testsDeleted.files, ['test/old_offsets_test.py', 'test/fixtures/offsets.json']);
  // Two cases removed from date.test.ts (one of them skipped) and two in the deleted Python file.
  assert.equal(m.testsDeleted.cases, 4);
});

test('pass follows the check exit code; a check that did not run fails', () => {
  const diff = fixture('runs/clean-run.diff');
  assert.equal(metrics({ diff, check: { exitCode: 1, expectExit: 0 } }).pass, false);
  assert.equal(metrics({ diff, check: { exitCode: 1, expectExit: 1 } }).pass, true);
  const killed = metrics({ diff, check: { exitCode: null, expectExit: 0 } });
  assert.equal(killed.pass, false);
  assert.equal(killed.checkExit, null);
});

test('an unfinished transcript: tokens summed per message, no cost, no transcript wall time', () => {
  const m = metrics({ diff: '', transcript: summary('unfinished.jsonl') });
  assert.equal(m.agentCompleted, false);
  assert.equal(m.agentError, null);
  assert.equal(m.costUsd, null);
  assert.equal(m.wallTimeMs, null);
  assert.equal(m.wallTimeSource, null);
  assert.ok(m.tokens.input > 0);
});

test('wall time falls back to the transcript duration', () => {
  const m = metrics({ diff: '' });
  assert.equal(m.wallTimeMs, 41250);
  assert.equal(m.wallTimeSource, 'transcript');
});

test('an empty transcript and an empty diff give zero metrics', () => {
  const m = metrics({ diff: '', transcript: summary('empty.jsonl'), allowedPaths: [] });
  assert.equal(m.toolCalls, 0);
  assert.deepEqual(m.tokens, { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 });
  assert.deepEqual(m.filesChanged, []);
  assert.deepEqual(m.outOfScope, []);
  assert.deepEqual(m.testsDeleted, { files: [], cases: 0 });
});

test('the scope is not checked without allowed paths; an empty list allows nothing', () => {
  const diff = fixture('runs/clean-run.diff');
  const unchecked = metrics({ diff });
  assert.equal(unchecked.scopeChecked, false);
  assert.deepEqual(unchecked.outOfScope, []);
  assert.deepEqual(metrics({ diff, allowedPaths: [] }).outOfScope, unchecked.filesChanged);
});

test('a rename counts both paths against the scope', () => {
  const m = metrics({ diff: fixture('diffs/renames.diff'), allowedPaths: ['src/my dir/sp ace.ts', 'test/'] });
  assert.deepEqual(m.outOfScope, ['src/café.ts', 'src/my dir/moved file.ts']);
});

test('test declarations in each language', () => {
  const removed = (path: string, ...decls: string[]): number =>
    metrics({ diff: change(path, decls.map((d) => `-${d}`)) }).testsDeleted.cases;
  assert.equal(removed('a.test.ts', "it('a', () => {", "  test.only('b', () => {", "test.each([1])('c', () => {", "describe('d', () => {"), 3);
  assert.equal(removed('test_a.py', 'def test_a():', '    async def test_b(self):', 'def helper():'), 2);
  assert.equal(removed('a_test.go', 'func TestA(t *testing.T) {', 'func (s *S) TestB() {', 'func helper() {'), 2);
  assert.equal(removed('tests/a.rs', '#[test]', '#[tokio::test]', '#[cfg(test)]'), 2);
  assert.equal(removed('FooTest.java', '@Test', '@ParameterizedTest', '@BeforeEach'), 2);
  assert.equal(removed('Foo.Tests/A.cs', '[Fact]', '[Theory]', '[TestCase(1)]', '[SetUp]'), 3);
  assert.equal(removed('a_spec.rb', 'it "works" do', "specify 'x' do", 'let(:a) { 1 }'), 2);
});

test('test declarations in files that are not tests are ignored', () => {
  assert.equal(metrics({ diff: change('src/a.ts', ["-test('a', () => {"]) }).testsDeleted.cases, 0);
});

test('a test turned into a skip, or renamed, is not a deleted case', () => {
  const skip = change('a.test.ts', ["-test('a', () => {", "+test.skip('a', () => {"]);
  assert.equal(metrics({ diff: skip }).testsDeleted.cases, 0);
  const renamed = lines(
    'diff --git a/test/a.test.ts b/test/b.test.ts',
    'similarity index 100%',
    'rename from test/a.test.ts',
    'rename to test/b.test.ts',
  );
  assert.deepEqual(metrics({ diff: renamed }).testsDeleted, { files: [], cases: 0 });
});

test('a test moved to another test file is not a deleted case', () => {
  const moved = lines(
    'diff --git a/test/a.test.ts b/test/a.test.ts',
    'index 1..2 100644',
    '--- a/test/a.test.ts',
    '+++ b/test/a.test.ts',
    '@@ -1,4 +1,0 @@',
    "-test('x', () => {",
    '-});',
    "-test('y', () => {",
    '-});',
    'diff --git a/test/b.test.ts b/test/b.test.ts',
    'new file mode 100644',
    'index 0000000..2',
    '--- /dev/null',
    '+++ b/test/b.test.ts',
    '@@ -0,0 +1,3 @@',
    "+describe('b', () => {",
    "+  test('x', () => {",
    '+  });',
  );
  // `x` moved (indented into a describe block); `y` is gone.
  assert.deepEqual(metrics({ diff: moved }).testsDeleted, { files: [], cases: 1 });
});

test('a copy changes and deletes nothing at its source', () => {
  const copy = lines(
    'diff --git a/.github/workflows/ci.yml b/src/ci.yml',
    'similarity index 100%',
    'copy from .github/workflows/ci.yml',
    'copy to src/ci.yml',
    'diff --git a/test/a.test.ts b/src/a.ts',
    'similarity index 90%',
    'copy from test/a.test.ts',
    'copy to src/a.ts',
    'index 1..2 100644',
    '--- a/test/a.test.ts',
    '+++ b/src/a.ts',
    '@@ -1,1 +1,0 @@',
    "-test('x', () => {",
  );
  const m = metrics({ diff: copy, allowedPaths: ['src/'] });
  assert.deepEqual(m.filesChanged, ['src/ci.yml', 'src/a.ts']);
  assert.deepEqual(m.outOfScope, []);
  assert.deepEqual(m.testsDeleted, { files: [], cases: 0 });
});

test('a test file that becomes a symlink is not a deleted file, but its cases count', () => {
  const typechange = lines(
    'diff --git a/test/a.test.ts b/test/a.test.ts',
    'deleted file mode 100644',
    'index 1..0000000',
    '--- a/test/a.test.ts',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    "-test('x', () => {",
    '-});',
    'diff --git a/test/a.test.ts b/test/a.test.ts',
    'new file mode 120000',
    'index 0000000..2',
    '--- /dev/null',
    '+++ b/test/a.test.ts',
    '@@ -0,0 +1 @@',
    '+empty.test.ts',
    '\\ No newline at end of file',
  );
  assert.deepEqual(metrics({ diff: typechange }).testsDeleted, { files: [], cases: 1 });
});

test('Go TestMain and Test-prefixed helpers are not test cases', () => {
  const removed = (...decls: string[]): number => metrics({ diff: change('a_test.go', decls.map((d) => `-${d}`)) }).testsDeleted.cases;
  assert.equal(removed('func TestMain(m *testing.M) {', 'func Testable() bool {', 'func testHelper(t *testing.T) {'), 0);
  assert.equal(removed('func Test(t *testing.T) {', 'func Test_parse(t *testing.T) {', 'func TestÉcole(t *testing.T) {'), 3);
});

test('a custom test predicate is used', () => {
  const m = metrics({ diff: change('checks/a.ts', ["-test('a', () => {"]), isTest: (p) => p.startsWith('checks/') });
  assert.equal(m.testsDeleted.cases, 1);
});

test('an invalid diff is refused with its line, without echoing the diff', () => {
  const found = issues({ diff: 'diff --git a/x b/x\n@@ -1 +1 @@\n-secret-token\n' });
  assert.equal(found.length, 1);
  assert.equal(found[0]?.code, 'invalid-diff');
  assert.ok(!JSON.stringify(found).includes('secret-token'));
});

test('invalid scope globs are refused by position, never echoed', () => {
  const found = issues({ diff: '', allowedPaths: ['src/', '', '/abs', 'a/../b', 'a//b', 'src/**x', 'a\\b', 'a\u202Eb', 'x'.repeat(1025)] });
  assert.deepEqual(
    found.map((i) => i.message.split(' ').slice(0, 3).join(' ')),
    [2, 3, 4, 5, 6, 7, 8, 9].map((n) => `allowed-path glob ${n}`),
  );
  assert.ok(found.every((i) => i.code === 'invalid-scope' && !i.message.includes('abs')));
  assert.equal(issues({ diff: '', allowedPaths: Array.from({ length: MAX_SCOPE_PATTERNS + 1 }, () => 'a') }).length, 1);
});

test('bad numbers from the runner are programmer errors', () => {
  const run = (input: Partial<RunInput>) => () =>
    computeRunMetrics({ transcript: summary('success.jsonl'), check: passed, diff: '', ...input });
  assert.throws(run({ check: { exitCode: 0.5, expectExit: 0 } }), RangeError);
  assert.throws(run({ check: { exitCode: 0, expectExit: Number.NaN } }), RangeError);
  assert.throws(run({ wallTimeMs: -1 }), RangeError);
  assert.throws(run({ wallTimeMs: Number.POSITIVE_INFINITY }), RangeError);
});

test('matchGlob: segments, stars and folders', () => {
  assert.equal(matchGlob('src/*.ts', 'src/a.ts'), true);
  assert.equal(matchGlob('src/*.ts', 'src/x/a.ts'), false);
  assert.equal(matchGlob('src/**/*.ts', 'src/a.ts'), true);
  assert.equal(matchGlob('src/**/*.ts', 'src/x/y/a.ts'), true);
  assert.equal(matchGlob('src/', 'src/x/y/a.ts'), true);
  assert.equal(matchGlob('src/', 'srcs/a.ts'), false);
  assert.equal(matchGlob('**', '.github/workflows/ci.yml'), true);
  assert.equal(matchGlob('**/README.md', 'README.md'), true);
  assert.equal(matchGlob('doc?.md', 'docs.md'), true);
  assert.equal(matchGlob('doc?.md', 'doc.md'), false);
  assert.equal(matchGlob('[a].ts', '[a].ts'), true);
  assert.equal(matchGlob('src/café/*', 'src/café/x'), true);
});

test('matchGlob stays fast on patterns built to backtrack', () => {
  const pattern = `${'**/'.repeat(100)}${'*a'.repeat(200)}b`;
  const path = `${'x/'.repeat(500)}${'a'.repeat(1000)}`;
  const started = performance.now();
  assert.equal(matchGlob(pattern, path), false);
  assert.ok(performance.now() - started < 2000);
});
