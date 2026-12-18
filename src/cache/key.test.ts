import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CACHE_KEY_FORMAT, CONFIG_HASH_FORMAT, MAX_CONFIG_FILES, MAX_JSON_DEPTH, MAX_KEY_FIELD_LENGTH, MAX_REPEAT, MAX_SETTINGS, cacheKey, canonicalJson } from './key.ts';
import type { CacheConfigFile, CacheKey, CacheKeyInput, CacheKeyIssue } from './key.ts';
import { parseTask } from '../tasks/model.ts';
import type { Task } from '../tasks/model.ts';

const COMMIT = 'a'.repeat(40);

const TASK_YAML = `id: fix-date-parsing
title: Parse ISO dates with offsets
prompt: |
  Fix parseDate.
repoRef: main
setup: npm ci
check:
  command: npm test
  expectExit: 0
timeoutSec: 900
tags:
  - dates
  - smoke
`;

function task(text = TASK_YAML): Task {
  const parsed = parseTask(text, 'harness/tasks/t.yml');
  assert.ok(parsed.ok, `expected a task: ${parsed.ok ? '' : JSON.stringify(parsed.issues)}`);
  return parsed.value;
}

function input(overrides: Partial<CacheKeyInput> = {}): CacheKeyInput {
  return {
    task: task(),
    commit: COMMIT,
    configFiles: [
      { path: 'CLAUDE.md', content: '# Rules\nBe brief.\n' },
      { path: '.claude/skills/pdf/SKILL.md', content: '---\nname: pdf\n---\n' },
    ],
    harness: { name: 'claude-code', version: '2.1.3' },
    model: 'claude-opus-4-1',
    ...overrides,
  };
}

function key(overrides: Partial<CacheKeyInput> = {}): CacheKey {
  const result = cacheKey(input(overrides));
  assert.ok(result.ok, `expected a key: ${result.ok ? '' : JSON.stringify(result.issues)}`);
  return result.value;
}

function issues(overrides: Partial<CacheKeyInput>): CacheKeyIssue[] {
  const result = cacheKey(input(overrides));
  assert.equal(result.ok, false, 'expected the key to be refused');
  return result.ok ? [] : [...result.issues];
}

const files = (entries: Record<string, string | Uint8Array>): CacheConfigFile[] =>
  Object.entries(entries).map(([path, content]) => ({ path, content }));
const sha = (data: string | Uint8Array): string => `sha256:${createHash('sha256').update(data).digest('hex')}`;

