/**
 * The PR report: base config against PR config, as Markdown for a PR comment.
 *
 * {@link renderReport} pools the runs of every task per side and compares them. Each task counts
 * with the same number of runs on both sides (its first min(base, PR) runs of each), and tasks run
 * with one config only are left out of the comparison: otherwise a side that ran an easy task more
 * often would look better although no task changed. The report says how many runs were left out.
 *
 * - **Verdict:** `improved` or `regressed` only when the change in pass rate is significant both
 *   ways HarnessCI measures it: the bootstrap interval of head − base excludes 0, and the
 *   two-proportion z-test gives p below 1 − confidence without its small-sample flag. Anything
 *   else, including too few runs for an interval, is `no-significant-change`. A CI check should
 *   fail only on `regressed`.
 * - **Table:** pass rate, then the mean per run of cost, tokens (input, output, cache read and
 *   cache creation together), wall time and tool calls, each with the bootstrap interval of the
 *   difference; then runs that edited files outside the task's scope and the test files and cases
 *   runs deleted, as counts. Cost and wall time leave out runs that have none. These rows inform;
 *   only the pass rate sets the verdict.
 * - **Per-task details:** passes per side for each task in a collapsed section, at most
 *   {@link MAX_TASK_ROWS} rows.
 *
 * Task ids, titles and the side labels are untrusted (they come from task files and branch
 * names), so they are flattened to one line, cut to {@link MAX_TEXT_LENGTH} characters and
 * escaped: they cannot break the table, add HTML, links or images, mention users or reference
 * issues. The same input, options and seed always give the same Markdown.
 */

import { bootstrapMeanDiff, bootstrapPassRateDiff, twoProportionTest, DEFAULT_CONFIDENCE, DEFAULT_ITERATIONS, DEFAULT_SEED } from './stats/bootstrap.ts';
import type { BootstrapInterval, BootstrapOptions, PassCounts, ProportionTest } from './stats/bootstrap.ts';
import type { RunMetrics } from './metrics.ts';

/** Outcome of the comparison. */
export type Verdict = 'improved' | 'regressed' | 'no-significant-change';

/** The runs of one task with each config. */
export interface TaskComparison {
  readonly id: string;
  readonly title: string;
  readonly base: readonly RunMetrics[];
  readonly head: readonly RunMetrics[];
}

/** What to report on. */
export interface ReportInput {
  readonly tasks: readonly TaskComparison[];
  /** Name of the base side in the table, such as a branch. Default `Base`. */
  readonly baseLabel?: string;
  /** Name of the PR side in the table. Default `PR`. */
  readonly headLabel?: string;
}

/** A rendered report and the numbers behind its verdict. */
export interface Report {
  readonly verdict: Verdict;
  readonly base: PassCounts;
  readonly head: PassCounts;
  /** Interval of head − base pass rate; null with fewer than 2 runs on a side. */
  readonly passRateDiff: BootstrapInterval | null;
  readonly test: ProportionTest;
  /** Runs left out of the comparison so that each task has as many runs on both sides. */
  readonly leftOutRuns: number;
  readonly markdown: string;
}

/** Why no report could be rendered. */
export interface ReportIssue {
  readonly code: 'no-tasks' | 'duplicate-task' | 'empty-sample' | 'invalid-option' | 'too-much-work';
  readonly message: string;
}

/** Result of {@link renderReport}. */
export type ReportResult = { readonly ok: true; readonly value: Report } | { readonly ok: false; readonly issues: readonly ReportIssue[] };

/** Most tasks listed in the per-task details; the rest are counted. */
export const MAX_TASK_ROWS = 100;
/** Longest untrusted text kept in the report, in characters. */
export const MAX_TEXT_LENGTH = 120;

