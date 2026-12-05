/**
 * The task model and the loader for hand-written task files.
 *
 * A task is one thing an agent is asked to do in the repository, with a command that checks
 * whether it worked. Hand-written tasks live in `harness/tasks/*.yml` (or `.yaml`), one task per
 * file, in the same YAML subset as SKILL.md frontmatter (see `src/config/skill.ts`):
 *
 * ```yaml
 * id: fix-date-parsing
 * title: Parse ISO dates with offsets
 * prompt: |
 *   `parseDate("2026-01-02T03:04:05+05:30")` returns the wrong hour. Fix it.
 * repoRef: 3f2c1e9
 * setup: npm ci
 * check:
 *   command: npm test -- --test-name-pattern=parseDate
 *   expectExit: 0
 * timeoutSec: 900
 * tags:
 *   - dates
 *   - smoke
 * ```
 *
 * `setup` is optional; `check.expectExit` defaults to 0, `timeoutSec` to
 * {@link DEFAULT_TIMEOUT_SEC} and `tags` to an empty list. Numbers are written as plain digits.
 * Unknown keys are errors, so a typo such as `timeout:` is caught instead of silently ignored.
 *
 * Task files are untrusted repository text and their commands will run in a sandbox, so the
 * loader caps sizes, keeps `repoRef` to characters git accepts in a ref (and never a leading
 * `-`, which git would read as an option), and rejects control and invisible characters that
 * could hide part of a command or title from a reviewer.
 */

import { normalizePath } from '../config/detect.ts';
import { parseYamlSubset } from '../config/skill.ts';
import type { FrontmatterValue, SkillIssue } from '../config/skill.ts';

/** How a task is checked: run `command` and compare its exit code. */
export interface TaskCheck {
  /** Shell command run in the task's worktree after the agent finishes. */
  readonly command: string;
  /** Exit code that means the task passed. */
  readonly expectExit: number;
}

/** One task for an agent to attempt. */
export interface Task {
  /** Unique within the repository: lowercase letters and digits, separated by single `-`, `_` or `.`. */
  readonly id: string;
  /** One-line summary for reports. */
  readonly title: string;
  /** What the agent is asked to do. */
  readonly prompt: string;
  /** Git commit, tag or branch the task starts from. */
  readonly repoRef: string;
  /** Shell command run before the agent starts, for example to install dependencies. */
  readonly setup?: string;
  readonly check: TaskCheck;
  /** Wall-clock limit for the agent's attempt, in seconds. */
  readonly timeoutSec: number;
  /** Labels for picking subsets of tasks, for example `smoke`. */
  readonly tags: readonly string[];
}

/** Why a task file could not be loaded. */
export type TaskIssueCode =
  | 'too-large'
  | 'malformed-yaml'
  | 'duplicate-key'
  | 'unknown-key'
  | 'missing-field'
  | 'invalid-field'
  | 'duplicate-id';

/** One problem in a task file. `line` is 1-based, when known. */
export interface TaskIssue {
  readonly code: TaskIssueCode;
  /** Repository path of the task file. */
  readonly path: string;
  readonly message: string;
  readonly line?: number;
}

/** Result of {@link parseTask}. */
export type TaskResult =
  | { readonly ok: true; readonly value: Task }
  | { readonly ok: false; readonly issues: readonly TaskIssue[] };

/** Result of {@link loadTasks}. Tasks are in path order. */
export type TaskLoadResult =
  | { readonly ok: true; readonly value: readonly Task[] }
  | { readonly ok: false; readonly issues: readonly TaskIssue[] };

/** A file handed to {@link loadTasks}: its repository path and its text. */
export interface TaskSourceFile {
  readonly path: string;
  readonly text: string;
}