test('keys are sha256 hex and stable for the same input', () => {
  const first = key();
  assert.match(first.key, /^sha256:[0-9a-f]{64}$/);
  assert.match(first.configHash, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(first.key, first.configHash);
  assert.deepEqual(key(), first);
});

test('the key material is the documented canonical JSON', () => {
  const claude = '# Rules\n';
  const { key: actual, configHash } = key({ configFiles: files({ 'CLAUDE.md': claude }) });
  const config = `{"files":{"CLAUDE.md":"${sha(claude)}"},"format":"${CONFIG_HASH_FORMAT}"}`;
  assert.equal(configHash, sha(config));
  const material =
    `{"commit":"${COMMIT}","configHash":"${sha(config)}","format":"${CACHE_KEY_FORMAT}",` +
    '"harness":{"name":"claude-code","version":"2.1.3"},"model":"claude-opus-4-1","repeat":0,"settings":{},' +
    '"task":{"check":{"command":"npm test","expectExit":0},"id":"fix-date-parsing","prompt":"Fix parseDate.\\n","setup":"npm ci","timeoutSec":900}}';
  assert.equal(actual, sha(material));
  // Pinned (and checked with `sha256sum`) so that an accidental format change fails here; a
  // deliberate one bumps CACHE_KEY_FORMAT and this value.
  assert.equal(actual, 'sha256:d9e28a7519afefef7176b34246995e10f438bfdc5533034e2456843e897fa6b4');
});

test('key order and YAML formatting of the task do not change the key', () => {
  const reordered = `timeoutSec:   900
tags:
  - dates
  - smoke
check:
  expectExit: 0
  command: npm test
setup:     npm ci
repoRef: main
prompt: |
  Fix parseDate.
title: Parse ISO dates with offsets
id: fix-date-parsing
`;
  assert.equal(key({ task: task(reordered) }).key, key().key);
  const t = task();
  const shuffled: Task = { tags: t.tags, timeoutSec: t.timeoutSec, check: { expectExit: 0, command: 'npm test' }, setup: 'npm ci', prompt: t.prompt, repoRef: t.repoRef, title: t.title, id: t.id };
  assert.equal(key({ task: shuffled }).key, key().key);
});

test('config file order and harmless path spellings do not change the key', () => {
  const base = key({ configFiles: files({ 'CLAUDE.md': 'a', 'AGENTS.md': 'b', 'x/SKILL.md': 'c' }) });
  for (const configFiles of [
    files({ 'x/SKILL.md': 'c', 'AGENTS.md': 'b', 'CLAUDE.md': 'a' }),
    files({ './CLAUDE.md': 'a', 'AGENTS.md': 'b', 'x//SKILL.md': 'c' }),
    files({ 'CLAUDE.md': 'a', './AGENTS.md': 'b', 'x\\SKILL.md': 'c' }),
  ]) {
    assert.deepEqual(key({ configFiles }), base);
  }
});

test('text and its UTF-8 bytes give the same key; byte views are hashed exactly', () => {
  const text = 'Règles 😀\n';
  const bytes = new TextEncoder().encode(text);
  const base = key({ configFiles: files({ 'CLAUDE.md': text }) });
  assert.deepEqual(key({ configFiles: files({ 'CLAUDE.md': bytes }) }), base);
  assert.deepEqual(key({ configFiles: files({ 'CLAUDE.md': Buffer.from(text) }) }), base);
  const padded = new Uint8Array([0xff, ...bytes, 0xff]).subarray(1, bytes.length + 1);
  assert.deepEqual(key({ configFiles: files({ 'CLAUDE.md': padded }) }), base);
  // Bytes that are not UTF-8 are kept exact, not decoded.
  assert.notEqual(key({ configFiles: files({ 'CLAUDE.md': new Uint8Array([0xff]) }) }).key, key({ configFiles: files({ 'CLAUDE.md': new Uint8Array([0xfe]) }) }).key);
});

test('any change to config content changes the key, whitespace included', () => {
  const content = '# Rules\nBe brief.\n';
  const base = key({ configFiles: files({ 'CLAUDE.md': content }) });
  const variants = [
    '# Rules\nBe brief!\n',
    '# Rules\nBe brief.\n\n',
    '# Rules\nBe brief. \n',
    '# Rules \nBe brief.\n',
    '#  Rules\nBe brief.\n',
    '# Rules\r\nBe brief.\r\n',
    '\uFEFF# Rules\nBe brief.\n',
    '# Rules\tBe brief.\n',
    '',
  ];
  const keys = new Set([base.key]);
  for (const variant of variants) {
    const changed = key({ configFiles: files({ 'CLAUDE.md': variant }) });
    assert.notEqual(changed.configHash, base.configHash, JSON.stringify(variant));
    keys.add(changed.key);
  }
  assert.equal(keys.size, variants.length + 1);
});

test('Unicode is not normalised', () => {
  const nfc = key({ configFiles: files({ 'CLAUDE.md': 'caf\u00e9' }) });
  const nfd = key({ configFiles: files({ 'CLAUDE.md': 'cafe\u0301' }) });
  assert.notEqual(nfc.key, nfd.key);
  assert.notEqual(key({ configFiles: files({ 'caf\u00e9.md': 'x' }) }).key, key({ configFiles: files({ 'cafe\u0301.md': 'x' }) }).key);
  assert.notEqual(key({ configFiles: files({ 'CLAUDE.md': 'x' }) }).key, key({ configFiles: files({ 'claude.md': 'x' }) }).key);
});

test('which file holds which content, and empty versus absent files, matter', () => {
  const base = key({ configFiles: files({ 'CLAUDE.md': 'a', 'AGENTS.md': 'b' }) });
  assert.notEqual(key({ configFiles: files({ 'CLAUDE.md': 'b', 'AGENTS.md': 'a' }) }).key, base.key);
  assert.notEqual(key({ configFiles: files({ 'CLAUDE.md': 'a', 'AGENTS.md': 'b', 'x.md': '' }) }).key, base.key);
  assert.notEqual(key({ configFiles: files({ 'CLAUDE.md': 'a' }) }).key, base.key);
  assert.match(key({ configFiles: [] }).key, /^sha256:/);
  assert.notEqual(key({ configFiles: [] }).key, key({ configFiles: files({ 'CLAUDE.md': '' }) }).key);
});

test('prototype-like paths are ordinary paths', () => {
  const keys = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'x'].map((path) => key({ configFiles: files({ [path]: 'same' }) }).key);
  assert.equal(new Set(keys).size, keys.length);
  const proto = key({ configFiles: [{ path: '__proto__', content: 'a' }, { path: 'CLAUDE.md', content: 'b' }] });
  assert.notEqual(proto.key, key({ configFiles: [{ path: '__proto__', content: 'z' }, { path: 'CLAUDE.md', content: 'b' }] }).key);
  assert.notEqual(proto.key, key({ configFiles: files({ 'CLAUDE.md': 'b' }) }).key);
});

