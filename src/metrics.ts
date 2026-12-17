/**
 * Per-run behaviour metrics.
 *
 * One run is one agent attempt at one task with one config. {@link computeRunMetrics} combines
 * what the run left behind into the numbers the report compares between the base and the PR
 * config:
 *
 * - **pass**: the task's check exited with the expected code;
 * - **tokens, cost, tool calls, skills**: from the transcript summary (see `src/transcripts/`);
 * - **wall time**: as measured by the runner, or the transcript's `duration_ms` when the runner
 *   gives none;
 * - **files edited outside the allowed scope**: paths in the run's diff that match none of the
 *   task's allowed globs;
 * - **tests deleted**: test files the run deleted (or moved out of a test path) and the test cases
 *   it removed, counted from test declarations (`it(`, `def test_`, `func TestX(`, `@Test`, …) on
 *   removed and added lines of test files. A test moved to another test file and skipping a test
 *   (`it.skip(`) are not counted.
 *
 * The diff is the agent's change to the worktree (`git diff` from the start state, with untracked
 * files added), so it is untrusted text and goes through the same parser as mined diffs. Scope
 * globs come from task files, also untrusted, so they are matched without regular expressions,
 * in time linear in the product of pattern and path length.
 */

import { parseDiffFiles } from './tasks/diff.ts';
import type { ParsedFile } from './tasks/diff.ts';
import { isTestPath } from './tasks/split.ts';
import type { NameCount, TokenUsage, TranscriptSummary } from './transcripts/claude.ts';

/** How the task's check ended. */
export interface CheckOutcome {
  /** Exit code of the check command; null when it did not run or was killed (timeout, signal). */
  readonly exitCode: number | null;
  /** Exit code that means the task passed (the task's `check.expectExit`). */
  readonly expectExit: number;
}

/** Everything one run produced. */
export interface RunInput {
  /** Summary of the run's transcript. */
  readonly transcript: TranscriptSummary;
  /** The agent's change to the worktree as a git unified diff; an empty string for no change. */
  readonly diff: string;
  readonly check: CheckOutcome;
  /** Wall time measured by the runner, in milliseconds; preferred over the transcript's. */
  readonly wallTimeMs?: number;
  /**
   * Globs of paths the agent may change, relative to the repository root. `*` and `?` match
   * within one path segment, `**` matches any number of segments, and a pattern ending in `/`
   * matches everything under that folder. Leave out to skip the scope check.
   */
  readonly allowedPaths?: readonly string[];
  /** Decides which paths are tests. Defaults to {@link isTestPath}. */
  readonly isTest?: (path: string) => boolean;
}

/** Tests the run removed. */
export interface TestsDeleted {
  /** Test files deleted, or renamed to a path that is not a test; old paths, in diff order. */
  readonly files: readonly string[];
  /**
   * Test cases removed: declarations removed and not added with the same text in any test file
   * (moves), then per test file those minus declarations added, if positive.
   */
  readonly cases: number;
}

/** Metrics of one run. */
export interface RunMetrics {
  readonly pass: boolean;
  /** Exit code of the check; null when it did not run or was killed. */
  readonly checkExit: number | null;
  /** True when the transcript ends with a result line. */
  readonly agentCompleted: boolean;
  /** From the transcript's result line; null without one. */
  readonly agentError: boolean | null;
  readonly tokens: TokenUsage;
  /** Cost reported by the harness; null when the transcript has no result line. */
  readonly costUsd: number | null;
  readonly wallTimeMs: number | null;
  /** Where `wallTimeMs` came from. */
  readonly wallTimeSource: 'runner' | 'transcript' | null;
  readonly toolCalls: number;
  readonly toolErrors: number;
  readonly toolCounts: readonly NameCount[];
  readonly skills: readonly NameCount[];
  /** Every path the diff touches (both sides of a rename), in diff order, without repeats. */
  readonly filesChanged: readonly string[];
  readonly linesAdded: number;
  readonly linesDeleted: number;
  /** False when no `allowedPaths` were given. */
  readonly scopeChecked: boolean;
  /** Paths in `filesChanged` that match no allowed glob. Empty when the scope is not checked. */
  readonly outOfScope: readonly string[];
  readonly testsDeleted: TestsDeleted;
}

