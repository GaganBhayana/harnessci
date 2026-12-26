import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAX_TRANSCRIPT_LINES } from './claude.ts';
import { parseCodexTranscript } from './codex.ts';

const fixture = (name: string) => readFileSync(new URL(`../../test/fixtures/codex/${name}`, import.meta.url), 'utf8');

describe('parseCodexTranscript', () => {
  it('maps a recorded codex exec --json transcript to events and a summary', () => {
    const parsed = parseCodexTranscript(fixture('success.jsonl'));
    assert.ok(parsed.ok);
    const { events, summary, issues } = parsed.value;
    assert.deepEqual(issues, []);
    assert.deepEqual(events.map((e) => e.kind), ['init', 'thinking', 'tool-call', 'tool-result', 'tool-call', 'tool-result', 'tool-call', 'tool-result', 'text', 'usage', 'result']);
    assert.equal(summary.sessionId, '0199a213-81c0-7800-8aa1-bbab2a035a53');
    assert.equal(summary.completed, true);
    assert.equal(summary.isError, false);
    assert.deepEqual(summary.toolCounts, [{ name: 'shell', count: 2 }, { name: 'apply_patch', count: 1 }]);
    assert.equal(summary.toolErrors, 1);
    assert.equal(summary.tokensSource, 'result');
    assert.deepEqual(summary.tokens, { input: 315, output: 122, cacheRead: 24448, cacheCreation: 0 });
    assert.equal(summary.costUsd, null);
    assert.equal(summary.numTurns, null);
    const call = events.find((e) => e.kind === 'tool-call');
    assert.deepEqual(call?.kind === 'tool-call' ? call.input : null, { command: "bash -lc 'npm test -- --test-name-pattern=parseDate'" });
  });

  it('marks a failed turn as an error result', () => {
    const parsed = parseCodexTranscript(fixture('turn-failed.jsonl'));
    assert.ok(parsed.ok);
    assert.equal(parsed.value.summary.completed, true);
    assert.equal(parsed.value.summary.isError, true);
    assert.equal(parsed.value.summary.subtype, 'error');
  });

  it('keeps a stream error as text and does not fail a turn that then completes', () => {
    const text = [
      '{"type":"turn.started"}',
      '{"type":"error","message":"Reconnecting... 1/5"}',
      '{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"done"}}',
      '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}',
    ].join('\n');
    const parsed = parseCodexTranscript(text);
    assert.ok(parsed.ok);
    assert.equal(parsed.value.summary.completed, true);
    assert.equal(parsed.value.summary.isError, false);
    assert.deepEqual(parsed.value.events.filter((e) => e.kind === 'text').map((e) => e.kind === 'text' && [e.line, e.text]), [[2, 'Reconnecting... 1/5'], [3, 'done']]);
    assert.equal(parsed.value.events.at(-1)?.line, 4);
  });

  it('fails the result on an error no turn ends after, and stays incomplete while the turn is open', () => {
    const fatal = parseCodexTranscript('{"type":"thread.started","thread_id":"t"}\n{"type":"error","message":"model not found"}\n');
    assert.ok(fatal.ok);
    assert.equal(fatal.value.summary.completed, true);
    assert.equal(fatal.value.summary.isError, true);
    const result = fatal.value.events.at(-1);
    assert.ok(result?.kind === 'result');
    assert.equal(result.line, 2);
    const open = parseCodexTranscript('{"type":"turn.started"}\n{"type":"error","message":"Reconnecting... 1/5"}\n');
    assert.ok(open.ok);
    assert.equal(open.value.summary.completed, false);
    assert.ok(open.value.issues.some((i) => i.code === 'no-result'));
  });

  it('takes only whole token counts, so the sums stay finite', () => {
    const huge = '{"type":"turn.completed","usage":{"input_tokens":1e308,"cached_input_tokens":1.5,"output_tokens":9007199254740991}}';
    const parsed = parseCodexTranscript(`${huge}\n${huge}\n`);
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value.summary.tokens, { input: 0, output: 2 * 9007199254740991, cacheRead: 0, cacheCreation: 0 });
    assert.ok(Object.values(parsed.value.summary.tokens).every(Number.isFinite));
  });

  it('has no result while a turn is still open', () => {
    const parsed = parseCodexTranscript(fixture('success.jsonl').split('\n').slice(0, 5).join('\n'));
    assert.ok(parsed.ok);
    assert.equal(parsed.value.summary.completed, false);
    assert.ok(parsed.value.issues.some((i) => i.code === 'no-result'));
  });

  it('reports malformed lines, unknown types and items without a type, and never throws', () => {
    const text = ['not json', '[1]', '{"type":"session.weird"}', '{"type":"item.completed","item":{"type":"new_kind","id":"x"}}', '{"type":"item.completed","item":null}', '{"type":"turn.completed","usage":{"input_tokens":-5,"output_tokens":"9"}}'].join('\n');
    const parsed = parseCodexTranscript(text);
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value.issues.map((i) => [i.code, i.line]), [
      ['malformed-json', 1], ['invalid-message', 2], ['unknown-type', 3], ['unknown-type', 4], ['invalid-message', 5],
    ]);
    assert.deepEqual(parsed.value.summary.tokens, { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 });
  });

  it('keeps hostile text as data and cuts long command output', () => {
    const output = '<script>alert(1)</script>'.repeat(400);
    const line = JSON.stringify({ type: 'item.completed', item: { id: 'i', type: 'command_execution', command: '$(rm -rf /)', aggregated_output: output, exit_code: 0, status: 'completed' } });
    const parsed = parseCodexTranscript(line);
    assert.ok(parsed.ok);
    const result = parsed.value.events.find((e) => e.kind === 'tool-result');
    assert.ok(result?.kind === 'tool-result');
    assert.equal(result.truncated, true);
    assert.equal(result.text.length, 4096);
    assert.equal(result.isError, false);
  });

  it('rejects input over the line limit', () => {
    const parsed = parseCodexTranscript('{"type":"turn.started"}\n'.repeat(MAX_TRANSCRIPT_LINES + 1));
    assert.ok(!parsed.ok);
    assert.equal(parsed.issues[0]?.code, 'too-many-lines');
    assert.ok(parseCodexTranscript('{"type":"turn.started"}\n'.repeat(MAX_TRANSCRIPT_LINES)).ok);
  });
});
