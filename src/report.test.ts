import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_TASK_ROWS, MAX_TEXT_LENGTH, escapeText, renderReport } from './report.ts';
import type { Report, ReportInput, ReportIssue, TaskComparison } from './report.ts';
import type { RunMetrics } from './metrics.ts';

const snapshots = join(import.meta.dirname, '../test/fixtures/report');

/** Compares with `test/fixtures/report/<name>.md`; `UPDATE_SNAPSHOTS=1` rewrites the file instead. */
function matchSnapshot(markdown: string, name: string): void {
  const path = join(snapshots, `${name}.md`);
  if (process.env['UPDATE_SNAPSHOTS'] === '1') writeFileSync(path, markdown);
  assert.equal(markdown, readFileSync(path, 'utf8'));
}

interface RunShape {
  readonly cost?: number | null;
  readonly tokens?: number;
  readonly wallMs?: number | null;
  readonly tools?: number;
  readonly outOfScope?: readonly string[] | null;
  readonly deletedFiles?: readonly string[];
  readonly deletedCases?: number;
}

/** A run; numbers vary with `i` so means have spread. */
function run(pass: boolean, i = 0, shape: RunShape = {}): RunMetrics {
  const outOfScope = shape.outOfScope === undefined ? [] : shape.outOfScope;
  return {
    pass,
    checkExit: pass ? 0 : 1,
    agentCompleted: true,
    agentError: false,
    tokens: { input: 1000 + 10 * i, output: shape.tokens ?? 500 + 7 * i, cacheRead: 2000, cacheCreation: 0 },
    costUsd: shape.cost === undefined ? 0.05 + 0.001 * i : shape.cost,
    wallTimeMs: shape.wallMs === undefined ? 30_000 + 500 * i : shape.wallMs,
    wallTimeSource: 'runner',
    toolCalls: shape.tools ?? 8 + (i % 3),
    toolErrors: 0,
    toolCounts: [],
    skills: [],
    filesChanged: ['src/a.ts'],
    linesAdded: 3,
    linesDeleted: 1,
    scopeChecked: outOfScope !== null,
    outOfScope: outOfScope ?? [],
    testsDeleted: { files: shape.deletedFiles ?? [], cases: shape.deletedCases ?? 0 },
  };
}

/** `runs` runs of which the first `passes` pass. */
function runs(passes: number, total: number, shape: RunShape = {}): RunMetrics[] {
  return Array.from({ length: total }, (_, i) => run(i < passes, i, shape));
}

function task(id: string, base: RunMetrics[], head: RunMetrics[], title = `Task ${id}`): TaskComparison {
  return { id, title, base, head };
}

/** Three tasks of 10 runs per side with the given passes per task. */
function suite(basePasses: [number, number, number], headPasses: [number, number, number], headShape: RunShape = {}): ReportInput {
  return {
    tasks: ['fix-login', 'add-retry', 'docs-typo'].map((id, k) => task(id, runs(basePasses[k] ?? 0, 10), runs(headPasses[k] ?? 0, 10, headShape))),
    baseLabel: 'main',
    headLabel: 'skill-update',
  };
}

function report(input: ReportInput, options = {}): Report {
  const result = renderReport(input, { iterations: 2000, ...options });
  assert.ok(result.ok, `expected a report: ${result.ok ? '' : JSON.stringify(result.issues)}`);
  return result.value;
}

function issues(input: ReportInput, options = {}): ReportIssue[] {
  const result = renderReport(input, options);
  assert.equal(result.ok, false, 'expected the report to be refused');
  return result.ok ? [] : [...result.issues];
}

test('improved: a significant rise in pass rate', () => {
  const r = report(suite([4, 5, 3], [9, 10, 8], { tokens: 300, deletedFiles: ['test/a.test.ts'], deletedCases: 2 }));
  assert.equal(r.verdict, 'improved');
  assert.deepEqual([r.base, r.head], [{ passes: 12, runs: 30 }, { passes: 27, runs: 30 }]);
  assert.ok(r.passRateDiff !== null && r.passRateDiff.lower > 0);
  assert.ok(r.test.pValue < 0.05 && !r.test.smallSample);
  matchSnapshot(r.markdown, 'improved');
});

test('regressed: a significant fall in pass rate', () => {
  const r = report(suite([9, 10, 8], [4, 5, 3], { cost: 0.09, outOfScope: ['package.json'] }));
  assert.equal(r.verdict, 'regressed');
  assert.ok(r.passRateDiff !== null && r.passRateDiff.upper < 0);
  matchSnapshot(r.markdown, 'regressed');
});

test('no significant change: rates close together', () => {
  const r = report(suite([7, 6, 7], [7, 7, 7]));
  assert.equal(r.verdict, 'no-significant-change');
  assert.ok(r.test.pValue > 0.05);
  matchSnapshot(r.markdown, 'no-change');
});