test('each run-relevant task field, the commit, the harness and the model change the key', () => {
  const base = key().key;
  const t = task();
  const changes: Partial<CacheKeyInput>[] = [
    { task: { ...t, id: 'other-task' } },
    { task: { ...t, prompt: `${t.prompt} ` } },
    { task: { ...t, setup: 'npm install' } },
    { task: { ...t, setup: '' } },
    { task: { ...t, check: { command: 'npm test ', expectExit: 0 } } },
    { task: { ...t, check: { command: 'npm test', expectExit: 1 } } },
    { task: { ...t, timeoutSec: 901 } },
    { commit: 'b'.repeat(40) },
    { commit: 'a'.repeat(64) },
    { harness: { name: 'codex', version: '2.1.3' } },
    { harness: { name: 'claude-code', version: '2.1.4' } },
    { model: 'claude-sonnet-4-5' },
  ];
  const keys = new Set([base]);
  for (const change of changes) keys.add(key(change).key);
  const { setup: _setup, ...noSetup } = t;
  keys.add(key({ task: noSetup }).key);
  assert.equal(keys.size, changes.length + 2);
  // Undefined setup is the same as no setup.
  assert.equal(key({ task: { ...noSetup, setup: undefined } as unknown as Task }).key, key({ task: noSetup }).key);
});

