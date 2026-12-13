import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_ISSUES, MAX_TOOL_RESULT_TEXT, MAX_TRANSCRIPT_LENGTH, MAX_TRANSCRIPT_LINES, parseClaudeTranscript } from './claude.ts';
import type { ParsedTranscript, TranscriptEvent } from './claude.ts';

const fixtures = join(import.meta.dirname, '../../test/fixtures/transcripts');
const fixture = (name: string): string => readFileSync(join(fixtures, name), 'utf8');

function parse(text: string): ParsedTranscript {
  const result = parseClaudeTranscript(text);
  assert.ok(result.ok, 'expected the transcript to parse');
  return result.value;
}

const ofKind = <K extends TranscriptEvent['kind']>(parsed: ParsedTranscript, kind: K) =>
  parsed.events.filter((e): e is Extract<TranscriptEvent, { kind: K }> => e.kind === kind);

const line = (value: unknown): string => JSON.stringify(value);
const assistant = (id: string, content: unknown[], usage?: unknown, parent: string | null = null): string =>
  line({ type: 'assistant', message: { id, content, ...(usage === undefined ? {} : { usage }) }, parent_tool_use_id: parent });

test('parses a successful run into events and a summary', () => {
  const parsed = parse(fixture('success.jsonl'));
  assert.deepEqual(parsed.issues, []);
  assert.deepEqual(
    parsed.events.map((e) => e.kind),
    ['init', 'thinking', 'usage', 'text', 'tool-call', 'tool-result', 'tool-call', 'usage', 'tool-result', 'tool-call', 'usage', 'tool-result', 'text', 'usage', 'result'],
  );
  const [init] = ofKind(parsed, 'init');
  assert.deepEqual(init, { kind: 'init', line: 1, sessionId: 'sess-1', model: 'claude-sonnet-5-5', tools: ['Bash', 'Read', 'Edit', 'Skill'], version: '2.3.0' });
  const [, edit] = ofKind(parsed, 'tool-call');
  assert.deepEqual(edit, {
    kind: 'tool-call',
    line: 6,
    messageId: 'msg_02',
    parentToolUseId: null,
    id: 'toolu_02',
    name: 'Edit',
    input: { file_path: '/work/src/date.ts', old_string: 'a', new_string: 'b' },
  });
  const results = ofKind(parsed, 'tool-result');
  assert.equal(results[1]?.text, 'The file /work/src/date.ts has been updated.');
  assert.equal(results[1]?.isError, false);
  assert.deepEqual(ofKind(parsed, 'text').map((e) => e.text), ["I'll run the tests.", 'Fixed the offset handling in parseDate.']);
  assert.equal(ofKind(parsed, 'thinking')[0]?.length, 'Look at the failing test first.'.length);

  assert.deepEqual(parsed.summary, {
    sessionId: 'sess-1',
    model: 'claude-sonnet-5-5',
    completed: true,
    isError: false,
    subtype: 'success',
    tokens: { input: 180, output: 147, cacheRead: 13800, cacheCreation: 500 },
    tokensSource: 'result',
    costUsd: 0.0421,
    numTurns: 4,
    durationMs: 41250,
    toolCalls: 3,
    toolCounts: [
      { name: 'Bash', count: 2 },
      { name: 'Edit', count: 1 },
    ],
    toolErrors: 0,
    skills: [],
  });
});

test('counts each assistant message once when its usage repeats on several lines', () => {
  const parsed = parse(fixture('success.jsonl'));
  const usage = ofKind(parsed, 'usage');
  assert.deepEqual(usage.map((e) => e.messageId), ['msg_01', 'msg_02', 'msg_03', 'msg_04']);
  assert.equal(usage[0]?.line, 2, 'the usage event stays where the message first appeared');
  assert.deepEqual(usage[0]?.usage, { input: 120, output: 40, cacheRead: 3000, cacheCreation: 500 });
});

