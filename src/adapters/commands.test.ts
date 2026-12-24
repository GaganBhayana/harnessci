import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok } from 'forge-core';
import { MAX_OUTPUT_TAIL, checkEnvAllowlist, commandEnv, hideSecrets, maskedTail, withRunHome } from './commands.ts';

describe('checkEnvAllowlist', () => {
  it('accepts plain names', () => {
    checkEnvAllowlist(['PATH', 'LANG', 'HTTPS_PROXY', 'NODE_OPTIONS']);
  });
  it('refuses malformed and secret-looking names', () => {
    for (const name of ['', 'A=B', '1X', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'AWS_ACCESS_KEY_ID', 'ANTHROPIC_API_KEY', 'NPM_AUTH', 'DB_PASSWORD', 'GOOGLE_APPLICATION_CREDENTIALS', 'AWS_SESSION_TOKEN']) {
      assert.throws(() => checkEnvAllowlist([name]), TypeError, name);
    }
    assert.throws(() => checkEnvAllowlist('PATH' as unknown as string[]), TypeError);
  });
});

describe('commandEnv', () => {
  it('copies allowlisted names that are set, then HOME and TMPDIR from the run home', () => {
    const env = commandEnv(['PATH', 'LANG', 'HOME'], { PATH: '/bin', HOME: '/root', SECRET: 'x' }, { path: '/h', tmp: '/h/tmp' });
    assert.deepEqual(env, { PATH: '/bin', HOME: '/h', TMPDIR: '/h/tmp' });
  });
});

describe('maskedTail', () => {
  it('keeps the end of the text and masks tokens, also one cut by the slice', () => {
    assert.equal(maskedTail('short'), 'short');
    const token = `ghp_${'a'.repeat(36)}`;
    const text = 'x'.repeat(10_000) + ' ' + token + ' ' + 'y'.repeat(MAX_OUTPUT_TAIL - 10);
    const tail = maskedTail(text);
    assert.ok(tail.length <= MAX_OUTPUT_TAIL);
    assert.ok(!tail.includes('aaaaaaaa'), 'no part of the token survives');
    assert.ok(tail.endsWith('y'.repeat(100)));
  });
});

describe('hideSecrets', () => {
  it('replaces every occurrence of each secret, as written and JSON-escaped', () => {
    assert.equal(hideSecrets('a k3y b k3y', ['k3y']), 'a [REDACTED] b [REDACTED]');
    const odd = 'x"y\\z';
    const line = JSON.stringify({ content: `env: KEY=${odd}` });
    const hidden = hideSecrets(line, [odd]);
    assert.deepEqual(JSON.parse(hidden), { content: 'env: KEY=[REDACTED]' }, 'stream-JSON stays parseable');
    assert.equal(hideSecrets(`raw ${odd}`, [odd]), 'raw [REDACTED]');
  });
  it('leaves text alone for no or empty secrets', () => {
    assert.equal(hideSecrets('plain', []), 'plain');
    assert.equal(hideSecrets('plain', ['']), 'plain');
  });
});

describe('withRunHome', () => {
  let root: string;
  before(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'harnessci-home-test-')));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('gives work a fresh home with a tmp folder and removes it afterwards', async () => {
    let seen = '';
    const result = await withRunHome(root, async (home) => {
      seen = home.path;
      assert.ok(home.path.startsWith(join(root, 'harnessci-home-')));
      assert.equal(home.tmp, join(home.path, 'tmp'));
      await writeFile(join(home.tmp, 'scratch'), 'x');
      return ok(42);
    });
    assert.deepEqual(result, { ok: true, value: 42 });
    assert.equal(existsSync(seen), false);
  });

  it('removes the home when work throws and throws again', async () => {
    await assert.rejects(withRunHome(root, async () => {
      throw new Error('boom');
    }), /boom/);
    assert.deepEqual(await readdir(root), []);
  });

  it('returns UPSTREAM when the home cannot be created', async () => {
    const result = await withRunHome(join(root, 'missing'), async () => ok(1));
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
  });
});