test('no significant change: a big difference from too few runs is not a verdict', () => {
  const r = report({ tasks: [task('fix-login', runs(3, 3), runs(0, 3))] });
  assert.equal(r.test.smallSample, true);
  assert.equal(r.verdict, 'no-significant-change');
  matchSnapshot(r.markdown, 'small-sample');
});

test('no significant change: one run per side has no interval', () => {
  const r = report({ tasks: [task('fix-login', [run(true)], [run(false)])] });
  assert.equal(r.passRateDiff, null);
  assert.equal(r.verdict, 'no-significant-change');
  assert.match(r.markdown, /Too few runs for an interval \(1 base, 1 PR; at least 2 each\)/);
  assert.match(r.markdown, /\| Pass rate \| 1\/1 \(100%\) \| 0\/1 \(0%\) \| n\/a \|/);
  assert.match(r.markdown, /\| Cost per run \| \$0\.050 \| \$0\.050 \| n\/a \|/);
});

test('every run passing on both sides is no change with p = 1', () => {
  const r = report(suite([10, 10, 10], [10, 10, 10]));
  assert.equal(r.verdict, 'no-significant-change');
  assert.equal(r.test.pValue, 1);
  assert.match(r.markdown, /\*\*Verdict: no significant change\.\*\* Pass rate 100% → 100% \(0 pp, p = 1\.000\)\.\n/);
});

test('a significant z-test alone is not a verdict when the interval reaches 0', () => {
  // 3/13 → 8/13: z-test p ≈ 0.047 without the small-sample flag, but the interval starts at 0.
  const up = report({ tasks: [task('fix-login', runs(3, 13), runs(8, 13))] });
  assert.ok(up.test.pValue < 0.05 && !up.test.smallSample);
  assert.ok(up.passRateDiff !== null && up.passRateDiff.lower <= 0);
  assert.equal(up.verdict, 'no-significant-change');
  assert.match(up.markdown, /Pass rate 23% → 62% \(\+38 pp, p = 0\.047\), but the interval of the difference includes 0\./);
  const down = report({ tasks: [task('fix-login', runs(8, 13), runs(3, 13))] });
  assert.ok(down.passRateDiff !== null && down.passRateDiff.upper >= 0);
  assert.equal(down.verdict, 'no-significant-change');
});

test('the same input and seed give the same Markdown; another seed may not', () => {
  const input = suite([4, 5, 3], [9, 10, 8]);
  assert.equal(report(input, { seed: 7 }).markdown, report(input, { seed: 7 }).markdown);
  assert.match(report(input, { seed: 7 }).markdown, /2,000 resamples, seed 7/);
});

test('cost and wall time leave out runs without them; scope is n/a when never checked', () => {
  const input: ReportInput = {
    tasks: [task('fix-login', runs(5, 6, { cost: null, wallMs: null, outOfScope: null }), [...runs(3, 4, { outOfScope: null }), run(true, 0, { cost: null, outOfScope: null })])],
  };
  const md = report(input).markdown;
  assert.match(md, /\| Cost per run \| n\/a \| \$0\.052 \| n\/a \|/);
  assert.match(md, /\| Wall time per run \| n\/a \| 30\.6 s \| n\/a \|/);
  assert.match(md, /\| Runs editing out of scope \| n\/a \| n\/a \| \|/);
});