test('a later line for the same message id replaces its usage, not adds to it', () => {
  const parsed = parse(
    [
      assistant('m1', [{ type: 'text', text: 'a' }], { input_tokens: 10, output_tokens: 1 }),
      assistant('m1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }], { input_tokens: 10, output_tokens: 25 }),
    ].join('\n'),
  );
  const usage = ofKind(parsed, 'usage');
  assert.equal(usage.length, 1);
  assert.deepEqual(usage[0]?.usage, { input: 10, output: 25, cacheRead: 0, cacheCreation: 0 });
  assert.deepEqual(parsed.summary.tokens, { input: 10, output: 25, cacheRead: 0, cacheCreation: 0 });
});

test('counts tool errors and reads an error result with CRLF line endings', () => {
  const text = fixture('tool-error.jsonl');
  assert.ok(text.includes('\r\n'));
  const parsed = parse(text);
  assert.deepEqual(parsed.issues, []);
  const results = ofKind(parsed, 'tool-result');
  assert.deepEqual(results.map((e) => [e.toolUseId, e.isError]), [['toolu_a', true], ['toolu_b', true]]);
  assert.equal(results[1]?.text, 'Error: exit code 1\n2 failing');
  assert.equal(parsed.summary.toolErrors, 2);
  assert.equal(parsed.summary.isError, true);
  assert.equal(parsed.summary.subtype, 'error_max_turns');
  assert.equal(parsed.summary.costUsd, 0.013);
  assert.deepEqual(parsed.summary.toolCounts, [
    { name: 'Bash', count: 1 },
    { name: 'Read', count: 1 },
  ]);
});

test('reports skills invoked through the Skill tool, including from subagents', () => {
  const parsed = parse(fixture('skills.jsonl'));
  assert.deepEqual(parsed.summary.skills, [
    { name: 'pdf-forms', count: 2 },
    { name: 'csv-report', count: 1 },
  ]);
  assert.deepEqual(parsed.summary.toolCounts, [
    { name: 'Skill', count: 3 },
    { name: 'Task', count: 1 },
  ]);
  const sub = ofKind(parsed, 'tool-call').filter((e) => e.parentToolUseId === 'toolu_s2');
  assert.deepEqual(sub.map((e) => e.id), ['toolu_sub1']);
});

test('a Skill call without a string skill name counts as a tool call only', () => {
  const parsed = parse(
    [
      assistant('m1', [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 42 } }]),
      assistant('m2', [{ type: 'tool_use', id: 't2', name: 'Skill' }]),
      assistant('m3', [{ type: 'tool_use', id: 't3', name: 'skill', input: { skill: 'lowercase-tool' } }]),
    ].join('\n'),
  );
  assert.deepEqual(parsed.summary.skills, []);
  assert.equal(parsed.summary.toolCalls, 3);
  assert.equal(ofKind(parsed, 'tool-call')[1]?.input, null);
});

test('skips malformed lines and unknown types with their line numbers', () => {
  const parsed = parse(fixture('malformed.jsonl'));
  assert.deepEqual(
    parsed.issues.map((i) => [i.code, i.line]),
    [
      ['malformed-json', 4],
      ['malformed-json', 5],
      ['unknown-type', 6],
      ['invalid-message', 7],
      ['invalid-message', 8],
    ],
  );
  for (const issue of parsed.issues) assert.ok(!issue.message.includes('telemetry'), 'messages do not quote the transcript');
  assert.deepEqual(ofKind(parsed, 'text').map((e) => e.text), ['Working.']);
  assert.deepEqual(parsed.summary.toolCounts, [{ name: 'Bash', count: 1 }]);
});

test('ignores invalid numbers rather than trusting them', () => {
  const parsed = parse(fixture('malformed.jsonl'));
  assert.equal(parsed.summary.costUsd, null, 'a string cost is not a cost');
  assert.equal(parsed.summary.numTurns, 2);
  assert.equal(parsed.summary.tokensSource, 'messages', 'the result line has no usage');
  assert.deepEqual(parsed.summary.tokens, { input: 10, output: 5, cacheRead: 7, cacheCreation: 0 });
});

test('sums message usage and flags a run with no result line', () => {
  const parsed = parse(fixture('unfinished.jsonl'));
  assert.deepEqual(parsed.issues.map((i) => i.code), ['no-result']);
  assert.equal(parsed.summary.completed, false);
  assert.equal(parsed.summary.isError, null);
  assert.equal(parsed.summary.costUsd, null);
  assert.equal(parsed.summary.tokensSource, 'messages');
  assert.deepEqual(parsed.summary.tokens, { input: 120, output: 40, cacheRead: 4400, cacheCreation: 300 });
  assert.equal(parsed.summary.toolCalls, 2);
});

test('uses the last result line when there are several', () => {
  const parsed = parse(
    [
      line({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.01, num_turns: 1 }),
      line({ type: 'result', subtype: 'error_during_execution', is_error: true, total_cost_usd: 0.03, num_turns: 3 }),
    ].join('\n'),
  );
  assert.deepEqual(parsed.issues.map((i) => [i.code, i.line]), [['multiple-results', 2]]);
  assert.equal(parsed.summary.costUsd, 0.03);
  assert.equal(parsed.summary.subtype, 'error_during_execution');
});

test('accepts the older cost_usd field and string message content', () => {
  const parsed = parse(
    [
      line({ type: 'assistant', message: { id: 'm1', content: 'plain text reply' } }),
      line({ type: 'result', subtype: 'success', cost_usd: 0.5 }),
    ].join('\n'),
  );
  assert.deepEqual(ofKind(parsed, 'text').map((e) => e.text), ['plain text reply']);
  assert.equal(parsed.summary.costUsd, 0.5);
  assert.equal(parsed.summary.isError, false);
});