test('each repeat of a run has its own key; repeat 0 is the default', () => {
  const keys = new Set([0, 1, 2, MAX_REPEAT].map((repeat) => key({ repeat }).key));
  assert.equal(keys.size, 4);
  assert.equal(key({ repeat: 0 }).key, key().key);
  for (const repeat of [-1, 0.5, MAX_REPEAT + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(
      issues({ repeat }).map((issue) => issue.message),
      [`"repeat" must be a whole number from 0 to ${MAX_REPEAT}`],
      String(repeat),
    );
  }
  assert.throws(() => cacheKey({ ...input(), repeat: '1' as unknown as number }), TypeError);
});

test('runner settings change the key; their order does not', () => {
  const base = key({ settings: { maxTurns: 30, budgetUsd: 2, tools: 'Read,Edit' } }).key;
  assert.equal(key({ settings: { tools: 'Read,Edit', budgetUsd: 2, maxTurns: 30 } }).key, base);
  const changed = [
    { maxTurns: 31, budgetUsd: 2, tools: 'Read,Edit' },
    { maxTurns: '30', budgetUsd: 2, tools: 'Read,Edit' },
    { maxTurns: 30, budgetUsd: 2, tools: 'Read,Edit,Bash' },
    { maxTurns: 30, budgetUsd: 2, tools: 'Read,Edit', verbose: false },
    { maxTurns: 30, tools: 'Read,Edit' },
  ];
  const keys = new Set([base, key().key, ...changed.map((settings) => key({ settings }).key)]);
  assert.equal(keys.size, changed.length + 2);
  assert.equal(key({ settings: {} }).key, key().key);
  // A setting named like a prototype key is an ordinary setting.
  assert.notEqual(key({ settings: JSON.parse('{"__proto__":1}') }).key, key().key);
});

test('invalid runner settings are reported by position, never echoing them', () => {
  const found = issues({ settings: { ok: 1, '': 1, 'bad\u200b': 1, nan: Number.NaN, obj: {} as unknown as string, lone: '\uD800' } });
  assert.deepEqual(
    found.map((issue) => issue.message),
    [
      'setting 2 has an empty, overlong or invalid name',
      'setting 3 has an empty, overlong or invalid name',
      'setting 4 must be a string with no unpaired surrogates, a finite number or a boolean',
      'setting 5 must be a string with no unpaired surrogates, a finite number or a boolean',
      'setting 6 must be a string with no unpaired surrogates, a finite number or a boolean',
    ],
  );
  const many = Object.fromEntries(Array.from({ length: MAX_SETTINGS + 1 }, (_, i) => [`s${i}`, i]));
  assert.deepEqual(issues({ settings: many }).map((issue) => issue.message), [`${MAX_SETTINGS + 1} settings given; the limit is ${MAX_SETTINGS}`]);
  assert.throws(() => cacheKey({ ...input(), settings: [] as unknown as Record<string, number> }), TypeError);
});

test('field boundaries cannot be shifted to forge a key', () => {
  assert.notEqual(key({ harness: { name: 'a b', version: 'c' } }).key, key({ harness: { name: 'a', version: 'b c' } }).key);
  assert.notEqual(key({ harness: { name: 'm', version: 'v' }, model: 'x' }).key, key({ harness: { name: 'x', version: 'v' }, model: 'm' }).key);
});

test('title, tags and repoRef do not change the key', () => {
  const t = task();
  const base = key().key;
  assert.equal(key({ task: { ...t, title: 'Renamed' } }).key, base);
  assert.equal(key({ task: { ...t, tags: [] } }).key, base);
  assert.equal(key({ task: { ...t, tags: ['smoke', 'dates', 'new'] } }).key, base);
  assert.equal(key({ task: { ...t, repoRef: COMMIT } }).key, base);
});

test('extra properties on a task object are ignored', () => {
  const extra = { ...task(), notes: 'not part of the model' } as Task;
  assert.equal(key({ task: extra }).key, key().key);
});

test('invalid fields are reported together', () => {
  const found = issues({ commit: 'abc123', model: '', harness: { name: ' claude-code', version: 'x'.repeat(MAX_KEY_FIELD_LENGTH + 1) } });
  assert.deepEqual(
    found.map((issue) => issue.message),
    [
      '"commit" must be a full commit id: 40 or 64 lowercase hex digits',
      '"harness.name" starts or ends with whitespace',
      `"harness.version" is ${MAX_KEY_FIELD_LENGTH + 1} characters; the limit is ${MAX_KEY_FIELD_LENGTH}`,
      '"model" is empty',
    ],
  );
  assert.ok(found.every((issue) => issue.code === 'invalid-field' && issue.index === undefined));
});

test('commit ids must be full and lowercase', () => {
  for (const commit of ['A'.repeat(40), 'a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'g'.repeat(40), `${'a'.repeat(40)}\n`, 'main', '']) {
    assert.equal(issues({ commit })[0]?.code, 'invalid-field', JSON.stringify(commit));
  }
});

test('names with control or invisible characters are refused without echoing them', () => {
  for (const model of ['opus\n', 'op\u0000us', 'op\u200Bus', 'op\u202Eus', 'opus\u2028', 'op\uD800us', 'opus ', '\topus']) {
    const [issue] = issues({ model });
    assert.equal(issue?.code, 'invalid-field', JSON.stringify(model));
    assert.ok(!issue?.message.includes('op'), issue?.message);
  }
  assert.equal(issues({ model: 'op\u200Bus' })[0]?.message, '"model" contains the control or invisible character U+200B');
});

test('task text with unpaired surrogates is refused', () => {
  const [issue] = issues({ task: { ...task(), prompt: 'fix \uDC00 this' } });
  assert.deepEqual(issue, { code: 'invalid-field', message: '"task.prompt" is not valid Unicode (it has an unpaired surrogate)' });
});

test('invalid config paths are refused by position, never echoing the path', () => {
  const cases: [string, string][] = [
    ['/etc/CLAUDE.md', 'config file 1 has an absolute path; paths are relative to the repository root'],
    ['\\\\server\\share', 'config file 1 has an absolute path; paths are relative to the repository root'],
    ['C:/repo/CLAUDE.md', 'config file 1 has an absolute path; paths are relative to the repository root'],
    ['', 'config file 1 has an empty path'],
    ['./', 'config file 1 has an empty path'],
    ['../CLAUDE.md', 'config file 1 has a path with a ".." segment'],
    ['a/../../CLAUDE.md', 'config file 1 has a path with a ".." segment'],
    ['CLAUDE\n.md', 'config file 1 has a path with the control or invisible character U+000A'],
    ['CLAUDE\u202E.md', 'config file 1 has a path with the control or invisible character U+202E'],
    ['CLAUDE\uD800.md', 'config file 1 has a path with the control or invisible character U+D800'],
    ['a'.repeat(5000), 'config file 1 has a path longer than 4096 characters'],
  ];
  for (const [path, message] of cases) {
    assert.deepEqual(issues({ configFiles: [{ path, content: 'x' }] }), [{ code: 'invalid-path', index: 0, message }], JSON.stringify(path));
  }
  // `..` inside a name is fine.
  assert.match(key({ configFiles: files({ 'a..b/CLAUDE.md': 'x', '...md': 'y' }) }).key, /^sha256:/);
});

test('duplicate paths after normalisation are refused', () => {
  const found = issues({ configFiles: files({ 'CLAUDE.md': 'a', 'AGENTS.md': 'b', './CLAUDE.md': 'c', 'x\\y.md': 'd', 'x/y.md': 'e' }) });
  assert.deepEqual(found, [
    { code: 'duplicate-path', index: 2, message: 'config file 3 has the same path as config file 1' },
    { code: 'duplicate-path', index: 4, message: 'config file 5 has the same path as config file 4' },
  ]);
  // Same content does not make a duplicate acceptable.
  assert.equal(issues({ configFiles: [{ path: 'CLAUDE.md', content: 'a' }, { path: 'CLAUDE.md', content: 'a' }] })[0]?.code, 'duplicate-path');
});

test('config text with unpaired surrogates is refused, bytes are not', () => {
  const found = issues({ configFiles: [{ path: 'CLAUDE.md', content: 'ok' }, { path: 'AGENTS.md', content: 'bad \uD83D' }] });
  assert.deepEqual(found, [{ code: 'invalid-content', index: 1, message: 'config file 2 is not valid Unicode (it has an unpaired surrogate); pass its bytes instead' }]);
  assert.match(key({ configFiles: files({ 'AGENTS.md': new Uint8Array([0xed, 0xa0, 0xbd]) }) }).key, /^sha256:/);
});

test('every problem in every config file is reported', () => {
  const found = issues({ commit: 'x', configFiles: [{ path: '../a', content: '\uD800' }, { path: 'ok.md', content: 'fine' }, { path: '/b', content: 'y' }] });
  assert.deepEqual(found.map((issue) => [issue.code, issue.index]), [['invalid-field', undefined], ['invalid-path', 0], ['invalid-content', 0], ['invalid-path', 2]]);
});

test('too many config files are refused before hashing', () => {
  const many = Array.from({ length: MAX_CONFIG_FILES + 1 }, (_, i) => ({ path: `f${i}.md`, content: '' }));
  assert.deepEqual(issues({ configFiles: many }), [{ code: 'too-many-files', message: `${MAX_CONFIG_FILES + 1} config files given; the limit is ${MAX_CONFIG_FILES}` }]);
  assert.match(key({ configFiles: many.slice(1) }).key, /^sha256:/);
});

test('large config files are hashed', () => {
  const big = 'x'.repeat(8 * 1024 * 1024);
  assert.notEqual(key({ configFiles: files({ 'CLAUDE.md': big }) }).key, key({ configFiles: files({ 'CLAUDE.md': `${big}y` }) }).key);
});

test('wrong types are caller bugs and throw', () => {
  assert.throws(() => cacheKey({ ...input(), commit: 1 as unknown as string }), TypeError);
  assert.throws(() => cacheKey({ ...input(), model: null as unknown as string }), TypeError);
  assert.throws(() => cacheKey({ ...input(), configFiles: [{ path: 1 as unknown as string, content: '' }] }), TypeError);
  assert.throws(() => cacheKey({ ...input(), configFiles: [{ path: 'a', content: [1] as unknown as string }] }), TypeError);
  assert.throws(() => cacheKey({ ...input(), task: { ...task(), timeoutSec: Number.NaN } }), TypeError);
  assert.throws(() => cacheKey({ ...input(), task: { ...task(), prompt: undefined as unknown as string } }), TypeError);
});

// canonicalJson

test('canonicalJson: key order and formatting whitespace do not matter', () => {
  const compact = '{"b":[1,2,{"y":true,"x":null}],"a":"s","c":{"e":1.5,"d":-2}}';
  const pretty = `{
    "c" : { "d" : -2, "e" : 1.50 },
    "a" : "s",
    "b" : [ 1 , 2 , { "x" : null , "y" : true } ]
  }`;
  const expected = '{"a":"s","b":[1,2,{"x":null,"y":true}],"c":{"d":-2,"e":1.5}}';
  assert.equal(canonicalJson(JSON.parse(compact)), expected);
  assert.equal(canonicalJson(JSON.parse(pretty)), expected);
  // Whitespace inside strings is content.
  assert.notEqual(canonicalJson({ a: 's ' }), canonicalJson({ a: 's' }));
  // Arrays keep their order.
  assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]));
});