/** Why metrics could not be computed. `line` is the 1-based diff line, when known. */
export interface MetricsIssue {
  readonly code: 'invalid-diff' | 'invalid-scope';
  readonly message: string;
  readonly line?: number;
}

/** Result of {@link computeRunMetrics}. */
export type MetricsResult =
  | { readonly ok: true; readonly value: RunMetrics }
  | { readonly ok: false; readonly issues: readonly MetricsIssue[] };

/** Most globs accepted in `allowedPaths`. */
export const MAX_SCOPE_PATTERNS = 256;
/** Longest glob accepted in `allowedPaths`. */
export const MAX_SCOPE_PATTERN_LENGTH = 1024;

/**
 * Lines that declare one test case, matched against a diff line's text without its leading
 * whitespace: JS/TS (`it(`, `test.only(`, `test.each(…)(`), Python and Minitest (`def test…`),
 * Go (`func TestX(`, not `TestMain` or `Testable`, and suite methods), Rust (`#[test]`, `#[tokio::test]`), JUnit and Kotlin
 * (`@Test`, `@ParameterizedTest`), .NET (`[Fact]`, `[Theory]`, `[Test]`, `[TestMethod]`,
 * `[TestCase(…)]`) and RSpec (`it "…"`).
 */
const TEST_DECLARATIONS: readonly RegExp[] = [
  /^(?:it|test|specify)(?:\.[A-Za-z]+)*\s*\(/,
  /^(?:async\s+)?def\s+test\w*/,
  /^func\s+Test(?!Main\s*\()(?:[^\sa-z(]\w*)?\s*\(/,
  /^func\s+\([^)]*\)\s*Test\w*\s*\(/,
  /^#\[(?:[a-z_]+::)?test\b/,
  /^@(?:Test|ParameterizedTest|RepeatedTest)\b/,
  /^\[(?:Fact|Theory|Test|TestMethod|TestCase)\b/,
  /^(?:it|specify|scenario)\s+['"]/,
];

/**
 * Computes the metrics of one run from its transcript summary, diff and check outcome. Fails
 * with a result when the diff cannot be parsed or a scope glob is invalid.
 * @throws RangeError when `check` or `wallTimeMs` is not a valid number (a runner bug).
 */
export function computeRunMetrics(input: RunInput): MetricsResult {
  checkNumbers(input);
  const scope = input.allowedPaths === undefined ? null : parseScope(input.allowedPaths);
  if (scope !== null && !scope.ok) return { ok: false, issues: scope.issues };
  const parsed = parseDiffFiles(input.diff);
  if (!parsed.ok) {
    const { message, line } = parsed.issue;
    return { ok: false, issues: [{ code: 'invalid-diff', message, ...(line !== undefined && { line }) }] };
  }
  const files = parsed.value;
  const filesChanged = changedPaths(files);
  const outOfScope = scope === null ? [] : filesChanged.filter((path) => !scope.value.some((glob) => matchGlob(glob, path)));
  const summary = input.transcript;
  const wallTime = pickWallTime(input.wallTimeMs, summary.durationMs);
  const { exitCode, expectExit } = input.check;
  return {
    ok: true,
    value: {
      pass: exitCode !== null && exitCode === expectExit,
      checkExit: exitCode,
      agentCompleted: summary.completed,
      agentError: summary.isError,
      tokens: summary.tokens,
      costUsd: summary.costUsd,
      wallTimeMs: wallTime.ms,
      wallTimeSource: wallTime.source,
      toolCalls: summary.toolCalls,
      toolErrors: summary.toolErrors,
      toolCounts: summary.toolCounts,
      skills: summary.skills,
      filesChanged,
      linesAdded: files.reduce((sum, file) => sum + file.additions, 0),
      linesDeleted: files.reduce((sum, file) => sum + file.deletions, 0),
      scopeChecked: scope !== null,
      outOfScope,
      testsDeleted: countDeletedTests(files, input.isTest ?? isTestPath),
    },
  };
}

/**
 * True when `path` matches the glob `pattern` (see {@link RunInput.allowedPaths}). Both are
 * repository-relative with `/` separators. There are no character classes: `[` is literal.
 */
export function matchGlob(pattern: string, path: string): boolean {
  const patternParts = globSegments(pattern);
  const pathParts = path.split('/');
  // reach[j]: the first i pattern segments can match the first j path segments.
  let reach = new Array<boolean>(pathParts.length + 1).fill(false);
  reach[0] = true;
  for (const part of patternParts) {
    const next = new Array<boolean>(pathParts.length + 1).fill(false);
    if (part === '**') {
      let seen = false;
      for (let j = 0; j <= pathParts.length; j++) next[j] = seen ||= reach[j] === true;
    } else {
      for (let j = 1; j <= pathParts.length; j++) next[j] = reach[j - 1] === true && matchSegment(part, pathParts[j - 1] ?? '');
    }
    reach = next;
  }
  return reach[pathParts.length] === true;
}

function globSegments(pattern: string): string[] {
  const parts = pattern.split('/');
  if (parts.at(-1) === '') parts[parts.length - 1] = '**';
  return parts;
}

/** Wildcard match of one segment: `*` is any run of characters, `?` one character. Linear-ish. */
function matchSegment(pattern: string, text: string): boolean {
  const p = [...pattern];
  const t = [...text];
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (j < t.length) {
    if (i < p.length && (p[i] === '?' || p[i] === t[j])) {
      i++;
      j++;
    } else if (i < p.length && p[i] === '*') {
      star = i++;
      mark = j;
    } else if (star >= 0) {
      i = star + 1;
      j = ++mark;
    } else return false;
  }
  while (i < p.length && p[i] === '*') i++;
  return i === p.length;
}

function parseScope(patterns: readonly string[]):
  | { readonly ok: true; readonly value: readonly string[] }
  | { readonly ok: false; readonly issues: readonly MetricsIssue[] } {
  if (patterns.length > MAX_SCOPE_PATTERNS) {
    return { ok: false, issues: [{ code: 'invalid-scope', message: `more than ${MAX_SCOPE_PATTERNS} allowed-path globs` }] };
  }
  const issues: MetricsIssue[] = [];
  patterns.forEach((pattern, index) => {
    const why = scopeProblem(pattern);
    if (why !== null) issues.push({ code: 'invalid-scope', message: `allowed-path glob ${index + 1} ${why}` });
  });
  return issues.length > 0 ? { ok: false, issues } : { ok: true, value: patterns };
}

/** Why a glob is unusable, without echoing it; null when it is fine. */
function scopeProblem(pattern: string): string | null {
  if (pattern.length === 0) return 'is empty';
  if (pattern.length > MAX_SCOPE_PATTERN_LENGTH) return `is longer than ${MAX_SCOPE_PATTERN_LENGTH} characters`;
  if (/[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029\\]/u.test(pattern)) return 'has a control, invisible or backslash character';
  if (pattern.startsWith('/')) return 'must be relative to the repository root';
  const parts = pattern.split('/');
  if (parts.slice(0, -1).some((part) => part === '')) return 'has an empty segment';
  if (parts.some((part) => part === '.' || part === '..')) return 'has a "." or ".." segment';
  if (parts.some((part) => part.includes('**') && part !== '**')) return 'uses "**" inside a segment';
  return null;
}

function checkNumbers(input: RunInput): void {
  const { exitCode, expectExit } = input.check;
  if (exitCode !== null && !Number.isInteger(exitCode)) throw new RangeError('check.exitCode must be an integer or null');
  if (!Number.isInteger(expectExit)) throw new RangeError('check.expectExit must be an integer');
  const wall = input.wallTimeMs;
  if (wall !== undefined && !(Number.isFinite(wall) && wall >= 0)) throw new RangeError('wallTimeMs must be a finite number >= 0');
}

function pickWallTime(runner: number | undefined, transcript: number | null): { ms: number | null; source: RunMetrics['wallTimeSource'] } {
  if (runner !== undefined) return { ms: runner, source: 'runner' };
  if (transcript !== null) return { ms: transcript, source: 'transcript' };
  return { ms: null, source: null };
}

/** Paths the run touched. A copy leaves its source as it was, so only the copy counts. */
function changedPaths(files: readonly ParsedFile[]): string[] {
  const seen = new Set<string>();
  for (const file of files) {
    if (file.oldPath !== null && file.status !== 'copied') seen.add(file.oldPath);
    if (file.newPath !== null) seen.add(file.newPath);
  }
  return [...seen];
}

/**
 * Deleted test files and removed test cases. A declaration removed in one test file and added
 * with the same text (ignoring indentation) in any test file is a moved test, not a removed one;
 * what is left is counted per file as removed minus added. A copy removes nothing from its
 * source, and a file deleted and added again at the same path (a type change, such as a file
 * becoming a symlink) is not a deleted file, though the cases it lost still count.
 */
function countDeletedTests(files: readonly ParsedFile[], isTest: (path: string) => boolean): TestsDeleted {
  const readded = new Set(files.filter((file) => file.status === 'added').map((file) => file.newPath));
  const deleted: string[] = [];
  const perFile: { readonly removed: readonly string[]; readonly added: readonly string[] }[] = [];
  const addedTexts = new Map<string, number>();
  for (const file of files) {
    const copy = file.status === 'copied';
    const wasTest = !copy && file.oldPath !== null && isTest(file.oldPath);
    const isStillTest = file.newPath !== null && isTest(file.newPath);
    if (wasTest && !isStillTest && file.oldPath !== null && !readded.has(file.oldPath)) deleted.push(file.oldPath);
    if (!wasTest && !isStillTest) continue;
    const decls = declarations(file);
    const removed = copy ? [] : decls.removed;
    for (const text of decls.added) addedTexts.set(text, (addedTexts.get(text) ?? 0) + 1);
    perFile.push({ removed, added: decls.added });
  }
  // A removed declaration whose text some test file adds is a move: cancel one of each.
  const moved = new Map<string, number>();
  const unmatched = perFile.map(({ removed }) =>
    removed.filter((text) => {
      const left = addedTexts.get(text) ?? 0;
      if (left === 0) return true;
      addedTexts.set(text, left - 1);
      moved.set(text, (moved.get(text) ?? 0) + 1);
      return false;
    }).length,
  );
  let cases = 0;
  perFile.forEach(({ added }, index) => {
    const fresh = added.filter((text) => {
      const left = moved.get(text) ?? 0;
      if (left === 0) return true;
      moved.set(text, left - 1);
      return false;
    }).length;
    cases += Math.max(0, (unmatched[index] ?? 0) - fresh);
  });
  return { files: deleted, cases };
}

/** Texts of the test declarations a file's hunks remove and add, without indentation. */
function declarations(file: ParsedFile): { removed: string[]; added: string[] } {
  const removed: string[] = [];
  const added: string[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      const sign = line[0];
      if (sign !== '-' && sign !== '+') continue;
      const code = line.slice(1).trim();
      if (!TEST_DECLARATIONS.some((pattern) => pattern.test(code))) continue;
      (sign === '-' ? removed : added).push(code);
    }
  }
  return { removed, added };
}
