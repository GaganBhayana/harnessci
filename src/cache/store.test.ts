import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CACHE_DIR, CACHE_ENTRY_FORMAT, createFileResultCache, createMemoryResultCache } from './store.ts';
import type { CacheLookup, ResultCache } from './store.ts';
import { cacheKey } from './key.ts';
import { parseTask } from '../tasks/model.ts';

const KEY = `sha256:${'a'.repeat(64)}`;
const OTHER = `sha256:${'b'.repeat(64)}`;
const RUN = { agent: { status: 'completed', exitCode: 0, wallTimeMs: 1200 }, check: { status: 'passed', outputTail: 'ok\n' }, costUsd: 0.25 };

async function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'harnessci-cache-test-')));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function lookup(cache: ResultCache, key: string): Promise<CacheLookup> {
  const result = await cache.get(key);
  assert.ok(result.ok, `expected a lookup: ${result.ok ? '' : result.error.message}`);
  return result.value;
}

async function store(cache: ResultCache, key: string, value: unknown): Promise<void> {
  const result = await cache.set(key, value);
  assert.ok(result.ok, `expected the write to succeed: ${result.ok ? '' : result.error.message}`);
}

const entryPath = (root: string, key: string): string => join(root, CACHE_DIR, `${key.slice('sha256:'.length)}.json`);

const implementations: [string, (root: string) => ResultCache][] = [
  ['file', (root) => createFileResultCache({ root })],
  ['memory', () => createMemoryResultCache()],
];

for (const [name, make] of implementations) {
  test(`${name}: a stored run is a hit, other keys are misses`, async () => {
    await withRoot(async (root) => {
      const cache = make(root);
      assert.deepEqual(await lookup(cache, KEY), { hit: false });
      await store(cache, KEY, RUN);
      assert.deepEqual(await lookup(cache, KEY), { hit: true, value: RUN });
      assert.deepEqual(await lookup(cache, OTHER), { hit: false });
    });
  });

  test(`${name}: get returns a fresh copy and set replaces`, async () => {
    await withRoot(async (root) => {
      const cache = make(root);
      const value = { list: [1, 2], nested: { a: null } };
      await store(cache, KEY, value);
      value.list.push(3);
      const first = await lookup(cache, KEY);
      assert.deepEqual(first, { hit: true, value: { list: [1, 2], nested: { a: null } } });
      ((first as { value: { list: number[] } }).value.list).push(4);
      assert.deepEqual(await lookup(cache, KEY), { hit: true, value: { list: [1, 2], nested: { a: null } } });
      await store(cache, KEY, 'second');
      assert.deepEqual(await lookup(cache, KEY), { hit: true, value: 'second' });
      await store(cache, KEY, null);
      assert.deepEqual(await lookup(cache, KEY), { hit: true, value: null });
    });
  });

  test(`${name}: keys that are not sha256 hex are refused and never touch the disk`, async () => {
    await withRoot(async (root) => {
      const cache = make(root);
      const bad: unknown[] = [
        '',
        'a'.repeat(64),
        `sha256:${'a'.repeat(63)}`,
        `sha256:${'a'.repeat(65)}`,
        `sha256:${'A'.repeat(64)}`,
        `sha1:${'a'.repeat(40)}`,
        `sha256:${'a'.repeat(64)}\n`,
        `sha256:../../../${'a'.repeat(55)}`,
        `sha256:${'a'.repeat(60)}/../`,
        '../../etc/passwd',
        `sha256:..%2f${'a'.repeat(59)}`,
        `/tmp/sha256:${'a'.repeat(64)}`,
        `sha256:${'a'.repeat(64)}/x`,
        `sha256:${'a'.repeat(63)}\0`,
        42,
        null,
      ];
      for (const key of bad) {
        const got = await cache.get(key as string);
        assert.equal(got.ok, false, JSON.stringify(key));
        assert.equal(got.ok ? '' : got.error.code, 'INVALID_INPUT');
        const put = await cache.set(key as string, RUN);
        assert.equal(put.ok, false, JSON.stringify(key));
        assert.equal(put.ok ? '' : put.error.code, 'INVALID_INPUT');
      }
      assert.deepEqual(await readdir(root), []);
    });
  });

  test(`${name}: values that are not plain JSON are refused`, async () => {
    await withRoot(async (root) => {
      const cache = make(root);
      const cyclic: Record<string, unknown> = {};
      cyclic['self'] = cyclic;
      for (const value of [undefined, Number.NaN, Infinity, 1n, () => 1, new Date(0), new Map(), cyclic, { a: undefined }, [1, , 3]]) {
        const put = await cache.set(KEY, value);
        assert.equal(put.ok, false, String(value));
        assert.equal(put.ok ? '' : put.error.code, 'INVALID_INPUT');
      }
      assert.deepEqual(await lookup(cache, KEY), { hit: false });
    });
  });
}

