/**
 * Where run results are kept between runs.
 *
 * A {@link ResultCache} maps an HC-010 cache key (see `src/cache/key.ts`) to the stored result
 * of that run. {@link createFileResultCache} keeps one JSON file per run under
 * `.harnessci/cache/` ({@link CACHE_DIR}); {@link createMemoryResultCache} keeps them in memory,
 * for tests.
 *
 * Rules both implementations follow:
 * - **Keys** must be exactly `sha256:` and 64 lowercase hex digits, as `cacheKey` makes them.
 *   Anything else is refused with `INVALID_INPUT`, so a key can never name a path: the file
 *   name is the 64 hex digits plus `.json`, always directly inside the cache folder.
 * - **Values** are stored as {@link canonicalJson}, so only plain JSON data is accepted
 *   (no `undefined`, `NaN`, class instances or cycles) and `get` returns a fresh copy.
 * - **A bad entry is a miss, never an error.** An entry that is not valid JSON, has another
 *   format, names another key, is not a regular file, is larger than the size limit or cannot
 *   be read is reported in {@link CacheMiss.problem} and the run is simply done again; the next
 *   `set` for the key replaces it, except a folder at the entry's path, which is never removed:
 *   `set` then fails with `UPSTREAM` until someone deletes it. Problems never quote the entry's
 *   contents.
 *
 * Writes go to a temporary file in the cache folder that is then renamed over the entry, so a
 * reader sees either the old entry or the whole new one, and concurrent writes of the same key
 * leave one complete entry (the last rename wins). The cache folder and `.harnessci` must be real
 * folders: a symbolic link there (which a repository under test could commit) is refused rather
 * than followed, and entries are opened without following symbolic links.
 *
 * **Trust:** an entry is believed as it is. Keys are hashes of inputs anyone can know (task,
 * commit, config files, harness, model), so whoever can write to the cache folder can plant a
 * result for any run, for example a passing one for a pull request's own config. `root` must
 * therefore be a folder the code under review cannot write: never a checkout of a pull request
 * (it could commit `.harnessci/cache/<hex>.json`, and `.gitignore` does not stop that), but a
 * folder outside it, such as the runner's temp or tool-cache folder in CI.
 */

import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { ForgeError, err, ok, type Result } from 'forge-core';
import { canonicalJson } from './key.ts';

/** The cache folder, relative to the root given to {@link createFileResultCache}. */
export const CACHE_DIR = '.harnessci/cache';
/** Format tag written into every stored entry; entries with another format are misses. */
export const CACHE_ENTRY_FORMAT = 'harnessci-result-v1';
/** Default largest entry {@link createFileResultCache} reads or writes, in bytes (64 MiB). */
export const DEFAULT_MAX_ENTRY_BYTES = 64 * 1024 * 1024;

const KEY_PATTERN = /^sha256:([0-9a-f]{64})$/;

/** Why a stored entry was not used. */
export type CacheProblemCode = 'corrupt' | 'unreadable' | 'too-large';

/** A stored entry that could not be used, reported with the miss it caused. */
export interface CacheProblem {
  readonly code: CacheProblemCode;
  /** What was wrong; never contains the entry's contents. */
  readonly message: string;
  /** The entry's file, for the file cache. */
  readonly path?: string;
}

/** A cache hit: the stored value, freshly parsed. */
export interface CacheHit {
  readonly hit: true;
  readonly value: unknown;
}

/** A cache miss. `problem` is set when an entry existed but could not be used. */
export interface CacheMiss {
  readonly hit: false;
  readonly problem?: CacheProblem;
}

/** Result of {@link ResultCache.get}. */
export type CacheLookup = CacheHit | CacheMiss;

/** Stored run results, keyed by HC-010 cache keys. */
export interface ResultCache {
  /**
   * Looks up the result stored for `key`. A missing, corrupt or unreadable entry is a miss;
   * only a key that is not `sha256:` and 64 lowercase hex digits is an error (`INVALID_INPUT`).
   */
  get(key: string): Promise<Result<CacheLookup, ForgeError>>;
  /**
   * Stores `value` (plain JSON data) for `key`, replacing any entry. Errors: `INVALID_INPUT` for a
   * bad key, a value that is not plain JSON or one over the size limit; `UPSTREAM` when the cache
   * folder cannot be made or written.
   */
  set(key: string, value: unknown): Promise<Result<void, ForgeError>>;
}

/** Options for {@link createFileResultCache}. */
export interface FileResultCacheOptions {
  /** Folder that holds `.harnessci/`, usually the repository root. */
  readonly root: string;
  /** Largest entry read or written, in bytes. Defaults to {@link DEFAULT_MAX_ENTRY_BYTES}. */
  readonly maxEntryBytes?: number;
}

/** Creates a {@link ResultCache} with one JSON file per run under `<root>/.harnessci/cache/`. */
export function createFileResultCache(options: FileResultCacheOptions): ResultCache {
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  if (typeof options.root !== 'string' || options.root === '') throw new TypeError('root must be a non-empty string');
  if (!Number.isSafeInteger(maxEntryBytes) || maxEntryBytes < 1) throw new TypeError('maxEntryBytes must be a positive integer');
  const harnessDir = join(options.root, '.harnessci');
  const dir = join(harnessDir, 'cache');
  return {
    async get(key) {
      const hex = keyHex(key);
      if (!hex.ok) return hex;
      return ok(await readEntry(join(dir, `${hex.value}.json`), key, maxEntryBytes, [harnessDir, dir]));
    },
    async set(key, value) {
      const hex = keyHex(key);
      if (!hex.ok) return hex;
      const text = entryText(key, value, maxEntryBytes);
      if (!text.ok) return text;
      const ready = await ensureDir(harnessDir, dir);
      if (!ready.ok) return ready;
      return writeEntry(dir, `${hex.value}.json`, text.value);
    },
  };
}

