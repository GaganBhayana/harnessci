import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTask } from './model.ts';
import type { Task } from './model.ts';
import { quoteYaml, renderTaskYaml } from './render.ts';

const task: Task = {
  id: 'fix-dates',
  title: 'Parse "ISO" dates \\ offsets',
  prompt: 'Fix parseDate.\n\n  Keep the indent.\n# not a comment\nkey: not a key',
  repoRef: 'v1.2.3',
  check: { command: 'npm test -- --grep "a b"\n\techo done', expectExit: 3 },
  timeoutSec: 60,
  tags: ['smoke', 'dates'],
};

function render(value: Task, comments: string[] = []): string {
  const result = renderTaskYaml(value, comments);
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

test('renderTaskYaml: the YAML reads back as the same task, with comments on top', () => {
  const yaml = render(task, ['Mined from PR 1.', 'Second\nline']);
  assert.ok(yaml.startsWith('# Mined from PR 1.\n# Second\n# line\nid: "fix-dates"\n'));
  assert.match(yaml, /\nprompt: \|-\n {2}Fix parseDate\.\n\n {4}Keep the indent\.\n {2}# not a comment\n/);
  const parsed = parseTask(yaml, 't.yml');
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.deepEqual(parsed.value, task);
  const { setup: _setup, ...noSetup } = { ...task, setup: 'npm ci' };
  assert.doesNotMatch(render(noSetup), /setup:/);
  assert.deepEqual(parseTask(render({ ...task, setup: 'npm ci', tags: [] }), 't.yml'), { ok: true, value: { ...task, setup: 'npm ci', tags: [] } });
});

test('renderTaskYaml: a prompt a block cannot hold exactly is double-quoted instead', () => {
  for (const prompt of ['\tall lines indented\n\tby a tab', '    four spaces everywhere', 'trailing space ', 'ends with a break\n']) {
    const yaml = render({ ...task, prompt });
    assert.match(yaml, /\nprompt: "/);
    const parsed = parseTask(yaml, 't.yml');
    assert.ok(parsed.ok);
    assert.equal(parsed.value.prompt, prompt);
  }
});

test('renderTaskYaml: a field the loader rejects is reported, not written', () => {
  const result = renderTaskYaml({ ...task, title: 'bad\u0007bell' }, [], 'harness/candidates/x.yml');
  assert.ok(!result.ok);
  assert.equal(result.issues[0]?.path, 'harness/candidates/x.yml');
  assert.match(result.issues[0]?.message ?? '', /U\+0007/);
  assert.ok(!renderTaskYaml({ ...task, id: 'Not An Id' }).ok);
});

test('quoteYaml: escapes backslashes, quotes and control characters', () => {
  assert.equal(quoteYaml('a "b" \\ c\n\t\r\u0001\u2028'), '"a \\"b\\" \\\\ c\\n\\t\\r\\u0001\\u2028"');
});
