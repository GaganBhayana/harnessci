import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_DIFF_LENGTH, parseDiffFiles, parseUnifiedDiff, quotePath, reverseFilePatch } from './diff.ts';
import type { DiffIssue, FilePatch, ParsedFile } from './diff.ts';

const fixtures = join(import.meta.dirname, '../../test/fixtures/diffs');
const fixture = (name: string): string => readFileSync(join(fixtures, name), 'utf8');
const lines = (...rows: string[]): string => `${rows.join('\n')}\n`;

function files(text: string): readonly FilePatch[] {
  const result = parseUnifiedDiff(text);
  assert.ok(result.ok, `expected the diff to parse: ${result.ok ? '' : result.issue.message}`);
  return result.value;
}

function parsedFile(text: string): ParsedFile {
  const result = parseDiffFiles(text);
  assert.ok(result.ok && result.value.length === 1);
  return result.value[0] as ParsedFile;
}

function issue(text: string): DiffIssue {
  const result = parseUnifiedDiff(text);
  assert.equal(result.ok, false, 'expected the diff to be rejected');
  return result.ok ? { code: 'malformed-diff', message: '' } : result.issue;
}

test('reads every file of a real git diff, keeping each file text verbatim', () => {
  const text = fixture('multi-file.diff');
  const parsed = files(text);
  assert.deepEqual(
    parsed.map((f) => [f.status, f.oldPath, f.newPath, f.additions, f.deletions, f.binary]),
    [
      ['modified', 'lib/run.sh', 'lib/run.sh', 0, 0, false],
      ['added', null, 'src/added.ts', 1, 0, false],
      ['modified', 'src/café.ts', 'src/café.ts', 1, 1, false],
      ['modified', 'src/math.ts', 'src/math.ts', 2, 1, false],
      ['modified', 'src/my dir/sp ace.ts', 'src/my dir/sp ace.ts', 1, 0, false],
      ['modified', 'src/nonl.ts', 'src/nonl.ts', 1, 1, false],
      ['renamed', 'src/util/old.ts', 'src/util/new.ts', 1, 1, false],
      ['renamed', 'test/unit/helper.ts', 'test/helpers/helper.ts', 0, 0, false],
      ['deleted', 'test/unit/gone.test.ts', null, 0, 1, false],
      ['modified', 'test/unit/math.test.ts', 'test/unit/math.test.ts', 1, 0, false],
      ['added', null, 'test/unit/snap.png', 0, 0, true],
    ],
  );
  assert.equal(parsed.map((f) => f.text).join(''), text);
});

test('reads renames whose paths have spaces, and quoted deletions', () => {
  const parsed = files(fixture('renames.diff'));
  assert.deepEqual(
    parsed.map((f) => [f.status, f.oldPath, f.newPath]),
    [
      ['deleted', 'src/café.ts', null],
      ['renamed', 'src/my dir/sp ace.ts', 'src/my dir/moved file.ts'],
      ['modified', 'test/unit/math.test.ts', 'test/unit/math.test.ts'],
    ],
  );
});

test('reads `git diff --binary` data as one binary file', () => {
  const parsed = files(fixture('binary-test.diff'));
  const png = parsed.find((f) => f.newPath === 'test/unit/snap.png');
  assert.equal(png?.binary, true);
  assert.match(png?.text ?? '', /GIT binary patch\nliteral 12\n/);
});

test('an empty diff has no files', () => {
  assert.deepEqual(files(''), []);
  assert.deepEqual(files('\n\n'), []);
});

test('a "diff --git" line added as content is not a new file', () => {
  const parsed = files(
    lines('diff --git a/a.md b/a.md', 'index 1..2 100644', '--- a/a.md', '+++ b/a.md', '@@ -1 +1,2 @@', ' x', '+diff --git a/b b/b'),
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.additions, 1);
});

test('a context line whose leading space was stripped still counts', () => {
  const parsed = files(lines('diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1,3 +1,3 @@', ' x', '', '-y', '+z'));
  assert.equal(parsed[0]?.deletions, 1);
  assert.equal(issue(lines('diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1 +1 @@', 'x')).line, 5);
});

test('reads copies, though they cannot be reversed', () => {
  const file = parsedFile(lines('diff --git a/a.ts b/b.ts', 'similarity index 100%', 'copy from a.ts', 'copy to b.ts'));
  assert.deepEqual([file.status, file.oldPath, file.newPath], ['copied', 'a.ts', 'b.ts']);
  assert.equal(reverseFilePatch(file), null);
});

test('rejects malformed diffs with the line number, without echoing diff text', () => {
  const cases: Array<[string, number]> = [
    [lines('From: someone', 'diff --git a/a b/a'), 1],
    [lines('diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1,2 +1,2 @@', ' x', '-y'), 4],
    [lines('diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1 +1 @@', '-x', '+y', '+z'), 7],
    [lines('diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1 +1 @@', '-x', '-y'), 6],
    [lines('diff --git a/a b/a', '--- a/b', '+++ b/a', '@@ -1 +1 @@', '-x', '+y'), 1],
    [lines('diff --git a/a b/a', '--- a/a', '@@ -1 +1 @@', '-x', '+y'), 1],
    [lines('diff --git a/a b/a', 'index 1..2', 'surprise', '--- a/a'), 3],
    [lines('diff --git a/a b/a', 'old mode 12345'), 2],
    [lines('diff --git a/a b/b', 'index 1..2 100644', '--- a/a', '+++ b/b', '@@ -1 +1 @@', '-x', '+y'), 1],
    [lines('diff --git a/a b/a', 'new file mode 100644', '--- a/a', '+++ b/a', '@@ -1 +1 @@', '-x', '+y'), 1],
    [lines('diff --git x/a y/a', '--- x/a', '+++ y/a', '@@ -1 +1 @@', '-x', '+y'), 2],
    [lines('diff --git "a/\\q" "b/\\q"', 'old mode 100644', 'new mode 100755'), 1],
  ];
  for (const [text, line] of cases) {
    const found = issue(text);
    assert.equal(found.code, 'malformed-diff', text);
    assert.equal(found.line, line, text);
    assert.doesNotMatch(found.message, /surprise|someone/);
  }
});

