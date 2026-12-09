import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isTestPath, splitDiff } from './split.ts';
import type { DiffSplit, SplitIssue } from './split.ts';

const fixtures = join(import.meta.dirname, '../../test/fixtures/diffs');
const fixture = (name: string): string => readFileSync(join(fixtures, name), 'utf8');
const lines = (...rows: string[]): string => `${rows.join('\n')}\n`;

/** A one-line change to `path`. */
const edit = (path: string): string =>
  lines(`diff --git a/${path} b/${path}`, 'index 1..2 100644', `--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', '-old', '+new');
const remove = (path: string): string =>
  lines(`diff --git a/${path} b/${path}`, 'deleted file mode 100644', 'index 1..0', `--- a/${path}`, '+++ /dev/null', '@@ -1 +0,0 @@', '-old');
const rename = (from: string, to: string): string =>
  lines(`diff --git a/${from} b/${to}`, 'similarity index 100%', `rename from ${from}`, `rename to ${to}`);

function split(text: string): DiffSplit {
  const result = splitDiff(text);
  assert.ok(result.ok, `expected a split: ${result.ok ? '' : JSON.stringify(result.issues)}`);
  return result.value;
}

function issues(text: string, options = {}): SplitIssue[] {
  const result = splitDiff(text, options);
  assert.equal(result.ok, false, 'expected the diff to be rejected');
  return result.ok ? [] : [...result.issues];
}

test('isTestPath: test folders and test file names in common ecosystems', () => {
  const tests = [
    'test/a.ts',
    'tests/unit/a.py',
    'src/__tests__/a.js',
    'pkg/spec/models/user.rb',
    'src/test/java/com/acme/Thing.java',
    'internal/testdata/input.json',
    'src/__snapshots__/a.snap',
    'src/a.test.ts',
    'src/a.spec.tsx',
    'src/__x__/a.test.ts.snap',
    'pkg/foo_test.go',
    'app/test_models.py',
    'app/models_test.py',
    'app/conftest.py',
    'lib/user_spec.rb',
    'src/main/ThingTest.java',
    'Sources/ThingTests.swift',
    'src/ThingIT.java',
    'app/tests.py',
    'Tests/LibTests/Helpers.swift',
    'cypress/e2e/login.cy.ts',
    'src/androidTest/java/com/acme/Helper.kt',
    'app/src/integrationTest/kotlin/Fixture.kt',
    'src/Acme.Tests/Helpers.cs',
    'Acme.UnitTests/Builders/UserBuilder.cs',
  ];
  const sources = [
    'src/latest.ts',
    'src/contest.py',
    'src/attestation/sign.ts',
    'src/testing-utils.ts',
    'src/Test/a.ts',
    'src/protest_go.go',
    'src/testament.go',
    'docs/test.md',
    'src/spectrum.ts',
    'src/Contest.java',
    'test.sh',
    'app/tests_util.py',
    'src/main/kotlin/Contest.kt',
    'lib/androidTest/a.kt',
    'src/Acme.Testing/a.cs',
    'src/Acme.Contest/a.cs',
    'src/policy.ts',
  ];
  for (const path of tests) assert.equal(isTestPath(path), true, path);
  for (const path of sources) assert.equal(isTestPath(path), false, path);
});

test('splits a real multi-file diff and undoes the source half exactly as `git diff -R` does', () => {
  const result = split(fixture('multi-file.diff'));
  assert.deepEqual(
    result.testFiles.map((f) => f.newPath ?? f.oldPath),
    ['test/helpers/helper.ts', 'test/unit/gone.test.ts', 'test/unit/math.test.ts', 'test/unit/snap.png'],
  );
  assert.deepEqual(
    result.sourceFiles.map((f) => f.newPath),
    ['lib/run.sh', 'src/added.ts', 'src/café.ts', 'src/math.ts', 'src/my dir/sp ace.ts', 'src/nonl.ts', 'src/util/new.ts'],
  );
  assert.equal(result.startStatePatch, fixture('multi-file.start.patch'));
  assert.equal(result.sourcePatch, result.sourceFiles.map((f) => f.text).join(''));
  assert.equal(result.testPatch, result.testFiles.map((f) => f.text).join(''));
  assert.match(result.testPatch, /^diff --git a\/test\/unit\/math\.test\.ts b\/test\/unit\/math\.test\.ts$/m);
  assert.doesNotMatch(result.testPatch, /src\//);
});

test('handles renamed and deleted source files with spaces and quoted names', () => {
  const result = split(fixture('renames.diff'));
  assert.deepEqual(
    result.sourceFiles.map((f) => [f.status, f.oldPath, f.newPath]),
    [
      ['deleted', 'src/café.ts', null],
      ['renamed', 'src/my dir/sp ace.ts', 'src/my dir/moved file.ts'],
    ],
  );
  assert.equal(result.startStatePatch, fixture('renames.start.patch'));
});

test('undoes a source file that became a symlink, removing the link before re-creating the file', () => {
  const result = split(fixture('typechange.diff'));
  assert.deepEqual(result.sourceFiles.map((f) => [f.status, f.newPath ?? f.oldPath]), [
    ['deleted', 'src/link'],
    ['added', 'src/link'],
  ]);
  assert.equal(result.startStatePatch, fixture('typechange.start.patch'));
});

test('a renamed test file stays in the test half', () => {
  const result = split(rename('test/old.test.ts', 'tests/new.test.ts') + edit('test/a.test.ts') + edit('src/a.ts'));
  assert.deepEqual(result.testFiles.map((f) => f.status), ['renamed', 'modified']);
  assert.deepEqual(result.sourceFiles.map((f) => f.newPath), ['src/a.ts']);
});

test('rejects a diff with no tests', () => {
  assert.deepEqual(issues(edit('src/a.ts') + edit('README.md')).map((i) => i.code), ['no-tests']);
});

test('rejects a diff whose test changes add nothing to check against', () => {
  assert.deepEqual(issues(edit('src/a.ts') + remove('test/a.test.ts')).map((i) => i.code), ['no-tests']);
  assert.deepEqual(issues(edit('src/a.ts') + rename('test/a.test.ts', 'test/b.test.ts')).map((i) => i.code), ['no-tests']);
});

test('rejects a diff with only tests', () => {
  assert.deepEqual(issues(edit('test/a.test.ts') + remove('src/b.spec.ts')).map((i) => i.code), ['only-tests']);
});

test('rejects a file renamed between a test path and a source path', () => {
  const found = issues(rename('src/helper.ts', 'test/helper.ts') + edit('src/a.ts') + edit('test/a.test.ts'));
  assert.deepEqual(found, [{ code: 'mixed-rename', path: 'test/helper.ts', message: 'file moves between a test path and a source path' }]);
});

test('rejects source changes that cannot be undone from the diff', () => {
  assert.deepEqual(
    issues(fixture('binary-source.diff')).map((i) => [i.code, i.path]),
    [['irreversible-source', 'lib/blob.bin']],
  );
  const copy = lines('diff --git a/src/a.ts b/src/b.ts', 'similarity index 100%', 'copy from src/a.ts', 'copy to src/b.ts');
  assert.deepEqual(issues(copy + edit('test/a.test.ts')).map((i) => [i.code, i.path]), [['irreversible-source', 'src/b.ts']]);
});

test('keeps binary test files in the test half', () => {
  const result = split(fixture('binary-test.diff') + edit('src/a.ts'));
  assert.ok(result.testFiles.some((f) => f.binary && f.newPath === 'test/unit/snap.png'));
  assert.match(result.testPatch, /GIT binary patch/);
});

test('rejects an empty diff and passes parse failures through', () => {
  assert.deepEqual(issues('').map((i) => i.code), ['empty-diff']);
  const malformed = issues(lines('diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1 +1 @@', '-x'));
  assert.deepEqual(malformed.map((i) => [i.code, i.line]), [['malformed-diff', 4]]);
});

test('takes a custom test-path rule', () => {
  const isTest = (path: string): boolean => path.startsWith('checks/');
  const result = splitDiff(edit('checks/a.ts') + edit('test/b.ts'), { isTest });
  assert.ok(result.ok);
  assert.deepEqual(result.value.testFiles.map((f) => f.newPath), ['checks/a.ts']);
  assert.deepEqual(result.value.sourceFiles.map((f) => f.newPath), ['test/b.ts']);
  assert.deepEqual(issues(edit('test/b.ts'), { isTest }).map((i) => i.code), ['no-tests']);
});