/** Folder that holds hand-written task files, relative to the repository root. */
export const TASKS_DIR = 'harness/tasks';
/** Largest task file accepted, in UTF-16 code units. */
export const MAX_TASK_FILE_LENGTH = 256 * 1024;
/** `timeoutSec` when a task does not set one. */
export const DEFAULT_TIMEOUT_SEC = 600;
/** Largest allowed `timeoutSec` (six hours). */
export const MAX_TIMEOUT_SEC = 6 * 60 * 60;
/** Longest allowed `id` or tag. */
export const MAX_ID_LENGTH = 64;
/** Longest allowed `title`. */
export const MAX_TITLE_LENGTH = 200;
/** Longest allowed `prompt`. */
export const MAX_PROMPT_LENGTH = 50_000;
/** Longest allowed `setup` or `check.command`. */
export const MAX_COMMAND_LENGTH = 10_000;
/** Most tags a task may have. */
export const MAX_TAGS = 32;

const TOP_KEYS = new Set(['id', 'title', 'prompt', 'repoRef', 'setup', 'check', 'timeoutSec', 'tags']);
const CHECK_KEYS = new Set(['command', 'expectExit']);
const ID_FORMAT = /^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/;
const REF_CHARS = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const MAX_REF_LENGTH = 255;
const DIGITS = /^[0-9]{1,9}$/;
/**
 * Characters a text field may not hold, by kind of field:
 * - `line`: controls, line and paragraph separators and invisible format characters;
 * - `command`: as `line`, but tabs and newlines are fine in a multi-line command;
 * - `prompt`: controls other than tab and newline, bidi overrides and isolates, and tag characters.
 */