test('rejects paths that leave the repository or touch .git', () => {
  for (const path of ['../etc/passwd', 'a/../../x', '.git/config', 'sub/.GIT/hooks/pre-commit', 'a//b']) {
    const found = issue(lines(`diff --git a/${path} b/${path}`, 'old mode 100644', 'new mode 100755'));
    assert.equal(found.code, 'unsafe-path', path);
  }
});

test('rejects paths with control or invisible formatting characters, quoted or not', () => {
  const paths = ['x\u001b[31m', 'x\ry', 'x\u007f', 'x\u0085', 'evil\u202Egnp.ts', 'zero\u200Bwidth', '"a/x\\ty" "b/x\\ty"'];
  for (const path of paths) {
    const header = path.startsWith('"') ? `diff --git ${path}` : `diff --git a/${path} b/${path}`;
    const found = issue(lines(header, 'old mode 100644', 'new mode 100755'));
    assert.equal(found.code, 'unsafe-path', JSON.stringify(path));
    assert.equal(found.line, 1);
  }
});

test('blank lines after the last file are ignored and left out of its text', () => {
  const edit = lines('diff --git a/a b/a', 'index 1..2 100644', '--- a/a', '+++ b/a', '@@ -1 +1 @@', '-x', '+y');
  assert.equal(files(`${edit}\n\n`)[0]?.text, edit);
  assert.equal(files(`${edit}\r\n`)[0]?.text, edit);
  const modeOnly = lines('diff --git a/a b/a', 'old mode 100644', 'new mode 100755');
  assert.deepEqual(files(`${edit}${modeOnly}\n\n`).map((f) => f.text), [edit, modeOnly]);
  // A blank line the last hunk still needs is its empty context line, not trailing space.
  const emptyLast = lines('diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1,2 +1,2 @@', '-x', '+y', '');
  assert.equal(files(`${emptyLast}\n`)[0]?.text, emptyLast);
  assert.equal(issue(`${edit}\nsurprise\n`).line, 8);
});

test('rejects quoted paths that are not UTF-8', () => {
  assert.equal(issue(lines('diff --git "a/\\377" "b/\\377"', 'old mode 100644', 'new mode 100755')).code, 'unsafe-path');
});

test('rejects a diff over the size limit', () => {
  assert.equal(issue('x'.repeat(MAX_DIFF_LENGTH + 1)).code, 'too-large');
});

test('reversing a reversed file gives back the original text', () => {
  for (const name of ['multi-file.diff', 'renames.diff']) {
    const result = parseDiffFiles(fixture(name));
    assert.ok(result.ok);
    for (const file of result.value.filter((f) => !f.binary)) {
      const reversed = reverseFilePatch(file);
      assert.ok(reversed !== null);
      assert.equal(reverseFilePatch(parsedFile(reversed)), file.text, `${name}: ${file.newPath ?? file.oldPath}`);
    }
  }
});

test('reversing keeps "\\ No newline" markers with their line and puts removals first', () => {
  const file = parsedFile(
    lines('diff --git a/a b/a', 'index 1..2 100644', '--- a/a', '+++ b/a', '@@ -1,2 +1,2 @@', ' k', '-x', '\\ No newline at end of file', '+y'),
  );
  assert.equal(
    reverseFilePatch(file),
    lines('diff --git a/a b/a', 'index 2..1 100644', '--- a/a', '+++ b/a', '@@ -1,2 +1,2 @@', ' k', '-y', '+x', '\\ No newline at end of file'),
  );
});

test('reversing swaps added and deleted files, modes and renames', () => {
  const added = parsedFile(lines('diff --git a/n b/n', 'new file mode 100755', 'index 0..1', '--- /dev/null', '+++ b/n', '@@ -0,0 +1 @@', '+x'));
  assert.equal(
    reverseFilePatch(added),
    lines('diff --git a/n b/n', 'deleted file mode 100755', 'index 1..0', '--- a/n', '+++ /dev/null', '@@ -1 +0,0 @@', '-x'),
  );
  const moved = parsedFile(lines('diff --git a/x y b/z', 'old mode 100644', 'new mode 100755', 'similarity index 100%', 'rename from x y', 'rename to z'));
  assert.equal(
    reverseFilePatch(moved),
    lines('diff --git a/z b/x y', 'old mode 100755', 'new mode 100644', 'similarity index 100%', 'rename from z', 'rename to x y'),
  );
});

test('quotePath quotes like git with core.quotePath on', () => {
  assert.equal(quotePath('src/a b.ts'), 'src/a b.ts');
  assert.equal(quotePath('src/café.ts'), '"src/caf\\303\\251.ts"');
  assert.equal(quotePath('a"b\\c\td'), '"a\\"b\\\\c\\td"');
  assert.equal(quotePath('😀'), '"\\360\\237\\230\\200"');
});

test('a header with many spaces is read in linear time', () => {
  const name = `a${' '.repeat(200_000)}b`;
  const started = performance.now();
  const parsed = files(lines(`diff --git a/${name} b/${name}`, 'old mode 100644', 'new mode 100755'));
  assert.equal(parsed[0]?.oldPath, name);
  assert.equal(issue(lines(`diff --git a/${name} b/${name}x`, 'old mode 100644', 'new mode 100755')).line, 1);
  assert.ok(performance.now() - started < 1000);
});
