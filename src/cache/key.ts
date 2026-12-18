/**
 * Cache keys for run results.
 *
 * A run's result depends on the task, the commit it starts from, the agent config files under
 * test, the harness and its version, and the model. {@link cacheKey} hashes exactly those with
 * SHA-256 into a key such as `sha256:3a7b…`, so a later run with the same inputs can reuse the
 * result and any change to an input gives a new key.
 *
 * What goes into the key:
 * - **Task:** the fields that change what the agent does or how it is checked: `id`, `prompt`,
 *   `setup`, `check.command`, `check.expectExit` and `timeoutSec`. `title` and `tags` only label
 *   a task in reports, so editing them keeps cached results (runs cost money). `repoRef` is
 *   replaced by `commit`, the full commit id it resolved to: a branch or tag name moves, and
 *   keying on the name would reuse results from an older commit.
 * - **Config files:** a map from repository path to the SHA-256 of the file's exact bytes,
 *   hashed on its own as `configHash`. Strings are encoded as UTF-8, so a string and its UTF-8
 *   bytes give the same key. Contents are never normalised: line endings (CRLF or LF), a BOM,
 *   trailing whitespace and Unicode normalisation form all change the key, because the agent
 *   reads the files byte for byte and a cache must never return a result for different input.
 *   Read files from git objects rather than a working tree that `core.autocrlf` may rewrite.
 *   Paths are normalised like {@link normalizePath} (`./CLAUDE.md` is `CLAUDE.md`, `\` is `/`)
 *   and the order of the list does not matter; two entries with the same normalised path,
 *   absolute paths, `..` segments and control or invisible characters are refused. A config
 *   file that exists but is empty is different from one that is absent.
 * - **Harness** name and version, and the **model**, as given (no case folding or trimming).
 * - **Settings:** every limit or option the runner passes to the harness that can change the
 *   outcome, such as a max-turns limit, a per-run budget or a tool allowlist, as a flat record of
 *   strings, finite numbers and booleans. A result made under other settings is never reused.
 * - **Repeat:** the 0-based repeat number. Runs are repeated to measure variance, so each repeat
 *   has its own key; otherwise repeat 2 would be a cache hit returning repeat 1's result.
 *
 * The values are combined as {@link canonicalJson} with a `format` field
 * ({@link CACHE_KEY_FORMAT}, {@link CONFIG_HASH_FORMAT}) that keeps the two hashes apart and
 * that changes whenever the key material changes, so old cache entries simply stop matching.
 */

import { createHash } from 'node:crypto';
import { normalizePath } from '../config/detect.ts';
import type { Task } from '../tasks/model.ts';

/** One agent config file under test: its repository path and its contents. */
export interface CacheConfigFile {
  readonly path: string;
  /** Text (hashed as UTF-8) or raw bytes. */
  readonly content: string | Uint8Array;
}

/** Everything a run's result depends on. */
export interface CacheKeyInput {
  readonly task: Task;
  /** Full id of the commit `task.repoRef` resolved to: 40 (SHA-1) or 64 (SHA-256) lowercase hex digits. */
  readonly commit: string;
  /** The config files under test, in any order. */
  readonly configFiles: readonly CacheConfigFile[];
  /** The harness, for example `{ name: 'claude-code', version: '2.1.3' }`. */
  readonly harness: { readonly name: string; readonly version: string };
  /** Model id, for example `claude-opus-4-1`. */
  readonly model: string;
  /**
   * Runner settings that can change a run's outcome, for example `{ maxTurns: 30, budgetUsd: 2 }`.
   * Values are strings, finite numbers or booleans. Defaults to none.
   */
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
  /** 0-based repeat number of this run among the N repeats of the same inputs. Defaults to 0. */
  readonly repeat?: number;
}

/** A run's cache key and the hash of its config files, both `sha256:` and 64 lowercase hex digits. */
export interface CacheKey {
  readonly key: string;
  readonly configHash: string;
}

/** Why a cache key could not be made. */
export type CacheKeyIssueCode = 'invalid-field' | 'invalid-path' | 'duplicate-path' | 'invalid-content' | 'too-many-files';

/** One problem in a {@link CacheKeyInput}. `index` is the 0-based position of the config file it concerns. */
export interface CacheKeyIssue {
  readonly code: CacheKeyIssueCode;
  readonly message: string;
  readonly index?: number;
}