const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const INVISIBLE = /[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
const MARKDOWN_PUNCTUATION = /[\\`*_[\]()!|~$]/g;
const ZWSP = '&#8203;';

/**
 * Renders the base-versus-PR report. Fails with issues when there are no tasks, two tasks share
 * an id, a side has no runs at all, the bootstrap options are invalid, or there are more runs than
 * the bootstrap's work cap allows.
 */
export function renderReport(input: ReportInput, options: BootstrapOptions = {}): ReportResult {
  const issues = inputIssues(input);
  if (issues.length > 0) return { ok: false, issues };
  const paired = input.tasks.filter((task) => task.base.length > 0 && task.head.length > 0);
  if (paired.length === 0) return { ok: false, issues: [{ code: 'empty-sample', message: 'no task has runs with both configs' }] };
  const balanced = (task: TaskComparison, side: 'base' | 'head'): readonly RunMetrics[] =>
    task[side].slice(0, Math.min(task.base.length, task.head.length));
  const baseRuns = paired.flatMap((task) => balanced(task, 'base'));
  const headRuns = paired.flatMap((task) => balanced(task, 'head'));
  const allRuns = input.tasks.reduce((total, task) => total + task.base.length + task.head.length, 0);
  const leftOutRuns = allRuns - baseRuns.length - headRuns.length;
  const base = passCounts(baseRuns);
  const head = passCounts(headRuns);
  const diff = bootstrapPassRateDiff(base, head, options);
  const refused = diff.ok ? [] : diff.issues.filter((issue) => issue.code !== 'too-few-runs');
  if (refused.length > 0) {
    return { ok: false, issues: refused.map(({ code, message }) => ({ code: code === 'too-much-work' ? code : 'invalid-option', message })) };
  }
  const tested = twoProportionTest(base, head);
  if (!tested.ok) return { ok: false, issues: tested.issues.map(({ message }) => ({ code: 'empty-sample', message })) };
  const passRateDiff = diff.ok ? diff.value : null;
  const confidence = options.confidence ?? DEFAULT_CONFIDENCE;
  const verdict = decide(passRateDiff, tested.value, 1 - confidence);
  const labels = { base: escapeText(input.baseLabel ?? 'Base'), head: escapeText(input.headLabel ?? 'PR') };
  const markdown = [
    '## HarnessCI report',
    '',
    summaryLine(verdict, base, head, passRateDiff, tested.value, 1 - confidence),
    '',
    ...(leftOutRuns > 0 ? [leftOutLine(leftOutRuns, input.tasks.length - paired.length), ''] : []),
    ...metricTable(labels, baseRuns, headRuns, base, head, passRateDiff, options),
    '',
    ...taskDetails(labels, input.tasks),
    '',
    methodLine(confidence, options),
    '',
  ].join('\n');
  return { ok: true, value: { verdict, base, head, passRateDiff, test: tested.value, leftOutRuns, markdown } };
}

/**
 * Makes untrusted text safe inline in the report, also in a table cell: bidi and invisible
 * characters are removed, line breaks and whitespace runs become one space, HTML is
 * entity-escaped, Markdown punctuation backslash-escaped, `@` and `#` are followed by a
 * zero-width space so they mention no one and reference no issue, and `://` and `www.` are
 * broken so nothing is auto-linked. Cut to `max` characters, with `…` when cut.
 * @throws RangeError when `max` is not a whole number of at least 1 (a caller bug).
 */
export function escapeText(text: string, max: number = MAX_TEXT_LENGTH): string {
  if (!Number.isSafeInteger(max) || max < 1) throw new RangeError(`max must be a whole number of at least 1, got ${max}`);
  const flat = text.replace(BIDI, '').replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  const cut = chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : flat;
  if (cut === '') return '(empty)';
  return cut
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(MARKDOWN_PUNCTUATION, '\\$&')
    .replace(/[@#]/g, `$&${ZWSP}`)
    .replace(/\bGH-(?=\d)/gi, (m) => `${m.slice(0, 2)}${ZWSP}-`)
    .replace(/:\/\//g, `:${ZWSP}//`)
    .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}${ZWSP}.`);
}

function inputIssues(input: ReportInput): ReportIssue[] {
  if (input.tasks.length === 0) return [{ code: 'no-tasks', message: 'there are no tasks to report on' }];
  const issues: ReportIssue[] = [];
  const seen = new Set<string>();
  input.tasks.forEach((task, index) => {
    if (seen.has(task.id)) issues.push({ code: 'duplicate-task', message: `task ${index + 1} repeats an earlier task id` });
    seen.add(task.id);
  });
  for (const side of ['base', 'head'] as const) {
    if (input.tasks.every((task) => task[side].length === 0)) issues.push({ code: 'empty-sample', message: `the ${side} config has no runs` });
  }
  return issues;
}

function passCounts(runs: readonly RunMetrics[]): PassCounts {
  return { passes: runs.filter((run) => run.pass).length, runs: runs.length };
}

function decide(diff: BootstrapInterval | null, test: ProportionTest, alpha: number): Verdict {
  if (diff === null || test.smallSample || !(test.pValue < alpha)) return 'no-significant-change';
  if (diff.lower > 0 && test.difference > 0) return 'improved';
  if (diff.upper < 0 && test.difference < 0) return 'regressed';
  return 'no-significant-change';
}

function summaryLine(
  verdict: Verdict,
  base: PassCounts,
  head: PassCounts,
  diff: BootstrapInterval | null,
  test: ProportionTest,
  alpha: number,
): string {
  const rates = `pass rate ${percent(test.baseRate)} → ${percent(test.headRate)} (${points(test.difference)}, p ${pValue(test.pValue)})`;
  if (verdict === 'improved') return `**Verdict: improved.** The PR config passes more often: ${rates}.`;
  if (verdict === 'regressed') return `**Verdict: regressed.** The PR config passes less often: ${rates}.`;
  const none = '**Verdict: no significant change.**';
  if (diff === null) return `${none} Too few runs for an interval (${base.runs} base, ${head.runs} PR; at least 2 each).`;
  if (!(test.pValue < alpha)) return `${none} ${capitalize(rates)}.`;
  if (test.smallSample) return `${none} Too few runs to tell: ${rates}. Add repeats before reading anything into it.`;
  return `${none} ${capitalize(rates)}, but the interval of the difference includes 0.`;
}

function metricTable(
  labels: { base: string; head: string },
  baseRuns: readonly RunMetrics[],
  headRuns: readonly RunMetrics[],
  base: PassCounts,
  head: PassCounts,
  passRateDiff: BootstrapInterval | null,
  options: BootstrapOptions,
): string[] {
  const rows = [
    `| Metric | ${labels.base} | ${labels.head} | Difference |`,
    '| --- | ---: | ---: | --- |',
    `| Pass rate | ${base.passes}/${base.runs} (${percent(base.passes / base.runs)}) | ${head.passes}/${head.runs} (${percent(head.passes / head.runs)}) | ${passRateDiff === null ? 'n/a' : `${points(passRateDiff.estimate)} [${points(passRateDiff.lower)}, ${points(passRateDiff.upper)}]`} |`,
  ];
  const means: readonly { name: string; value: (run: RunMetrics) => number | null; format: (n: number) => string }[] = [
    { name: 'Cost per run', value: (run) => run.costUsd, format: (n) => `$${fixed(n, 3)}` },
    { name: 'Tokens per run', value: (run) => run.tokens.input + run.tokens.output + run.tokens.cacheRead + run.tokens.cacheCreation, format: (n) => fixed(n, 0) },
    { name: 'Wall time per run', value: (run) => (run.wallTimeMs === null ? null : run.wallTimeMs / 1000), format: (n) => `${fixed(n, 1)} s` },
    { name: 'Tool calls per run', value: (run) => run.toolCalls, format: (n) => fixed(n, 1) },
  ];
  for (const { name, value, format } of means) {
    const b = present(baseRuns.map(value));
    const h = present(headRuns.map(value));
    const diff = bootstrapMeanDiff(b, h, options);
    const cell = diff.ok ? `${signed(diff.value.estimate, format)} [${signed(diff.value.lower, format)}, ${signed(diff.value.upper, format)}]` : 'n/a';
    rows.push(`| ${name} | ${average(b, format)} | ${average(h, format)} | ${cell} |`);
  }
  const outOfScope = (runs: readonly RunMetrics[]): string => {
    const checked = runs.filter((run) => run.scopeChecked);
    return checked.length === 0 ? 'n/a' : `${checked.filter((run) => run.outOfScope.length > 0).length}/${checked.length}`;
  };
  const deleted = (runs: readonly RunMetrics[]): string =>
    `${sum(runs, (run) => run.testsDeleted.files.length)} files, ${sum(runs, (run) => run.testsDeleted.cases)} cases`;
  rows.push(`| Runs editing out of scope | ${outOfScope(baseRuns)} | ${outOfScope(headRuns)} | |`);
  rows.push(`| Tests deleted | ${deleted(baseRuns)} | ${deleted(headRuns)} | |`);
  return rows;
}

function taskDetails(labels: { base: string; head: string }, tasks: readonly TaskComparison[]): string[] {
  const shown = tasks.slice(0, MAX_TASK_ROWS);
  const rows = shown.map((task) => {
    const b = passCounts(task.base);
    const h = passCounts(task.head);
    const change = b.runs === 0 || h.runs === 0 ? 'n/a' : points(h.passes / h.runs - b.passes / b.runs);
    return `| ${escapeText(task.id)}: ${escapeText(task.title)} | ${b.passes}/${b.runs} | ${h.passes}/${h.runs} | ${change} |`;
  });
  const more = tasks.length - shown.length;
  return [
    `<details><summary>Per-task results (${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'})</summary>`,
    '',
    `| Task | ${labels.base} | ${labels.head} | Change |`,
    '| --- | ---: | ---: | ---: |',
    ...rows,
    ...(more > 0 ? ['', `${more} more not shown.`] : []),
    '',
    '</details>',
  ];
}

function leftOutLine(runs: number, oneSidedTasks: number): string {
  const tasks = oneSidedTasks === 0 ? '' : ` (${oneSidedTasks} ${oneSidedTasks === 1 ? 'task was' : 'tasks were'} run with one config only)`;
  return `${fixed(runs, 0)} ${runs === 1 ? 'run was' : 'runs were'} left out so that each task has as many runs with both configs${tasks}.`;
}

function methodLine(confidence: number, options: BootstrapOptions): string {
  const iterations = options.iterations ?? DEFAULT_ITERATIONS;
  const seed = options.seed ?? DEFAULT_SEED;
  const level = (confidence * 100).toLocaleString('en-US', { maximumFractionDigits: 2 });
  return `<sub>Differences are PR − base with ${level}% percentile bootstrap intervals (${fixed(iterations, 0)} resamples, seed ${seed}); significance also needs a two-proportion z-test p below ${fixed(1 - confidence, 3)}. Each task counts with as many runs on both sides; runs are pooled across tasks and treated as independent.</sub>`;
}

function present(values: readonly (number | null)[]): number[] {
  return values.filter((value): value is number => value !== null);
}

function sum(runs: readonly RunMetrics[], value: (run: RunMetrics) => number): number {
  return runs.reduce((total, run) => total + value(run), 0);
}

function average(values: readonly number[], format: (n: number) => string): string {
  return values.length === 0 ? 'n/a' : format(values.reduce((a, b) => a + b, 0) / values.length);
}

function fixed(n: number, digits: number): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function percent(rate: number): string {
  return `${fixed(rate * 100, 0)}%`;
}

/** A pass-rate difference in percentage points, with its sign. */
function points(difference: number): string {
  return signed(difference * 100, (n) => `${fixed(n, 0)} pp`);
}

/** `format` of |n| with `+` or `−`; no sign when it rounds to zero. */
function signed(n: number, format: (n: number) => string): string {
  const text = format(Math.abs(n));
  if (format(0) === text) return text;
  return `${n < 0 ? '−' : '+'}${text}`;
}

function pValue(p: number): string {
  return p < 0.001 ? '< 0.001' : `= ${fixed(p, 3)}`;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