test('ignores other system subtypes, partial stream events and user text', () => {
  const parsed = parse(
    [
      line({ type: 'system', subtype: 'compact_boundary' }),
      line({ type: 'stream_event', event: { type: 'content_block_delta' } }),
      line({ type: 'user', message: { role: 'user', content: 'hello' } }),
      line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'more' }, 'junk', null] } }),
      line({ type: 'result', subtype: 'success' }),
    ].join('\n'),
  );
  assert.deepEqual(parsed.issues, []);
  assert.deepEqual(parsed.events.map((e) => e.kind), ['result']);
  assert.equal(parsed.summary.sessionId, null);
});

test('cuts long tool results and marks them truncated', () => {
  const long = 'x'.repeat(MAX_TOOL_RESULT_TEXT + 10);
  const parsed = parse(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: long }] } }));
  const [result] = ofKind(parsed, 'tool-result');
  assert.equal(result?.text.length, MAX_TOOL_RESULT_TEXT);
  assert.equal(result?.truncated, true);
});

test('handles an empty transcript and a byte order mark', () => {
  const empty = parse('');
  assert.deepEqual(empty.events, []);
  assert.deepEqual(empty.issues.map((i) => i.code), ['no-result']);
  assert.equal(empty.summary.toolCalls, 0);
  const bom = parse(`﻿${line({ type: 'result', subtype: 'success' })}\n`);
  assert.deepEqual(bom.issues, []);
});

test('tool names such as __proto__ are counted like any other', () => {
  const parsed = parse(assistant('m1', [{ type: 'tool_use', id: 't', name: '__proto__', input: { skill: 'x' } }]));
  assert.deepEqual(parsed.summary.toolCounts, [{ name: '__proto__', count: 1 }]);
});

test('rejects input over the size or line limits', () => {
  const big = parseClaudeTranscript('x'.repeat(MAX_TRANSCRIPT_LENGTH + 1));
  assert.ok(!big.ok);
  assert.equal(big.issues[0]?.code, 'too-large');
  const many = parseClaudeTranscript('\n'.repeat(MAX_TRANSCRIPT_LINES + 1));
  assert.ok(!many.ok);
  assert.equal(many.issues[0]?.code, 'too-many-lines');
  assert.ok(!parseClaudeTranscript(`${'\n'.repeat(MAX_TRANSCRIPT_LINES)}x`).ok, 'an unterminated last line counts');
});

test('accepts exactly MAX_TRANSCRIPT_LINES newline-terminated lines', () => {
  const lines = `${'{"type":"stream_event"}\n'.repeat(MAX_TRANSCRIPT_LINES - 1)}${line({ type: 'result', subtype: 'success' })}\n`;
  const parsed = parse(lines);
  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.events[0]?.line, MAX_TRANSCRIPT_LINES);
  assert.ok(parseClaudeTranscript('\n'.repeat(MAX_TRANSCRIPT_LINES)).ok);
});

test('a missing tool id is null, so an id-less result never matches an id-less call', () => {
  const parsed = parse(
    [
      assistant('m1', [{ type: 'tool_use', name: 'Bash', input: {} }]),
      line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }),
    ].join('\n'),
  );
  assert.equal(ofKind(parsed, 'tool-call')[0]?.id, null);
  assert.equal(ofKind(parsed, 'tool-result')[0]?.toolUseId, null);
});

test('a cut inside a surrogate pair drops the whole character', () => {
  const long = `${'x'.repeat(MAX_TOOL_RESULT_TEXT - 1)}😀tail`;
  const parsed = parse(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: long }] } }));
  const [result] = ofKind(parsed, 'tool-result');
  assert.equal(result?.text, 'x'.repeat(MAX_TOOL_RESULT_TEXT - 1));
  assert.equal(result?.truncated, true);
  assert.ok(!/[\uD800-\uDBFF]$/.test(result?.text ?? ''), 'no lone high surrogate at the end');
});

test('keeps at most MAX_ISSUES issues and counts the rest', () => {
  const parsed = parse('{\n'.repeat(MAX_ISSUES + 5));
  assert.equal(parsed.issues.length, MAX_ISSUES);
  assert.equal(parsed.droppedIssues, 6, 'five more bad lines plus the missing result');
});

test('deeply nested JSON is reported as an invalid line, not thrown', () => {
  const parsed = parse(`${'['.repeat(200_000)}${']'.repeat(200_000)}\n{"type":"x","a":${'{"b":'.repeat(50_000)}1${'}'.repeat(50_000)}}`);
  assert.deepEqual(parsed.issues.map((i) => [i.code, i.line]).slice(0, 2), [['invalid-message', 1], ['unknown-type', 2]]);
});