/** Result of {@link cacheKey}. */
export type CacheKeyResult =
  | { readonly ok: true; readonly value: CacheKey }
  | { readonly ok: false; readonly issues: readonly CacheKeyIssue[] };

/** Format tag hashed into every cache key; bumped whenever the key material changes. */
export const CACHE_KEY_FORMAT = 'harnessci-cache-v1';
/** Format tag hashed into every config hash. */
export const CONFIG_HASH_FORMAT = 'harnessci-config-v1';
/** Most config files accepted in one key. */
export const MAX_CONFIG_FILES = 10_000;
/** Longest config file path accepted, in UTF-16 code units. */
export const MAX_CONFIG_PATH_LENGTH = 4096;
/** Longest harness name, harness version or model id accepted. */
export const MAX_KEY_FIELD_LENGTH = 256;
/** Most runner settings accepted in one key. */
export const MAX_SETTINGS = 100;
/** Highest repeat number accepted. */
export const MAX_REPEAT = 1_000_000;
/** Deepest nesting of arrays and objects {@link canonicalJson} accepts. */
export const MAX_JSON_DEPTH = 100;

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Controls, line and paragraph separators, invisible format characters and unpaired surrogates. */
const FORBIDDEN = /[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029]|\p{Surrogate}/u;
/** With the `u` flag a surrogate pair is one code point, so this matches only unpaired halves. */
const LONE_SURROGATE = /\p{Surrogate}/u;

/**
 * Makes the cache key of one run (see the module comment for what it covers). Fails with every
 * problem found when a field, a config path or a config file's text is invalid.
 * @throws TypeError when a field has the wrong type (a caller bug).
 */
export function cacheKey(input: CacheKeyInput): CacheKeyResult {
  const issues: CacheKeyIssue[] = [];
  if (typeof input.commit !== 'string') throw new TypeError('commit must be a string');
  if (!COMMIT_ID.test(input.commit)) {
    issues.push({ code: 'invalid-field', message: '"commit" must be a full commit id: 40 or 64 lowercase hex digits' });
  }
  checkName('harness.name', input.harness.name, issues);
  checkName('harness.version', input.harness.version, issues);
  checkName('model', input.model, issues);
  const { task } = input;
  const taskText = [['id', task.id], ['prompt', task.prompt], ['setup', task.setup], ['check.command', task.check.command]] as const;
  for (const [name, value] of taskText) {
    if (typeof value === 'string' && LONE_SURROGATE.test(value)) {
      issues.push({ code: 'invalid-field', message: `"task.${name}" is not valid Unicode (it has an unpaired surrogate)` });
    }
  }
  const settings = checkSettings(input.settings ?? {}, issues);
  const repeat = input.repeat ?? 0;
  if (typeof repeat !== 'number') throw new TypeError('repeat must be a number');
  if (!Number.isSafeInteger(repeat) || repeat < 0 || repeat > MAX_REPEAT) {
    issues.push({ code: 'invalid-field', message: `"repeat" must be a whole number from 0 to ${MAX_REPEAT}` });
  }
  const configHash = hashConfigFiles(input.configFiles, issues);
  if (issues.length > 0 || configHash === undefined) return { ok: false, issues };
  const material = {
    format: CACHE_KEY_FORMAT,
    task: {
      id: task.id,
      prompt: task.prompt,
      setup: task.setup ?? null,
      check: { command: task.check.command, expectExit: task.check.expectExit },
      timeoutSec: task.timeoutSec,
    },
    commit: input.commit,
    configHash,
    harness: { name: input.harness.name, version: input.harness.version },
    model: input.model,
    settings,
    repeat,
  };
  return { ok: true, value: { key: sha256(canonicalJson(material)), configHash } };
}

/**
 * Encodes `value` as canonical JSON: the same data always gives the same text, whatever the
 * object key order or the formatting it was written with. For the values it accepts the output is
 * RFC 8785 (JCS):
 * - no whitespace between tokens;
 * - object keys sorted by UTF-16 code units (JavaScript's default string order), arrays in order;
 * - strings escaped as `JSON.stringify` does; other characters, U+2028 included, are kept as is;
 * - numbers formatted as `JSON.stringify` does (`1e+21`, `0.1`), with `-0` written as `0`.
 *
 * Own enumerable string keys are read with `Object.keys`, so an own `__proto__` key (as made by
 * `JSON.parse` or `Object.fromEntries`) is kept as an ordinary key. `toJSON` is not called.
 * @throws TypeError for anything else, rather than dropping or converting it silently: `undefined`,
 * functions, symbols, bigints, `NaN` and infinities, strings with unpaired surrogates, array holes,
 * array properties other than indexes, non-enumerable own properties, symbol keys, objects whose
 * prototype is not `Object.prototype` or `null` (such as `Date`, `Map` or class instances), cycles
 * and nesting deeper than {@link MAX_JSON_DEPTH}.
 */