test('file: one JSON file per run under .harnessci/cache, keyed by the hex digits', async () => {
  await withRoot(async (root) => {
    const cache = createFileResultCache({ root });
    await store(cache, KEY, RUN);
    await store(cache, OTHER, { other: true });
    assert.deepEqual((await readdir(join(root, CACHE_DIR))).sort(), [`${'a'.repeat(64)}.json`, `${'b'.repeat(64)}.json`]);
    const entry: unknown = JSON.parse(await readFile(entryPath(root, KEY), 'utf8'));
    assert.deepEqual(entry, { format: CACHE_ENTRY_FORMAT, key: KEY, value: RUN });
    // A second cache over the same root (a later process) sees the entry.
    assert.deepEqual(await lookup(createFileResultCache({ root }), KEY), { hit: true, value: RUN });
  });
});

test('file: works with a real HC-010 key', async () => {
  await withRoot(async (root) => {
    const task = parseTask('id: t\ntitle: T\nprompt: Do it.\nrepoRef: main\ncheck:\n  command: npm test\n', 't.yml');
    assert.ok(task.ok);
    const made = cacheKey({ task: task.value, commit: 'c'.repeat(40), configFiles: [], harness: { name: 'claude-code', version: '2.1.3' }, model: 'm' });
    assert.ok(made.ok);
    const cache = createFileResultCache({ root });
    await store(cache, made.value.key, RUN);
    assert.deepEqual(await lookup(cache, made.value.key), { hit: true, value: RUN });
  });
});

test('file: corrupt entries are misses with a reported problem, and the next set repairs them', async () => {
  await withRoot(async (root) => {
    const cache = createFileResultCache({ root });
    await store(cache, KEY, RUN);
    const path = entryPath(root, KEY);
    const secret = 'ghp_SECRETSECRETSECRET';
    const cases: [string | Uint8Array, RegExp][] = [
      [`{"format":"${CACHE_ENTRY_FORMAT}","key":"${KEY}","value":{"cut`, /not valid JSON/],
      ['', /not valid JSON/],
      [`${secret} not json`, /not valid JSON/],
      ['[1,2]', /not a JSON object/],
      ['"text"', /not a JSON object/],
      [`{"format":"harnessci-result-v0","key":"${KEY}","value":1}`, /format/],
      [`{"key":"${KEY}","value":1}`, /format/],
      [`{"format":"${CACHE_ENTRY_FORMAT}","key":"${OTHER}","value":1}`, /another key/],
      [`{"format":"${CACHE_ENTRY_FORMAT}","key":"${KEY}"}`, /no value/],
      [new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]), /not UTF-8/],
    ];
    for (const [content, message] of cases) {
      await writeFile(path, content);
      const got = await lookup(cache, KEY);
      assert.equal(got.hit, false);
      const problem = got.hit ? undefined : got.problem;
      assert.equal(problem?.code, 'corrupt', String(content));
      assert.match(problem?.message ?? '', message);
      assert.equal(problem?.path, path);
      assert.ok(!JSON.stringify(problem).includes(secret), 'problems never quote the entry');
    }
    await store(cache, KEY, RUN);
    assert.deepEqual(await lookup(cache, KEY), { hit: true, value: RUN });
  });
});