test('canonicalJson: keys sort by UTF-16 code units, as RFC 8785 does', () => {
  const value = { b: 1, a: 2, B: 3, '\uFFFF': 4, '\u{1F600}': 5, '10': 6, '9': 7, '': 8, é: 9 };
  assert.equal(canonicalJson(value), '{"":8,"10":6,"9":7,"B":3,"a":2,"b":1,"é":9,"😀":5,"\uFFFF":4}');
});

test('canonicalJson: numbers and strings follow JSON.stringify', () => {
  const table: [unknown, string][] = [
    [0, '0'],
    [-0, '0'],
    [1.0, '1'],
    [-1.25, '-1.25'],
    [0.1 + 0.2, '0.30000000000000004'],
    [1e21, '1e+21'],
    [1e-7, '1e-7'],
    [Number.MAX_SAFE_INTEGER, '9007199254740991'],
    [Number.MIN_VALUE, '5e-324'],
    ['a"b\\c\n\u0001\u007F', '"a\\"b\\\\c\\n\\u0001\u007F"'],
    ['\u2028é😀', '"\u2028é😀"'],
    [true, 'true'],
    [null, 'null'],
    [[], '[]'],
    [{}, '{}'],
  ];
  for (const [value, expected] of table) assert.equal(canonicalJson(value), expected, String(expected));
});

