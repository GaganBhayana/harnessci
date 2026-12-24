import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PullRequestFile } from 'forge-core/github';
import { parseDiffFiles } from './diff.ts';
import { pullRequestDiff } from './pr-diff.ts';
import { splitDiff } from './split.ts';

const file = (overrides: Partial<PullRequestFile> & Pick<PullRequestFile, 'filename'>): PullRequestFile => ({
  status: 'modified',
  additions: 1,
  deletions: 1,
  changes: 2,
  patch: '@@ -1 +1 @@\n-old\n+new',
  ...overrides,
});

function diff(files: PullRequestFile[], changedFiles?: number): string {
  const result = pullRequestDiff(files, changedFiles);
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

test('pullRequestDiff: writes git headers for each file status', () => {
  const text = diff([
    file({ filename: 'src/a.ts' }),
    file({ filename: 'src/new.ts', status: 'added', deletions: 0, patch: '@@ -0,0 +1 @@\n+x' }),
    file({ filename: 'src/old.ts', status: 'removed', additions: 0, patch: '@@ -1 +0,0 @@\n-x' }),
    withoutPatch(file({ filename: 'src/b.ts', previous_filename: 'src/c.ts', status: 'renamed', additions: 0, deletions: 0, changes: 0 })),
    file({ filename: 'test/b.test.ts', previous_filename: 'test/c.test.ts', status: 'renamed' }),
  ]);
  assert.equal(
    text,
    [
      'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1 @@', '-old', '+new',
      'diff --git a/src/new.ts b/src/new.ts', 'new file mode 100644', '--- /dev/null', '+++ b/src/new.ts', '@@ -0,0 +1 @@', '+x',
      'diff --git a/src/old.ts b/src/old.ts', 'deleted file mode 100644', '--- a/src/old.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-x',
      'diff --git a/src/c.ts b/src/b.ts', 'rename from src/c.ts', 'rename to src/b.ts',
      'diff --git a/test/c.test.ts b/test/b.test.ts', 'rename from test/c.test.ts', 'rename to test/b.test.ts',
      '--- a/test/c.test.ts', '+++ b/test/b.test.ts', '@@ -1 +1 @@', '-old', '+new', '',
    ].join('\n'),
  );
  const parsed = parseDiffFiles(text);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value.map((f) => f.status), ['modified', 'added', 'deleted', 'renamed', 'renamed']);
  assert.ok(splitDiff(text).ok);
});

test('pullRequestDiff: quotes unusual paths and ends names with a space in a tab, as git does', () => {
  const text = diff([file({ filename: 'src/my file.ts' }), file({ filename: 'src/naïve.ts', patch: '@@ -1 +1 @@\n-a\n+b\n' })]);
  assert.match(text, /^diff --git a\/src\/my file\.ts b\/src\/my file\.ts\n--- a\/src\/my file\.ts\t\n\+\+\+ b\/src\/my file\.ts\t\n/);
  assert.match(text, /diff --git "a\/src\/na\\303\\257ve\.ts" "b\/src\/na\\303\\257ve\.ts"\n--- "a\/src\/na\\303\\257ve\.ts"\n/);
  // A patch that already ends in a newline gets no second one.
  assert.ok(text.endsWith('-a\n+b\n'));
  const parsed = parseDiffFiles(text);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value.map((f) => f.newPath), ['src/my file.ts', 'src/naïve.ts']);
});

test('pullRequestDiff: a file with no patch is binary, unless lines changed', () => {
  const binary = diff([withoutPatch(file({ filename: 'src/logo.png', status: 'added', additions: 0, deletions: 0, changes: 0 }))]);
  assert.equal(binary, 'diff --git a/src/logo.png b/src/logo.png\nnew file mode 100644\nBinary files /dev/null and b/src/logo.png differ\n');
  const parsed = parseDiffFiles(binary);
  assert.ok(parsed.ok);
  assert.equal(parsed.value[0]?.binary, true);

  const large = pullRequestDiff([file({ filename: 'a.ts' }), withoutPatch(file({ filename: 'big.ts' }))]);
  assert.deepEqual(large, { ok: false, issues: [{ code: 'missing-patch', path: 'big.ts', message: 'GitHub sent no patch for this file (the diff is too large for the API)' }] });
});

test('pullRequestDiff: mode changes, unknown statuses, renames without a previous name and cut-off lists are refused', () => {
  const result = pullRequestDiff([
    file({ filename: 'run.sh', status: 'changed' }),
    file({ filename: 'x.ts', status: 'mystery\n<b>' }),
    file({ filename: 'y.ts', status: 'renamed' }),
  ]);
  assert.ok(!result.ok);
  assert.deepEqual(result.issues.map((issue) => [issue.code, issue.path]), [
    ['unsupported-file', 'run.sh'],
    ['unsupported-file', 'x.ts'],
    ['unsupported-file', 'y.ts'],
  ]);
  assert.match(result.issues[1]?.message ?? '', /"mystery\?\?b\?"/);
  assert.deepEqual(pullRequestDiff([file({ filename: 'a.ts' })], 2), {
    ok: false,
    issues: [{ code: 'incomplete-files', message: "GitHub listed 1 of the PR's 2 changed files" }],
  });
  assert.ok(pullRequestDiff([file({ filename: 'a.ts' })], 1).ok);
});

test('pullRequestDiff: copies are rebuilt and an unsafe path is still caught by the parser', () => {
  const copied = diff([file({ filename: 'b.ts', previous_filename: 'a.ts', status: 'copied' })]);
  assert.match(copied, /^diff --git a\/a\.ts b\/b\.ts\ncopy from a\.ts\ncopy to b\.ts\n/);
  const unsafe = parseDiffFiles(diff([file({ filename: '../outside.ts' })]));
  assert.ok(!unsafe.ok);
  assert.equal(unsafe.issue.code, 'unsafe-path');
});

/** The file as GitHub lists a binary or very large one: no `patch` key. */
function withoutPatch({ patch: _patch, ...rest }: PullRequestFile): PullRequestFile {
  return rest;
}
