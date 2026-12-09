/**
 * Splits a merged PR's diff into the halves a mined task needs.
 *
 * Every file in the diff goes to the test half or the source half by its path (see
 * {@link isTestPath}). The test half is the task's check: the tests the PR added or changed. The
 * source half is the reference solution. The start state is the PR's merged tree with the source
 * half undone, which is the parent commit plus the test half:
 *
 * ```
 * start state = head + startStatePatch = parent + testPatch
 * check       = testPatch, applied again after the agent's attempt, then run
 * ```
 *
 * A PR is only usable when it changes both: one with no test content to check against, or with
 * nothing but tests, is rejected.
 */

import { parseDiffFiles, reverseFilePatch, toFilePatch } from './diff.ts';
import type { DiffIssue, FilePatch, ParsedFile } from './diff.ts';

/** Why a diff cannot become a task. */
export type SplitIssueCode =
  | DiffIssue['code']
  | 'empty-diff'
  | 'no-tests'
  | 'only-tests'
  | 'mixed-rename'
  | 'irreversible-source';

/** One reason a diff was rejected. `path` is the file it is about, when there is one. */
export interface SplitIssue {
  readonly code: SplitIssueCode;
  readonly message: string;
  readonly path?: string;
  /** 1-based line in the diff, when known. */
  readonly line?: number;
}

/** The two halves of a PR's diff and the patches a task is built from. */
export interface DiffSplit {
  /** Test files, in diff order. */
  readonly testFiles: readonly FilePatch[];
  /** Everything else, in diff order. */
  readonly sourceFiles: readonly FilePatch[];
  /**
   * The test half, verbatim from the diff; applies to the parent commit. A binary test file only
   * applies when the diff carries its data (`git diff --binary`); GitHub's `.diff` does not, so
   * build the start state from `startStatePatch` and check binary files with {@link FilePatch.binary}.
   */
  readonly testPatch: string;
  /** The source half, verbatim from the diff; applies to the parent commit. */
  readonly sourcePatch: string;
  /** Undoes the source half; applies to the PR's merged tree and gives the start state. */
  readonly startStatePatch: string;
}

/** Result of {@link splitDiff}. */
export type SplitResult =
  | { readonly ok: true; readonly value: DiffSplit }
  | { readonly ok: false; readonly issues: readonly SplitIssue[] };

/** Options for {@link splitDiff}. */
export interface SplitOptions {
  /** Decides which paths are tests. Defaults to {@link isTestPath}. */
  readonly isTest?: (path: string) => boolean;
}

/** Folder names whose contents are tests, fixtures or snapshots, at any depth. */
export const TEST_DIRS: ReadonlySet<string> = new Set([
  'test',
  'tests',
  '__tests__',
  'spec',
  'specs',
  'testdata',
  '__snapshots__',
  '__fixtures__',
  '__mocks__',
]);

/** File names that are tests in common ecosystems, whatever folder they are in. */
const TEST_FILE_PATTERNS: readonly RegExp[] = [
  /\.(?:test|spec)\.[A-Za-z0-9]+$/, // JS/TS and others: x.test.ts, x.spec.js
  /\.(?:test|spec)\.[A-Za-z0-9]+\.snap$/, // Jest snapshots next to the test
  /^test_[^/]+\.py$/, // pytest
  /_test\.(?:py|go|rb|exs|dart|rs|cc|cpp|c)$/, // pytest, Go, Minitest, ExUnit, Dart, Rust, C/C++
  /_spec\.rb$/, // RSpec
  /^conftest\.py$/, // pytest fixtures
  /^[A-Z][A-Za-z0-9]*(?:Test|Tests|Spec|IT)\.(?:java|kt|kts|scala|groovy|cs|swift|php)$/, // JUnit, xUnit, XCTest, PHPUnit
];

/**
 * True when `path` is a test file by path alone: inside a folder named as in {@link TEST_DIRS}
 * (case-sensitive), or with a test file name such as `x.test.ts`, `test_x.py`, `x_test.go`,
 * `x_spec.rb` or `FooTest.java`. Look-alikes such as `latest.ts`, `contest.py`, `attestation/`
 * and `testing-utils.ts` are not tests.
 */
export function isTestPath(path: string): boolean {
  const parts = path.split('/');
  const name = parts.at(-1) ?? '';
  if (parts.slice(0, -1).some((dir) => TEST_DIRS.has(dir))) return true;
  return TEST_FILE_PATTERNS.some((pattern) => pattern.test(name));
}

/**
 * Splits a git unified diff (see `src/tasks/diff.ts`) into test and source halves. Reports every
 * file that blocks the split, or the single reason the diff as a whole is unusable.
 */
export function splitDiff(diff: string, options: SplitOptions = {}): SplitResult {
  const isTest = options.isTest ?? isTestPath;
  const parsed = parseDiffFiles(diff);
  if (!parsed.ok) return { ok: false, issues: [parsed.issue] };
  if (parsed.value.length === 0) return reject('empty-diff', 'the diff changes no files');
  const tests: ParsedFile[] = [];
  const sources: ParsedFile[] = [];
  const issues: SplitIssue[] = [];
  for (const file of parsed.value) {
    const side = sideOf(file, isTest);
    if (side === 'mixed') {
      issues.push({ code: 'mixed-rename', path: displayPath(file), message: 'file moves between a test path and a source path' });
    } else (side === 'test' ? tests : sources).push(file);
  }
  const reversed: string[] = [];
  for (const file of sources) {
    const patch = reverseFilePatch(file);
    if (patch === null) {
      const why = file.binary ? 'binary files' : 'copies';
      issues.push({ code: 'irreversible-source', path: displayPath(file), message: `source half cannot be undone: ${why} are not supported` });
    } else reversed.push(patch);
  }
  if (!tests.some(addsTestContent)) {
    issues.push({ code: 'no-tests', message: 'the diff adds or changes no test content to check against' });
  } else if (sources.length === 0 && issues.length === 0) {
    issues.push({ code: 'only-tests', message: 'the diff changes only tests, so there is nothing for the agent to do' });
  }
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    value: {
      testFiles: tests.map(toFilePatch),
      sourceFiles: sources.map(toFilePatch),
      testPatch: tests.map((file) => file.text).join(''),
      sourcePatch: sources.map((file) => file.text).join(''),
      startStatePatch: reversed.join(''),
    },
  };
}

function reject(code: SplitIssueCode, message: string): SplitResult {
  return { ok: false, issues: [{ code, message }] };
}

function sideOf(file: FilePatch, isTest: (path: string) => boolean): 'test' | 'source' | 'mixed' {
  const sides = [file.oldPath, file.newPath].filter((path) => path !== null).map(isTest);
  if (sides.every(Boolean)) return 'test';
  return sides.some(Boolean) ? 'mixed' : 'source';
}

/** A test file counts as something to check against when it gains lines or binary content. */
function addsTestContent(file: FilePatch): boolean {
  return file.status !== 'deleted' && (file.additions > 0 || file.binary);
}

function displayPath(file: FilePatch): string {
  return file.newPath ?? file.oldPath ?? '';
}