test('canonicalJson: own __proto__ keys and null-prototype objects are plain data', () => {
  const parsed: unknown = JSON.parse('{"__proto__":{"x":1},"a":2}');
  assert.equal(canonicalJson(parsed), '{"__proto__":{"x":1},"a":2}');
  assert.equal(canonicalJson(Object.fromEntries([['__proto__', 'p'], ['constructor', 'c']])), '{"__proto__":"p","constructor":"c"}');
  const bare = Object.create(null) as Record<string, unknown>;
  bare['k'] = 'v';
  assert.equal(canonicalJson(bare), '{"k":"v"}');
  // Inherited properties are not data.
  assert.equal(canonicalJson(Object.assign(Object.create(null), { a: 1 })), '{"a":1}');
});

test('canonicalJson: shared references are fine, cycles are not', () => {
  const shared = { x: 1 };
  assert.equal(canonicalJson({ a: shared, b: [shared, shared] }), '{"a":{"x":1},"b":[{"x":1},{"x":1}]}');
  const cycle: Record<string, unknown> = {};
  cycle['self'] = cycle;
  assert.throws(() => canonicalJson(cycle), /cycle at \$\["self"\]/);
  const list: unknown[] = [];
  list.push([list]);
  assert.throws(() => canonicalJson(list), /cycle/);
});