/**
 * Creates an in-memory {@link ResultCache} with the same key and value rules as the file cache,
 * but no size limit.
 */
export function createMemoryResultCache(): ResultCache {
  const entries = new Map<string, string>();
  return {
    async get(key) {
      const hex = keyHex(key);
      if (!hex.ok) return hex;
      const text = entries.get(key);
      if (text === undefined) return ok({ hit: false });
      return ok(parseEntry(text, key, undefined));
    },
    async set(key, value) {
      const hex = keyHex(key);
      if (!hex.ok) return hex;
      const text = entryText(key, value, Number.MAX_SAFE_INTEGER);
      if (!text.ok) return text;
      entries.set(key, text.value);
      return ok(undefined);
    },
  };
}

function keyHex(key: unknown): Result<string, ForgeError> {
  const match = typeof key === 'string' ? KEY_PATTERN.exec(key) : null;
  if (match === null) return err(new ForgeError('INVALID_INPUT', 'cache key must be "sha256:" and 64 lowercase hex digits'));
  return ok(match[1] as string);
}

function entryText(key: string, value: unknown, maxEntryBytes: number): Result<string, ForgeError> {
  let text: string;
  try {
    text = canonicalJson({ format: CACHE_ENTRY_FORMAT, key, value });
  } catch (error) {
    return err(new ForgeError('INVALID_INPUT', `cache value is not plain JSON: ${(error as Error).message}`));
  }
  if (Buffer.byteLength(text) > maxEntryBytes) {
    return err(new ForgeError('INVALID_INPUT', `cache entry is larger than ${maxEntryBytes} bytes`));
  }
  return ok(text);
}

function parseEntry(text: string, key: string, path: string | undefined): CacheLookup {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return miss('corrupt', 'cache entry is not valid JSON', path);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return miss('corrupt', 'cache entry is not a JSON object', path);
  const entry = parsed as Record<string, unknown>;
  if (entry['format'] !== CACHE_ENTRY_FORMAT) return miss('corrupt', `cache entry format is not ${CACHE_ENTRY_FORMAT}`, path);
  if (entry['key'] !== key) return miss('corrupt', 'cache entry is stored under another key', path);
  if (!Object.hasOwn(entry, 'value')) return miss('corrupt', 'cache entry has no value', path);
  return { hit: true, value: entry['value'] };
}

function miss(code: CacheProblemCode, message: string, path: string | undefined): CacheMiss {
  return { hit: false, problem: path === undefined ? { code, message } : { code, message, path } };
}

async function readEntry(path: string, key: string, maxEntryBytes: number, dirs: readonly string[]): Promise<CacheLookup> {
  for (const dir of dirs) {
    const kind = await pathKind(dir);
    if (kind === 'missing') return { hit: false };
    if (kind !== 'dir') return miss('unreadable', notFolder(dir, kind), path);
  }
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { hit: false };
    if (code === 'ELOOP') return miss('unreadable', 'cache entry is a symbolic link', path);
    return miss('unreadable', `cannot open cache entry (${code ?? 'unknown error'})`, path);
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return miss('unreadable', 'cache entry is not a regular file', path);
    if (stats.size > maxEntryBytes) return miss('too-large', `cache entry is larger than ${maxEntryBytes} bytes`, path);
    const bytes = await readAtMost(handle, maxEntryBytes + 1);
    if (bytes.length > maxEntryBytes) return miss('too-large', `cache entry is larger than ${maxEntryBytes} bytes`, path);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return miss('corrupt', 'cache entry is not UTF-8', path);
    }
    return parseEntry(text, key, path);
  } catch (error) {
    return miss('unreadable', `cannot read cache entry (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`, path);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readAtMost(handle: Awaited<ReturnType<typeof open>>, limit: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < limit) {
    const chunk = Buffer.alloc(Math.min(1024 * 1024, limit - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
  }
  return Buffer.concat(chunks, total);
}

/** What `path` is, without following a symbolic link; `{ error }` when it cannot be checked. */
type PathKind = 'dir' | 'other' | 'missing' | { readonly error: string };

async function pathKind(path: string): Promise<PathKind> {
  try {
    return (await lstat(path)).isDirectory() ? 'dir' : 'other';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? 'missing' : { error: code ?? 'unknown error' };
  }
}

/** Why `dir` cannot be used as a cache folder. */
function notFolder(dir: string, kind: PathKind): string {
  return typeof kind === 'object' ? `cannot check ${dir} (${kind.error})` : `${dir} is not a folder (symbolic links are not followed)`;
}

async function ensureDir(harnessDir: string, dir: string): Promise<Result<void, ForgeError>> {
  for (const path of [harnessDir, dir]) {
    try {
      await mkdir(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        return err(new ForgeError('UPSTREAM', `cannot create the cache folder ${path}`, { cause: error }));
      }
    }
    const kind = await pathKind(path);
    if (kind !== 'dir') return err(new ForgeError('UPSTREAM', notFolder(path, kind)));
  }
  return ok(undefined);
}

async function writeEntry(dir: string, name: string, text: string): Promise<Result<void, ForgeError>> {
  const path = join(dir, name);
  const temp = join(dir, `.${name}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    const handle = await open(temp, 'wx', 0o644);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, path);
    return ok(undefined);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    return err(new ForgeError('UPSTREAM', `cannot write cache entry ${path}`, { cause: error }));
  }
}
