/**
 * Writes a {@link Task} as a task file that {@link parseTask} reads back to the same task.
 *
 * Task text can come from untrusted places (a mined PR's title and body), so every value is
 * written so it cannot leave its key: single-line values are double-quoted with escapes, and the
 * prompt is a `|-` block indented under its key, or double-quoted when a block would not read
 * back exactly. The output is checked by parsing it again, so a value the loader would reject
 * (a control character in a title, say) is reported instead of written.
 */

import { parseTask } from './model.ts';
import type { Task, TaskIssue } from './model.ts';

/** Result of {@link renderTaskYaml}. */
export type RenderResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly issues: readonly TaskIssue[] };

/**
 * Renders `task` as task-file YAML with `comments` as `#` lines at the top.
 * @param path Repository path used in issues when the task does not read back.
 */
export function renderTaskYaml(task: Task, comments: readonly string[] = [], path = 'task.yml'): RenderResult {
  const header = comments.flatMap((comment) => comment.split(/\r\n?|\n/)).map((line) => `# ${line}`.trimEnd());
  for (const prompt of [blockScalar(task.prompt), quoteYaml(task.prompt)]) {
    const text = `${[...header, ...body(task, prompt)].join('\n')}\n`;
    const parsed = parseTask(text, path);
    if (!parsed.ok) {
      // A quoted prompt is exact, so any issue now is about another field: report it.
      if (prompt.startsWith('"')) return parsed;
      continue;
    }
    if (sameTask(parsed.value, task)) return { ok: true, value: text };
  }
  return { ok: false, issues: [{ code: 'invalid-field', path, message: 'the task does not read back unchanged from YAML' }] };
}

function body(task: Task, prompt: string): string[] {
  const lines = [
    `id: ${quoteYaml(task.id)}`,
    `title: ${quoteYaml(task.title)}`,
    `prompt: ${prompt}`,
    `repoRef: ${quoteYaml(task.repoRef)}`,
  ];
  if (task.setup !== undefined) lines.push(`setup: ${quoteYaml(task.setup)}`);
  lines.push('check:', `  command: ${quoteYaml(task.check.command)}`, `  expectExit: ${task.check.expectExit}`, `timeoutSec: ${task.timeoutSec}`);
  if (task.tags.length > 0) lines.push('tags:', ...task.tags.map((tag) => `  - ${quoteYaml(tag)}`));
  return lines;
}

/** A `|-` literal block, indented two spaces; blank lines stay empty. */
function blockScalar(text: string): string {
  return `|-\n${text.split('\n').map((line) => (line === '' ? '' : `  ${line}`)).join('\n')}`;
}

/** A double-quoted YAML scalar: backslash, quote, line breaks, tabs and other controls escaped. */
export function quoteYaml(text: string): string {
  const escaped = text.replace(/[\\"\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, (char) => {
    if (char === '\\' || char === '"') return `\\${char}`;
    if (char === '\n') return '\\n';
    if (char === '\t') return '\\t';
    if (char === '\r') return '\\r';
    return `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
  });
  return `"${escaped}"`;
}

function sameTask(a: Task, b: Task): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.prompt === b.prompt &&
    a.repoRef === b.repoRef &&
    a.setup === b.setup &&
    a.check.command === b.check.command &&
    a.check.expectExit === b.check.expectExit &&
    a.timeoutSec === b.timeoutSec &&
    a.tags.length === b.tags.length &&
    a.tags.every((tag, i) => tag === b.tags[i])
  );
}