export function canonicalJson(value: unknown): string {
  const out: string[] = [];
  writeJson(value, out, new Set(), '$');
  return out.join('');
}

function writeJson(value: unknown, out: string[], ancestors: Set<object>, at: string): void {
  if (value === null) {
    out.push('null');
    return;
  }
  switch (typeof value) {
    case 'boolean':
      out.push(value ? 'true' : 'false');
      return;
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError(`canonicalJson cannot encode ${value} at ${at}`);
      out.push(JSON.stringify(value));
      return;
    case 'string':
      out.push(jsonString(value, at));
      return;
    case 'object':
      break;
    default:
      throw new TypeError(`canonicalJson cannot encode a ${typeof value} at ${at}`);
  }
  if (ancestors.has(value)) throw new TypeError(`canonicalJson cannot encode a cycle at ${at}`);
  if (ancestors.size >= MAX_JSON_DEPTH) throw new TypeError(`canonicalJson cannot nest deeper than ${MAX_JSON_DEPTH} at ${at}`);
  ancestors.add(value);
  if (Array.isArray(value)) writeArray(value, out, ancestors, at);
  else writeObject(value, out, ancestors, at);
  ancestors.delete(value);
}

function writeArray(value: readonly unknown[], out: string[], ancestors: Set<object>, at: string): void {
  for (const name of Object.getOwnPropertyNames(value)) {
    if (name !== 'length' && !(/^(?:0|[1-9][0-9]*)$/.test(name) && Number(name) < value.length)) {
      throw new TypeError(`canonicalJson cannot encode an array with non-index properties at ${at}`);
    }
  }
  out.push('[');
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) throw new TypeError(`canonicalJson cannot encode an array hole at ${at}[${i}]`);
    if (i > 0) out.push(',');
    writeJson(value[i], out, ancestors, `${at}[${i}]`);
  }
  out.push(']');
}

function writeObject(value: object, out: string[], ancestors: Set<object>, at: string): void {
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError(`canonicalJson cannot encode a non-plain object (${value.constructor?.name ?? 'unknown'}) at ${at}`);
  }
  if (Object.getOwnPropertySymbols(value).length > 0) throw new TypeError(`canonicalJson cannot encode symbol keys at ${at}`);
  const record = value as Readonly<Record<string, unknown>>;
  if (Object.getOwnPropertyNames(record).length !== Object.keys(record).length) {
    throw new TypeError(`canonicalJson cannot encode non-enumerable properties at ${at}`);
  }
  out.push('{');
  for (const [i, key] of Object.keys(record).sort().entries()) {
    const where = `${at}[${JSON.stringify(key)}]`;
    if (i > 0) out.push(',');
    out.push(jsonString(key, where), ':');
    writeJson(record[key], out, ancestors, where);
  }
  out.push('}');
}

function jsonString(value: string, at: string): string {
  if (LONE_SURROGATE.test(value)) throw new TypeError(`canonicalJson cannot encode a string with an unpaired surrogate at ${at}`);
  return JSON.stringify(value);
}

/** Hashes the config files into `configHash`, or adds issues and returns `undefined`. */
function hashConfigFiles(files: readonly CacheConfigFile[], issues: CacheKeyIssue[]): string | undefined {
  if (files.length > MAX_CONFIG_FILES) {
    issues.push({ code: 'too-many-files', message: `${files.length} config files given; the limit is ${MAX_CONFIG_FILES}` });
    return undefined;
  }
  const found: CacheKeyIssue[] = [];
  const entries: { path: string; digest: string; index: number }[] = [];
  for (const [index, file] of files.entries()) {
    const path = configPath(file.path, index, found);
    const digest = contentDigest(file.content, index, found);
    if (path !== undefined && digest !== undefined) entries.push({ path, digest, index });
  }
  // A stable sort keeps equal paths in input order, so the later file is the one reported.
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const [i, entry] of entries.entries()) {
    const previous = entries[i - 1];
    if (previous?.path === entry.path) {
      // Messages name files by position, never by path: paths are untrusted repository text.
      found.push({ code: 'duplicate-path', index: entry.index, message: `config file ${entry.index + 1} has the same path as config file ${previous.index + 1}` });
    }
  }
  issues.push(...found);
  if (found.length > 0) return undefined;
  const map = Object.fromEntries(entries.map((entry) => [entry.path, entry.digest]));
  return sha256(canonicalJson({ format: CONFIG_HASH_FORMAT, files: map }));
}