test('file: unreadable entries (a folder, a symbolic link) are misses with a reported problem', async () => {
  await withRoot(async (root) => {
    const cache = createFileResultCache({ root });
    await store(cache, OTHER, RUN);
    const path = entryPath(root, KEY);
    await mkdir(path);
    const asDir = await lookup(cache, KEY);
    assert.equal(asDir.hit ? '' : asDir.problem?.code, 'unreadable');
    // A folder is never removed, so writes for that key fail (and the run is not cached) until it is.
    const overDir = await cache.set(KEY, RUN);
    assert.equal(overDir.ok ? '' : overDir.error.code, 'UPSTREAM');
    assert.deepEqual(await readdir(path), [], 'the folder is left alone');
    assert.deepEqual((await readdir(join(root, CACHE_DIR))).sort(), [`${'a'.repeat(64)}.json`, `${'b'.repeat(64)}.json`], 'no temporary file left');
    await rm(path, { recursive: true });

    // A link to a valid entry elsewhere is still not followed.
    const outside = join(root, 'outside.json');
    await writeFile(outside, JSON.stringify({ format: CACHE_ENTRY_FORMAT, key: KEY, value: 'planted' }));
    await symlink(outside, path);
    const asLink = await lookup(cache, KEY);
    assert.equal(asLink.hit, false);
    assert.equal(asLink.hit ? '' : asLink.problem?.code, 'unreadable');
    assert.match(asLink.hit ? '' : asLink.problem?.message ?? '', /symbolic link/);

    // Writing replaces the link itself and leaves its target alone.
    await store(cache, KEY, RUN);
    assert.deepEqual(await lookup(cache, KEY), { hit: true, value: RUN });
    assert.match(await readFile(outside, 'utf8'), /planted/);
  });
});

test('file: entries over the size limit are not written, and are misses when found', async () => {
  await withRoot(async (root) => {
    const cache = createFileResultCache({ root, maxEntryBytes: 200 });
    await store(cache, KEY, 'small');
    const put = await cache.set(OTHER, 'x'.repeat(300));
    assert.equal(put.ok ? '' : put.error.code, 'INVALID_INPUT');
    assert.deepEqual(await lookup(cache, OTHER), { hit: false });
    await writeFile(entryPath(root, KEY), JSON.stringify({ format: CACHE_ENTRY_FORMAT, key: KEY, value: 'y'.repeat(300) }));
    const big = await lookup(cache, KEY);
    assert.equal(big.hit ? '' : big.problem?.code, 'too-large');
    assert.throws(() => createFileResultCache({ root, maxEntryBytes: 0 }), TypeError);
    assert.throws(() => createFileResultCache({ root: '' }), TypeError);
  });
});

test('file: an entry of exactly maxEntryBytes is written and read; one byte more is not', async () => {
  await withRoot(async (root) => {
    const maxEntryBytes = 300;
    const cache = createFileResultCache({ root, maxEntryBytes });
    const overhead = Buffer.byteLength(JSON.stringify({ format: CACHE_ENTRY_FORMAT, key: KEY, value: '' }));
    // A two-byte character, so the limit is counted in UTF-8 bytes, not string length.
    const exact = `é${'x'.repeat(maxEntryBytes - overhead - 2)}`;
    await store(cache, KEY, exact);
    assert.equal((await readFile(entryPath(root, KEY))).length, maxEntryBytes);
    assert.deepEqual(await lookup(cache, KEY), { hit: true, value: exact });
    const put = await cache.set(OTHER, `${exact}x`);
    assert.equal(put.ok ? '' : put.error.code, 'INVALID_INPUT');
    await writeFile(entryPath(root, KEY), JSON.stringify({ format: CACHE_ENTRY_FORMAT, key: KEY, value: `${exact}x` }));
    const over = await lookup(cache, KEY);
    assert.equal(over.hit ? '' : over.problem?.code, 'too-large');
  });
});