test('canonicalJson: refuses values it cannot encode exactly', () => {
  class Point {
    x = 1;
  }
  const holey = [1, , 3];
  const table: [unknown, RegExp][] = [
    [undefined, /undefined/],
    [{ a: undefined }, /undefined at \$\["a"\]/],
    [[undefined], /undefined at \$\[0\]/],
    [() => 1, /function/],
    [{ toJSON: () => 'x' }, /function/],
    [Symbol('s'), /symbol/],
    [10n, /bigint/],
    [Number.NaN, /NaN/],
    [Number.POSITIVE_INFINITY, /Infinity/],
    [Number.NEGATIVE_INFINITY, /-Infinity/],
    ['\uD800', /unpaired surrogate/],
    [{ '\uDC00': 1 }, /unpaired surrogate/],
    [holey, /hole at \$\[1\]/],
    [new Date(0), /non-plain object \(Date\)/],
    [new Map(), /non-plain object \(Map\)/],
    [new Set(), /non-plain object/],
    [new Point(), /non-plain object \(Point\)/],
    [Object('s'), /non-plain object/],
    [new Uint8Array(1), /non-plain object/],
    [{ [Symbol('k')]: 1 }, /symbol keys/],
    [Object.assign([1, 2], { extra: 'x' }), /non-index properties at \$/],
    [{ list: Object.assign([1], { '01': 2 }) }, /non-index properties at \$\["list"\]/],
    [Object.defineProperty({ a: 1 }, 'hidden', { value: 1 }), /non-enumerable properties at \$/],
  ];
  for (const [value, pattern] of table) assert.throws(() => canonicalJson(value), (error: unknown) => error instanceof TypeError && pattern.test(error.message), String(pattern));
});

test('canonicalJson: nesting is limited', () => {
  const nest = (depth: number): unknown => {
    let value: unknown = 0;
    for (let i = 0; i < depth; i++) value = [value];
    return value;
  };
  assert.equal(canonicalJson(nest(MAX_JSON_DEPTH)), `${'['.repeat(MAX_JSON_DEPTH)}0${']'.repeat(MAX_JSON_DEPTH)}`);
  assert.throws(() => canonicalJson(nest(MAX_JSON_DEPTH + 1)), /deeper than/);
  assert.throws(() => canonicalJson(nest(100_000)), /deeper than/);
});