function configPath(raw: string, index: number, issues: CacheKeyIssue[]): string | undefined {
  if (typeof raw !== 'string') throw new TypeError(`configFiles[${index}].path must be a string`);
  const name = `config file ${index + 1}`;
  const invalid = (reason: string): undefined => {
    issues.push({ code: 'invalid-path', index, message: `${name} ${reason}` });
    return undefined;
  };
  if (raw.length > MAX_CONFIG_PATH_LENGTH) return invalid(`has a path longer than ${MAX_CONFIG_PATH_LENGTH} characters`);
  const bad = FORBIDDEN.exec(raw);
  if (bad !== null) return invalid(`has a path with the control or invisible character U+${codePoint(bad[0])}`);
  if (/^(?:[\\/]|[A-Za-z]:)/.test(raw)) return invalid('has an absolute path; paths are relative to the repository root');
  const path = normalizePath(raw);
  if (path === '') return invalid('has an empty path');
  if (path.split('/').includes('..')) return invalid('has a path with a ".." segment');
  return path;
}

function contentDigest(content: string | Uint8Array, index: number, issues: CacheKeyIssue[]): string | undefined {
  if (content instanceof Uint8Array) return sha256(content);
  if (typeof content !== 'string') throw new TypeError(`configFiles[${index}].content must be a string or a Uint8Array`);
  if (LONE_SURROGATE.test(content)) {
    // UTF-8 would turn the surrogate into U+FFFD, so two different texts would hash the same.
    issues.push({ code: 'invalid-content', index, message: `config file ${index + 1} is not valid Unicode (it has an unpaired surrogate); pass its bytes instead` });
    return undefined;
  }
  return sha256(content);
}

/** Checks the runner settings and returns them as a plain object, or `{}` after adding issues. */
function checkSettings(settings: Readonly<Record<string, unknown>>, issues: CacheKeyIssue[]): Record<string, string | number | boolean> {
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) throw new TypeError('settings must be an object');
  const names = Object.keys(settings);
  const out: Record<string, string | number | boolean> = {};
  if (names.length > MAX_SETTINGS) {
    issues.push({ code: 'invalid-field', message: `${names.length} settings given; the limit is ${MAX_SETTINGS}` });
    return {};
  }
  const before = issues.length;
  for (const [i, name] of names.entries()) {
    // Setting names are reported by position: they may come from untrusted config.
    const label = `setting ${i + 1}`;
    const value = settings[name];
    if (name === '' || name.length > MAX_KEY_FIELD_LENGTH || FORBIDDEN.test(name)) {
      issues.push({ code: 'invalid-field', message: `${label} has an empty, overlong or invalid name` });
    } else if (typeof value === 'string' ? LONE_SURROGATE.test(value) : typeof value === 'number' ? !Number.isFinite(value) : typeof value !== 'boolean') {
      issues.push({ code: 'invalid-field', message: `${label} must be a string with no unpaired surrogates, a finite number or a boolean` });
    } else {
      Object.defineProperty(out, name, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  return issues.length > before ? {} : out;
}

function checkName(name: string, value: string, issues: CacheKeyIssue[]): void {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`);
  const invalid = (reason: string): void => {
    issues.push({ code: 'invalid-field', message: `"${name}" ${reason}` });
  };
  const bad = FORBIDDEN.exec(value);
  if (value === '') invalid('is empty');
  else if (value.length > MAX_KEY_FIELD_LENGTH) invalid(`is ${value.length} characters; the limit is ${MAX_KEY_FIELD_LENGTH}`);
  else if (bad !== null) invalid(`contains the control or invisible character U+${codePoint(bad[0])}`);
  else if (/^\s|\s$/u.test(value)) invalid('starts or ends with whitespace');
}

function codePoint(char: string): string {
  return (char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
}

function sha256(data: string | Uint8Array): string {
  const hash = createHash('sha256');
  if (typeof data === 'string') hash.update(data, 'utf8');
  else hash.update(data);
  return `sha256:${hash.digest('hex')}`;
}