test('file: a cache folder that cannot be checked is reported with the reason, not as a symbolic link', async () => {
  await withRoot(async (root) => {
    const loop = join(root, 'loop');
    await symlink(loop, loop);
    const tooLong = join(root, 'x'.repeat(300));
    for (const [badRoot, code] of [[loop, 'ELOOP'], [tooLong, 'ENAMETOOLONG']] as const) {
      const got = await lookup(createFileResultCache({ root: badRoot }), KEY);
      assert.equal(got.hit ? '' : got.problem?.code, 'unreadable', code);
      assert.match(got.hit ? '' : got.problem?.message ?? '', new RegExp(`^cannot check .*\\(${code}\\)$`));
      const put = await createFileResultCache({ root: badRoot }).set(KEY, RUN);
      assert.equal(put.ok ? '' : put.error.code, 'UPSTREAM', code);
    }
  });
});

test('file: concurrent writes of the same key leave one complete entry and no temporary files', async () => {
  await withRoot(async (root) => {
    const values = Array.from({ length: 40 }, (_, i) => ({ writer: i, filler: String(i).repeat(5000) }));
    const caches = values.map(() => createFileResultCache({ root }));
    const reads: Promise<CacheLookup>[] = [];
    const writes = values.map(async (value, i) => {
      const put = await (caches[i] as ResultCache).set(KEY, value);
      reads.push(lookup(caches[i] as ResultCache, KEY));
      return put;
    });
    for (const put of await Promise.all(writes)) assert.ok(put.ok, put.ok ? '' : put.error.message);
    // Every read during the writes saw some writer's whole value, never a partial file.
    for (const read of await Promise.all(reads)) {
      assert.equal(read.hit, true);
      assert.ok(values.some((value) => isDeepStrictEqual(value, (read as { value: unknown }).value)));
    }
    const final = await lookup(createFileResultCache({ root }), KEY);
    assert.ok(final.hit && values.some((value) => isDeepStrictEqual(value, final.value)));
    assert.deepEqual(await readdir(join(root, CACHE_DIR)), [`${'a'.repeat(64)}.json`]);
  });
});

test('file: a missing cache folder is a plain miss and is created on the first write', async () => {
  await withRoot(async (root) => {
    const cache = createFileResultCache({ root });
    assert.deepEqual(await lookup(cache, KEY), { hit: false });
    assert.deepEqual(await readdir(root), []);
    await mkdir(join(root, '.harnessci'));
    assert.deepEqual(await lookup(cache, KEY), { hit: false });
    await store(cache, KEY, RUN);
    assert.deepEqual(await lookup(cache, KEY), { hit: true, value: RUN });
  });
});

test('file: a symbolic link for .harnessci or the cache folder is refused, not followed', async () => {
  for (const linked of ['.harnessci', CACHE_DIR]) {
    await withRoot(async (root) => {
      const elsewhere = join(root, 'elsewhere');
      await mkdir(elsewhere);
      if (linked === CACHE_DIR) await mkdir(join(root, '.harnessci'));
      await symlink(elsewhere, join(root, linked));
      const cache = createFileResultCache({ root });
      const put = await cache.set(KEY, RUN);
      assert.equal(put.ok ? '' : put.error.code, 'UPSTREAM', linked);
      assert.match(put.ok ? '' : put.error.message, /symbolic links are not followed/);
      assert.deepEqual(await readdir(elsewhere), [], 'nothing written through the link');
      // A planted entry behind the link is not read either.
      const hex = 'a'.repeat(64);
      const target = linked === CACHE_DIR ? elsewhere : join(elsewhere, 'cache');
      await mkdir(target, { recursive: true });
      await writeFile(join(target, `${hex}.json`), JSON.stringify({ format: CACHE_ENTRY_FORMAT, key: KEY, value: 'planted' }));
      const got = await lookup(cache, KEY);
      assert.equal(got.hit, false, linked);
      assert.equal(got.hit ? '' : got.problem?.code, 'unreadable');
    });
  }
});

test('file: a write that cannot happen is an UPSTREAM error, not a throw', async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, '.harnessci'), 'a file, not a folder');
    const put = await createFileResultCache({ root }).set(KEY, RUN);
    assert.equal(put.ok ? '' : put.error.code, 'UPSTREAM');
  });
});