const FORBIDDEN = {
  line: /[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u,
  command: /(?![\t\n])[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u,
  prompt: /(?![\t\n])\p{Cc}|[\u202A-\u202E\u2066-\u2069]|[\u{E0000}-\u{E007F}]/u,
} as const;
type TextKind = keyof typeof FORBIDDEN;

/** True for a path in {@link TASKS_DIR} (not a subfolder) ending in `.yml` or `.yaml`, other than a dotfile. */
export function isTaskFile(path: string): boolean {
  const parts = normalizePath(path).split('/');
  const name = parts.at(-1) ?? '';
  return parts.length === 3 && `${parts[0]}/${parts[1]}` === TASKS_DIR && /^[^.].*\.ya?ml$/i.test(name);
}

/**
 * Parses and validates one task file. Reports every problem found, each with its line.
 * @param path Repository path of the file, used in issues.
 */
export function parseTask(text: string, path: string): TaskResult {
  const parsed = parseTaskWithLines(text, path);
  return parsed.ok ? { ok: true, value: parsed.task } : parsed;
}

/**
 * Loads every task file among `files` (see {@link isTaskFile}; other paths are ignored) and checks
 * that task ids are unique. Fails with all issues from all files if any file is invalid.
 * Throws a `TypeError` if the same path is passed twice.
 */
export function loadTasks(files: readonly TaskSourceFile[]): TaskLoadResult {
  const chosen = files
    .filter((file) => isTaskFile(file.path))
    .map((file) => ({ path: normalizePath(file.path), text: file.text }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const tasks: Task[] = [];
  const issues: TaskIssue[] = [];
  const idPaths = new Map<string, string>();
  for (const [i, file] of chosen.entries()) {
    if (chosen[i - 1]?.path === file.path) throw new TypeError(`loadTasks was given ${file.path} twice`);
    const parsed = parseTaskWithLines(file.text, file.path);
    if (!parsed.ok) {
      issues.push(...parsed.issues);
      continue;
    }
    const first = idPaths.get(parsed.task.id);
    if (first !== undefined) {
      issues.push({ code: 'duplicate-id', path: file.path, line: parsed.idLine, message: `task id "${parsed.task.id}" is also used by ${first}` });
      continue;
    }
    idPaths.set(parsed.task.id, file.path);
    tasks.push(parsed.task);
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, value: tasks };
}

type ParsedTask =
  | { readonly ok: true; readonly task: Task; readonly idLine: number }
  | { readonly ok: false; readonly issues: readonly TaskIssue[] };

function parseTaskWithLines(text: string, path: string): ParsedTask {
  if (text.length > MAX_TASK_FILE_LENGTH) {
    return { ok: false, issues: [{ code: 'too-large', path, message: `task file is longer than ${MAX_TASK_FILE_LENGTH} characters` }] };
  }
  // A leading "---" document marker is allowed; blank it so line numbers stay the same.
  const source = text.replace(/^\uFEFF/, '').replace(/^---[ \t]*(?=\r|\n|$)/, '');
  const yaml = parseYamlSubset(source);
  if (yaml.issues.length > 0) return { ok: false, issues: yaml.issues.map((issue) => fromYamlIssue(issue, path)) };
  const fields = new Fields(yaml.values, yaml.keyLines, path);
  for (const key of Object.keys(yaml.values)) {
    if (!TOP_KEYS.has(key)) fields.issue('unknown-key', key, `unknown key "${key}"; expected one of ${[...TOP_KEYS].join(', ')}`);
  }
  const id = fields.text('id', 'line', MAX_ID_LENGTH, true);
  if (id !== undefined && !ID_FORMAT.test(id)) {
    fields.issue('invalid-field', 'id', '"id" must be lowercase letters and digits, separated by single "-", "_" or "."');
  }
  const title = fields.text('title', 'line', MAX_TITLE_LENGTH, true);
  const prompt = fields.text('prompt', 'prompt', MAX_PROMPT_LENGTH, true);
  const repoRef = fields.text('repoRef', 'line', MAX_REF_LENGTH, true);
  if (repoRef !== undefined && !isSafeRef(repoRef)) {
    fields.issue('invalid-field', 'repoRef', '"repoRef" must be a commit, tag or branch name: letters, digits, ".", "_", "-" and "/", starting with a letter or digit');
  }
  const setup = fields.text('setup', 'command', MAX_COMMAND_LENGTH, false);
  const check = parseCheck(fields);
  const timeoutSec = fields.integer('timeoutSec', 1, MAX_TIMEOUT_SEC) ?? DEFAULT_TIMEOUT_SEC;
  const tags = parseTags(fields);
  if (fields.issues.length > 0 || id === undefined || title === undefined || prompt === undefined || repoRef === undefined || check === undefined) {
    return { ok: false, issues: fields.issues };
  }
  const task: Task = { id, title, prompt, repoRef, ...(setup === undefined ? {} : { setup }), check, timeoutSec, tags };
  return { ok: true, task, idLine: yaml.keyLines['id'] ?? 1 };
}

function parseCheck(top: Fields): TaskCheck | undefined {
  const value = top.values['check'];
  if (value === undefined) {
    top.issue('missing-field', 'check', 'task has no "check"');
    return undefined;
  }
  if (typeof value === 'string' || !('raw' in value)) {
    top.issue('invalid-field', 'check', '"check" must be a map with "command" and optionally "expectExit"');
    return undefined;
  }
  const keyLine = top.keyLines['check'] ?? 0;
  const yaml = parseYamlSubset(value.raw, keyLine + 1);
  if (yaml.issues.length > 0) {
    top.issues.push(...yaml.issues.map((issue) => fromYamlIssue(issue, top.path)));
    return undefined;
  }
  const fields = new Fields(yaml.values, yaml.keyLines, top.path, 'check.', keyLine);
  for (const key of Object.keys(yaml.values)) {
    if (!CHECK_KEYS.has(key)) fields.issue('unknown-key', key, `unknown key "check.${key}"; expected command or expectExit`);
  }
  const command = fields.text('command', 'command', MAX_COMMAND_LENGTH, true);
  const expectExit = fields.integer('expectExit', 0, 255) ?? 0;
  top.issues.push(...fields.issues);
  return command === undefined || fields.issues.length > 0 ? undefined : { command, expectExit };
}

function parseTags(fields: Fields): string[] {
  const value = fields.values['tags'];
  if (value === undefined || value === '') return [];
  if (!Array.isArray(value)) {
    fields.issue('invalid-field', 'tags', '"tags" must be a list of "- tag" lines');
    return [];
  }
  const tags = value as readonly string[];
  if (tags.length > MAX_TAGS) fields.issue('invalid-field', 'tags', `"tags" has ${tags.length} entries; the limit is ${MAX_TAGS}`);
  // Messages name tags by position, never by content: the text is untrusted and may hold anything.
  const bad = tags.findIndex((tag) => tag.length > MAX_ID_LENGTH || !ID_FORMAT.test(tag));
  if (bad !== -1) {
    fields.issue('invalid-field', 'tags', `tag ${bad + 1} must be lowercase letters and digits, separated by single "-", "_" or ".", at most ${MAX_ID_LENGTH} long`);
  }
  const seen = new Set<string>();
  const duplicate = tags.findIndex((tag) => seen.has(tag) || (seen.add(tag), false));
  if (duplicate !== -1) fields.issue('invalid-field', 'tags', `tag ${duplicate + 1} repeats an earlier tag`);
  return [...tags];
}

/** Git ref rules that matter here: no `..`, no empty or dot-led segment, no `.lock` or `.` ending. */
function isSafeRef(ref: string): boolean {
  if (!REF_CHARS.test(ref) || ref.includes('..')) return false;
  return ref.split('/').every((segment) => segment !== '' && !segment.startsWith('.') && !segment.endsWith('.') && !segment.endsWith('.lock'));
}

function fromYamlIssue(issue: SkillIssue, path: string): TaskIssue {
  const code: TaskIssueCode = issue.code === 'duplicate-key' ? 'duplicate-key' : 'malformed-yaml';
  return { code, path, message: issue.message, ...(issue.line === undefined ? {} : { line: issue.line }) };
}

/** Reads typed fields from one parsed map and collects issues with their lines. */
class Fields {
  readonly values: Readonly<Record<string, FrontmatterValue>>;
  readonly keyLines: Readonly<Record<string, number>>;
  readonly path: string;
  readonly issues: TaskIssue[] = [];
  readonly #prefix: string;
  readonly #parentLine: number | undefined;

  constructor(
    values: Readonly<Record<string, FrontmatterValue>>,
    keyLines: Readonly<Record<string, number>>,
    path: string,
    prefix = '',
    parentLine?: number,
  ) {
    this.values = values;
    this.keyLines = keyLines;
    this.path = path;
    this.#prefix = prefix;
    this.#parentLine = parentLine;
  }

  issue(code: TaskIssueCode, key: string, message: string): void {
    const line = this.keyLines[key] ?? this.#parentLine;
    this.issues.push({ code, path: this.path, message, ...(line === undefined ? {} : { line }) });
  }

  /**
   * A string field that is not blank, has no character forbidden for its `kind` and fits in `max`.
   * A `line` field written as a block scalar (`title: >`) loses its final line breaks.
   */
  text(key: string, kind: TextKind, max: number, required: boolean): string | undefined {
    const raw = this.values[key];
    const name = `"${this.#prefix}${key}"`;
    if (raw === undefined) {
      if (required) this.issue('missing-field', key, `task has no ${name}`);
      return undefined;
    }
    if (typeof raw !== 'string') return this.#invalid(key, `${name} must be a single value, not a list or map`);
    const value = kind === 'line' ? raw.replace(/\n+$/, '') : raw;
    if (value.trim() === '') return this.#invalid(key, `${name} is empty`);
    if (value.length > max) return this.#invalid(key, `${name} is ${value.length} characters; the limit is ${max}`);
    if (kind === 'line' && value.includes('\n')) return this.#invalid(key, `${name} must be one line`);
    const bad = FORBIDDEN[kind].exec(value);
    if (bad !== null) {
      const code = bad[0].codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0');
      return this.#invalid(key, `${name} contains the control or invisible character U+${code}`);
    }
    return value;
  }

  /** An optional whole number between `min` and `max`, written as digits. */
  integer(key: string, min: number, max: number): number | undefined {
    const value = this.values[key];
    if (value === undefined) return undefined;
    const number = typeof value === 'string' && DIGITS.test(value) ? Number(value) : Number.NaN;
    if (!(number >= min && number <= max)) {
      this.issue('invalid-field', key, `"${this.#prefix}${key}" must be a whole number from ${min} to ${max}`);
      return undefined;
    }
    return number;
  }

  #invalid(key: string, message: string): undefined {
    this.issue('invalid-field', key, message);
    return undefined;
  }
}