test('untrusted task text and labels cannot break the table or inject Markdown', () => {
  const hostile = 'x | y\n## Heading <img src=x onerror=alert(1)> [link](https://evil.example) @owner #12 GH-3 www.evil.example `code` \u202eevil';
  const input: ReportInput = {
    tasks: [task('a|b', runs(1, 2), runs(1, 2), hostile)],
    baseLabel: '<b>main</b>',
    headLabel: '@team | x',
  };
  const md = report(input).markdown;
  const row = md.split('\n').find((line) => line.startsWith('| a'));
  assert.ok(row !== undefined);
  // Exactly the 5 delimiters of a 4-column row: every pipe in the text is escaped.
  assert.equal(row.replace(/\\\|/g, '').split('|').length - 1, 5);
  assert.doesNotMatch(md, /<img|<b>|\]\(|https:\/\/|@owner|@team|#12|GH-3|www\.evil|\u202e|\n## Heading/);
  assert.match(md, /\| Metric \| &lt;b&gt;main&lt;\/b&gt; \| @&#8203;team \\\| x \| Difference \|/);
});

test('escapeText flattens, escapes and cuts', () => {
  assert.equal(escapeText('  a\r\n\tb  '), 'a b');
  assert.equal(escapeText('*bold* _i_ ~s~ $x$ !x \\'), '\\*bold\\* \\_i\\_ \\~s\\~ \\$x\\$ \\!x \\\\');
  assert.equal(escapeText('a & b'), 'a &amp; b');
  assert.equal(escapeText(''), '(empty)');
  assert.equal(escapeText('\u200b\u2066'), '(empty)');
  const long = escapeText('é'.repeat(MAX_TEXT_LENGTH + 5));
  assert.equal(long, `${'é'.repeat(MAX_TEXT_LENGTH - 1)}…`);
  assert.equal(escapeText('😀'.repeat(10), 4), '😀😀😀…');
  assert.equal(escapeText('ab', 1), '…');
  for (const max of [0, -5, 1.5, Number.NaN]) assert.throws(() => escapeText('hello', max), RangeError, String(max));
});

test('per-task details stop at MAX_TASK_ROWS and say how many are left out', () => {
  const tasks = Array.from({ length: MAX_TASK_ROWS + 3 }, (_, i) => task(`t${i}`, runs(1, 2), runs(2, 2)));
  const md = report({ tasks }, { iterations: 200 }).markdown;
  assert.match(md, new RegExp(`Per-task results \\(${MAX_TASK_ROWS + 3} tasks\\)`));
  assert.match(md, /\n3 more not shown\.\n/);
  assert.ok(md.includes(`| t${MAX_TASK_ROWS - 1}: `));
  assert.ok(!md.includes(`| t${MAX_TASK_ROWS}: `));
});

test('a task run on one side only shows n/a as its change', () => {
  const md = report({ tasks: [task('both', runs(1, 2), runs(2, 2)), task('new-task', [], runs(2, 2))] }).markdown;
  assert.match(md, /\| new-task: Task new-task \| 0\/0 \| 2\/2 \| n\/a \|/);
  assert.match(md, /Per-task results \(2 tasks\)/);
});

test('each task counts with as many runs on both sides, so the task mix cannot make a verdict', () => {
  // Every task behaves the same with both configs; the PR side only ran the easy task less often.
  const fewer = report({ tasks: [task('easy', runs(20, 20), runs(4, 4)), task('hard', runs(0, 20), runs(0, 20))] });
  assert.equal(fewer.verdict, 'no-significant-change');
  assert.deepEqual([fewer.base, fewer.head], [{ passes: 4, runs: 24 }, { passes: 4, runs: 24 }]);
  assert.equal(fewer.leftOutRuns, 16);
  assert.match(fewer.markdown, /\n16 runs were left out so that each task has as many runs with both configs\.\n/);
  assert.match(fewer.markdown, /\| easy: Task easy \| 20\/20 \| 4\/4 \| 0 pp \|/);
  // A task run with one config only is left out of the comparison and named in the count.
  const oneSided = report({ tasks: [task('easy', runs(20, 20), []), task('hard', runs(0, 5), runs(0, 20))] });
  assert.equal(oneSided.verdict, 'no-significant-change');
  assert.equal(oneSided.leftOutRuns, 35);
  assert.match(oneSided.markdown, /35 runs were left out so that each task has as many runs with both configs \(1 task was run with one config only\)\./);
  // Balanced input says nothing about left-out runs.
  const even = report(suite([9, 10, 8], [4, 5, 3]));
  assert.equal(even.leftOutRuns, 0);
  assert.doesNotMatch(even.markdown, /left out/);
});

test('refuses a report when no task has runs with both configs', () => {
  assert.deepEqual(issues({ tasks: [task('a', runs(1, 2), []), task('b', [], runs(1, 2))] }), [
    { code: 'empty-sample', message: 'no task has runs with both configs' },
  ]);
});

test('the method line keeps a fractional confidence level', () => {
  const md = report(suite([9, 10, 8], [4, 5, 3]), { confidence: 0.975 }).markdown;
  assert.match(md, /with 97\.5% percentile bootstrap intervals/);
  assert.match(md, /p below 0\.025\./);
});

test('refuses reports without tasks, with duplicate ids or with an empty side', () => {
  assert.deepEqual(issues({ tasks: [] }).map((i) => i.code), ['no-tasks']);
  assert.deepEqual(issues({ tasks: [task('a', runs(1, 2), runs(1, 2)), task('a', runs(1, 2), runs(1, 2))] }), [
    { code: 'duplicate-task', message: 'task 2 repeats an earlier task id' },
  ]);
  assert.deepEqual(issues({ tasks: [task('a', [], runs(1, 2))] }).map((i) => i.code), ['empty-sample']);
  assert.deepEqual(issues({ tasks: [task('a', [], [])] }).map((i) => i.code), ['empty-sample', 'empty-sample']);
});

test('refuses invalid bootstrap options, also with too few runs for an interval', () => {
  const two = { tasks: [task('a', runs(1, 2), runs(1, 2))] };
  assert.deepEqual(issues(two, { confidence: 1 }).map((i) => i.code), ['invalid-option']);
  assert.deepEqual(issues(two, { iterations: 0, seed: -1 }).map((i) => i.code), ['invalid-option', 'invalid-option']);
  assert.deepEqual(issues({ tasks: [task('a', [run(true)], [run(true)])] }, { seed: 1.5 }).map((i) => i.code), ['invalid-option']);
  assert.deepEqual(issues({ tasks: [task('a', runs(30, 60), runs(30, 60))] }, { iterations: 1_000_000 }).map((i) => i.code), ['too-much-work']);
});
