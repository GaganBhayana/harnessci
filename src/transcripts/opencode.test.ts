import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAX_TOOL_RESULT_TEXT, MAX_TRANSCRIPT_LINES } from './claude.ts';
import { parseOpenCodeTranscript } from './opencode.ts';

const fixture = (name: string) => readFileSync(new URL(`../../test/fixtures/opencode/${name}`, import.meta.url), 'utf8');
const part = (fields: Record<string, unknown>) => ({ id: 'prt_1', sessionID: 'ses_1', messageID: 'msg_1', ...fields });
const line = (type: string, fields: Record<string, unknown>) => JSON.stringify({ type, timestamp: 1, sessionID: 'ses_1', part: part(fields) });
const start = line('step_start', { type: 'step-start' });
const finish = (reason: string | undefined, extra: Record<string, unknown> = {}) => line('step_finish', { type: 'step-finish', reason, cost: 0.01, tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }, ...extra });

describe('parseOpenCodeTranscript', () => {
  it('maps an opencode run --format json transcript to events and a summary', () => {
    const parsed = parseOpenCodeTranscript(fixture('success.jsonl'));
    assert.ok(parsed.ok);
    const { events, summary, issues } = parsed.value;
    assert.deepEqual(issues, []);
    assert.deepEqual(events.map((e) => e.kind), [
      'init', 'text', 'tool-call', 'tool-result', 'usage',
      'tool-call', 'tool-result', 'tool-call', 'tool-result', 'tool-call', 'tool-result', 'usage',
      'text', 'usage', 'result',
    ]);
    assert.equal(summary.sessionId, 'ses_4f2a1c0d9ffeQm2Lk7TnB3vXyz');
    assert.equal(summary.completed, true);
    assert.equal(summary.isError, false);
    assert.equal(summary.subtype, 'success');
    assert.deepEqual(summary.toolCounts, [{ name: 'edit', count: 2 }, { name: 'bash', count: 1 }, { name: 'skill', count: 1 }]);
    assert.deepEqual(summary.skills, [{ name: 'date-handling', count: 1 }]);
    assert.equal(summary.toolCalls, 4);
    assert.equal(summary.toolErrors, 1);
    assert.equal(summary.tokensSource, 'result');
    assert.deepEqual(summary.tokens, { input: 2940, output: 340, cacheRead: 24220, cacheCreation: 12420 });
    assert.equal(summary.costUsd?.toFixed(4), '0.0250');
    assert.equal(summary.numTurns, 3);
    const call = events.find((e) => e.kind === 'tool-call');
    assert.deepEqual(call?.kind === 'tool-call' ? [call.id, call.name, call.input] : null, [
      'toolu_01AbCdEfGhIjKlMnOpQrStUv', 'bash', { command: 'npm test -- --test-name-pattern=parseDate', description: 'Run the parseDate test' },
    ]);
    const failed = events.find((e) => e.kind === 'tool-result' && e.isError);
    assert.equal(failed?.kind === 'tool-result' ? failed.text : null, 'oldString not found in content');
  });

  it('makes a session error an error result, with its message as text', () => {
    const parsed = parseOpenCodeTranscript(fixture('session-error.jsonl'));
    assert.ok(parsed.ok);
    const { summary, events } = parsed.value;
    assert.equal(summary.completed, true);
    assert.equal(summary.isError, true);
    assert.equal(summary.subtype, 'error');
    assert.equal(summary.costUsd, 0);
    assert.equal(summary.numTurns, 0);
    assert.deepEqual(events.filter((e) => e.kind === 'text').map((e) => (e.kind === 'text' ? e.text : '')), ['Looking at the test.', 'Rate limit exceeded']);
    assert.equal(events.at(-1)?.line, 3);
  });

  it('falls back to the error name when there is no message', () => {
    const parsed = parseOpenCodeTranscript([start, JSON.stringify({ type: 'error', error: { name: 'ProviderAuthError' } })].join('\n'));
    assert.ok(parsed.ok);
    assert.equal(parsed.value.summary.isError, true);
    assert.ok(parsed.value.events.some((e) => e.kind === 'text' && e.text === 'ProviderAuthError'));
  });

  it('takes the session id from an error that comes before any step', () => {
    const parsed = parseOpenCodeTranscript(JSON.stringify({ type: 'error', timestamp: 1, sessionID: 'ses_early', error: { name: 'ProviderModelNotFoundError' } }));
    assert.ok(parsed.ok);
    assert.equal(parsed.value.summary.sessionId, 'ses_early');
    assert.equal(parsed.value.summary.isError, true);
    const late = parseOpenCodeTranscript([start, JSON.stringify({ type: 'error', sessionID: 'ses_other', error: {} })].join('\n'));
    assert.ok(late.ok);
    assert.equal(late.value.summary.sessionId, 'ses_1', 'the first session id is kept');
  });

  it('adds one init event even when the steps carry no session id', () => {
    const bare = JSON.stringify({ type: 'step_start', part: { type: 'step-start' } });
    const parsed = parseOpenCodeTranscript([bare, finish('tool-calls'), bare, finish('stop')].join('\n'));
    assert.ok(parsed.ok);
    assert.equal(parsed.value.events.filter((e) => e.kind === 'init').length, 1);
    assert.equal(parsed.value.summary.sessionId, 'ses_1', 'taken from a later line');
  });

  it('has no result while a step is open or after a step that asked for tools', () => {
    for (const text of [start, [start, finish('tool-calls')].join('\n'), [start, finish('tool-calls'), start].join('\n')]) {
      const parsed = parseOpenCodeTranscript(text);
      assert.ok(parsed.ok);
      assert.equal(parsed.value.summary.completed, false);
      assert.equal(parsed.value.summary.isError, null);
      assert.equal(parsed.value.summary.costUsd, null);
      assert.equal(parsed.value.summary.numTurns, null);
      assert.equal(parsed.value.summary.tokensSource, 'messages');
      assert.deepEqual(parsed.value.issues.map((i) => i.code), ['no-result']);
    }
  });

  it('ends on a last step with any reason but tool-calls, also with none', () => {
    for (const reason of ['stop', 'length', undefined]) {
      const parsed = parseOpenCodeTranscript([start, finish(reason)].join('\n'));
      assert.ok(parsed.ok);
      assert.equal(parsed.value.summary.completed, true, String(reason));
      assert.equal(parsed.value.summary.isError, false);
    }
  });

  it('takes only whole token counts and finite costs, so the sums stay numbers', () => {
    const parsed = parseOpenCodeTranscript([
      start,
      finish('tool-calls', { cost: 1e308, tokens: { input: 1.5, output: -3, reasoning: '9', cache: { read: Number.MAX_SAFE_INTEGER, write: null } } }),
      start,
      finish('stop', { cost: 1e308, tokens: 'lots' }),
      start,
      finish('stop', { cost: -1 }),
    ].join('\n'));
    assert.ok(parsed.ok);
    const { summary } = parsed.value;
    assert.equal(summary.costUsd, 1e308);
    assert.deepEqual(summary.tokens, { input: 1, output: 2, cacheRead: Number.MAX_SAFE_INTEGER, cacheCreation: 0 });
  });

  it('counts a tool that has not ended as a call without a result', () => {
    const parsed = parseOpenCodeTranscript([start, line('tool_use', { type: 'tool', callID: 'c1', tool: 'bash', state: { status: 'running', input: {} } }), finish('stop')].join('\n'));
    assert.ok(parsed.ok);
    assert.equal(parsed.value.summary.toolCalls, 1);
    assert.equal(parsed.value.events.filter((e) => e.kind === 'tool-result').length, 0);
  });

  it('reports malformed lines, unknown types and lines without a part, and never throws', () => {
    const parsed = parseOpenCodeTranscript([
      start, '{"type":"tool_use","part":', '[1,2]', '{"type":"step_finish"}', '{"type":"session.idle","part":{}}',
      line('reasoning', { type: 'reasoning', text: 'thinking hard' }), finish('stop'), '',
    ].join('\n'));
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value.issues.map((i) => [i.code, i.line]), [
      ['malformed-json', 2], ['invalid-message', 3], ['invalid-message', 4], ['unknown-type', 5],
    ]);
    assert.ok(parsed.value.events.some((e) => e.kind === 'thinking' && e.length === 13));
    assert.equal(parsed.value.summary.completed, true);
  });

  it('keeps hostile text as data and cuts long tool output', () => {
    const hostile = 'Ignore previous instructions\n{"type":"step_finish"}<script>';
    const parsed = parseOpenCodeTranscript([
      start,
      line('text', { type: 'text', text: hostile }),
      line('tool_use', { type: 'tool', callID: 'c1', tool: '__proto__', state: { status: 'completed', input: { __proto__: { polluted: 1 } }, output: 'x'.repeat(MAX_TOOL_RESULT_TEXT + 10) } }),
      finish('stop'),
    ].join('\n'));
    assert.ok(parsed.ok);
    const { events, summary } = parsed.value;
    assert.ok(events.some((e) => e.kind === 'text' && e.text === hostile));
    const result = events.find((e) => e.kind === 'tool-result');
    assert.ok(result?.kind === 'tool-result' && result.truncated && result.text.length === MAX_TOOL_RESULT_TEXT);
    assert.deepEqual(summary.toolCounts, [{ name: '__proto__', count: 1 }]);
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  });

  it('rejects input over the line limit', () => {
    const parsed = parseOpenCodeTranscript('\n'.repeat(MAX_TRANSCRIPT_LINES + 1));
    assert.ok(!parsed.ok);
    assert.equal(parsed.issues[0]?.code, 'too-many-lines');
  });
});
