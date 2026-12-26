/**
 * Parser for Codex CLI transcripts.
 *
 * `codex exec --json` prints one JSON object per line (JSONL):
 *
 * - `thread.started` with `thread_id`;
 * - `turn.started`, then `turn.completed` with `usage` (`input_tokens`, `cached_input_tokens`,
 *   `output_tokens`) or `turn.failed` with `error.message`;
 * - `item.started`, `item.updated` and `item.completed`, each with an `item` of type
 *   `agent_message` or `reasoning` (`text`), `command_execution` (`command`,
 *   `aggregated_output`, `exit_code`, `status`), `file_change` (`changes`, `status`),
 *   `mcp_tool_call` (`server`, `tool`, `status`), `web_search` (`query`), `todo_list` or `error`;
 * - `error` with `message` for a stream error, which Codex may retry within the turn.
 *
 * {@link parseCodexTranscript} turns those lines into the same events and summary as
 * `parseClaudeTranscript` (see `src/transcripts/claude.ts`), so metrics and reports treat both
 * harnesses alike. Only `item.completed` lines become events. A command, file change, MCP call,
 * web search or todo list is a `tool-call` named `shell`, `apply_patch`, `mcp__<server>__<tool>`,
 * `web_search` or `todo_list`; the first three also get a `tool-result` (an error when the item
 * failed or the command exited non-zero). Codex prints no result line: the parser adds a `result`
 * event once the last turn has ended, with tokens summed over `turn.completed` lines. A top-level
 * `error` becomes a `text` event with its message and does not end the turn; it makes the result
 * an error only when no turn ends after it. Codex reports neither cost nor agent turns, so
 * `costUsd` and `numTurns` are always null.
 *
 * Like the Claude parser, it never throws on bad input: malformed lines and unknown types are
 * issues with their line number, and only input over the size or line limits is rejected whole.
 */

import {
  MAX_ISSUES,
  MAX_TOOL_RESULT_TEXT,
  MAX_TRANSCRIPT_LENGTH,
  MAX_TRANSCRIPT_LINES,
  type NameCount,
  type ParsedTranscript,
  type TokenUsage,
  type TranscriptEvent,
  type TranscriptIssue,
  type TranscriptIssueCode,
  type TranscriptResult,
} from './claude.ts';

/** Top-level types that are known and carry nothing the summary needs. */
const IGNORED_TYPES: ReadonlySet<string> = new Set(['turn.started', 'item.started', 'item.updated']);

type Json = Record<string, unknown>;
type Base = { readonly line: number; readonly messageId: string | null; readonly parentToolUseId: null };

/** Parses Codex `exec --json` output into events and a summary. Never throws. */
export function parseCodexTranscript(text: string): TranscriptResult {
  if (text.length > MAX_TRANSCRIPT_LENGTH) return fail('too-large', `transcript is longer than ${MAX_TRANSCRIPT_LENGTH} characters`);
  const body = text.replace(/^\uFEFF/, '');
  if (tooManyLines(body)) return fail('too-many-lines', `transcript has more than ${MAX_TRANSCRIPT_LINES} lines`);
  const lines = body.split('\n');
  const state = new CodexState();
  lines.forEach((raw, index) => state.readLine(raw, index + 1));
  return { ok: true, value: state.finish() };
}

class CodexState {
  readonly events: TranscriptEvent[] = [];
  readonly issues: TranscriptIssue[] = [];
  droppedIssues = 0;
  readonly toolCounts = new Map<string, number>();
  toolErrors = 0;
  sessionId: string | null = null;
  openTurn = false;
  turnsEnded = 0;
  lastTurnLine = 0;
  /** Line of the last top-level `error`; 0 when there is none. */
  lastErrorLine = 0;
  failed = false;
  readonly tokens = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };

  readLine(raw: string, line: number): void {
    const trimmed = raw.trim();
    if (trimmed === '') return;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      this.issue({ code: 'malformed-json', line, message: 'line is not valid JSON' });
      return;
    }
    if (!isObject(value) || typeof value.type !== 'string') {
      this.issue({ code: 'invalid-message', line, message: 'line is not an object with a string `type`' });
      return;
    }
    switch (value.type) {
      case 'thread.started':
        this.sessionId ??= str(value.thread_id);
        this.events.push({ kind: 'init', line, sessionId: str(value.thread_id), model: null, tools: [], version: null });
        return;
      case 'turn.started':
        this.openTurn = true;
        return;
      case 'turn.completed':
        this.endTurn(line, false);
        this.readTurnUsage(value.usage, line);
        return;
      case 'turn.failed':
        this.endTurn(line, true);
        return;
      case 'error':
        // Codex also reports errors it retries this way, so the turn can still end well; only
        // turn lines end a turn. The message is kept, since it may be the only reason given.
        this.events.push({ kind: 'text', line, messageId: null, parentToolUseId: null, text: str(value.message) ?? '' });
        this.lastErrorLine = line;
        return;
      case 'item.completed':
        this.readItem(value.item, line);
        return;
      default:
        if (!IGNORED_TYPES.has(value.type)) this.issue({ code: 'unknown-type', line, message: 'unknown event type; line skipped' });
    }
  }

  endTurn(line: number, failed: boolean): void {
    this.openTurn = false;
    this.turnsEnded += 1;
    this.lastTurnLine = line;
    if (failed) this.failed = true;
  }

  readTurnUsage(value: unknown, line: number): void {
    if (!isObject(value)) return;
    // Codex counts cached tokens inside input_tokens; keep input as the uncached part, as Anthropic does.
    const input = count(value.input_tokens) ?? 0;
    const cacheRead = Math.min(count(value.cached_input_tokens) ?? 0, input);
    const usage: TokenUsage = { input: input - cacheRead, output: count(value.output_tokens) ?? 0, cacheRead, cacheCreation: 0 };
    this.events.push({ kind: 'usage', line, messageId: null, parentToolUseId: null, usage });
    this.tokens.input += usage.input;
    this.tokens.output += usage.output;
    this.tokens.cacheRead += usage.cacheRead;
  }

  readItem(item: unknown, line: number): void {
    if (!isObject(item) || typeof item.type !== 'string') {
      this.issue({ code: 'invalid-message', line, message: '`item.completed` line has no item with a string `type`' });
      return;
    }
    const base: Base = { line, messageId: str(item.id), parentToolUseId: null };
    const failed = item.status === 'failed';
    switch (item.type) {
      case 'agent_message':
        this.events.push({ kind: 'text', ...base, text: str(item.text) ?? '' });
        return;
      case 'reasoning':
        this.events.push({ kind: 'thinking', ...base, length: (str(item.text) ?? '').length });
        return;
      case 'command_execution': {
        const exitCode = count(item.exit_code);
        this.call(base, 'shell', { command: str(item.command) ?? '' });
        this.result(base, failed || (exitCode !== null && exitCode !== 0), str(item.aggregated_output) ?? '');
        return;
      }
      case 'file_change':
        this.call(base, 'apply_patch', { changes: Array.isArray(item.changes) ? item.changes : [] });
        this.result(base, failed, '');
        return;
      case 'mcp_tool_call':
        this.call(base, `mcp__${str(item.server) ?? 'unknown'}__${str(item.tool) ?? 'unknown'}`, item.arguments ?? null);
        this.result(base, failed, '');
        return;
      case 'web_search':
        this.call(base, 'web_search', { query: str(item.query) ?? '' });
        return;
      case 'todo_list':
        this.call(base, 'todo_list', { items: Array.isArray(item.items) ? item.items : [] });
        return;
      case 'error':
        // A non-fatal error Codex reports as an item; the run goes on.
        this.events.push({ kind: 'text', ...base, text: str(item.message) ?? '' });
        return;
      default:
        this.issue({ code: 'unknown-type', line, message: 'unknown item type; line skipped' });
    }
  }

  call(base: Base, name: string, input: unknown): void {
    this.events.push({ kind: 'tool-call', ...base, id: base.messageId, name, input });
    this.toolCounts.set(name, (this.toolCounts.get(name) ?? 0) + 1);
  }

  result(base: Base, isError: boolean, full: string): void {
    const truncated = full.length > MAX_TOOL_RESULT_TEXT;
    const text = truncated ? full.slice(0, MAX_TOOL_RESULT_TEXT) : full;
    this.events.push({ kind: 'tool-result', ...base, toolUseId: base.messageId, isError, text, truncated });
    if (isError) this.toolErrors += 1;
  }

  issue(issue: TranscriptIssue): void {
    if (this.issues.length < MAX_ISSUES) this.issues.push(issue);
    else this.droppedIssues += 1;
  }

  finish(): ParsedTranscript {
    // An error after the last turn ended (or outside any turn) is fatal: Codex stopped on it.
    const fatalError = this.lastErrorLine > this.lastTurnLine;
    if (fatalError && !this.openTurn) this.failed = true;
    const completed = (this.turnsEnded > 0 || fatalError) && !this.openTurn;
    if (completed) {
      this.events.push({
        kind: 'result',
        line: Math.max(this.lastTurnLine, this.lastErrorLine),
        subtype: this.failed ? 'error' : 'success',
        isError: this.failed,
        numTurns: null,
        durationMs: null,
        costUsd: null,
        usage: { ...this.tokens },
      });
    } else {
      this.issue({ code: 'no-result', message: 'transcript has no ended turn; the run may not have finished' });
    }
    return {
      events: this.events,
      summary: {
        sessionId: this.sessionId,
        model: null,
        completed,
        isError: completed ? this.failed : null,
        subtype: completed ? (this.failed ? 'error' : 'success') : null,
        tokens: { ...this.tokens },
        tokensSource: completed ? 'result' : 'messages',
        costUsd: null,
        numTurns: null,
        durationMs: null,
        toolCalls: [...this.toolCounts.values()].reduce((a, b) => a + b, 0),
        toolCounts: sortedCounts(this.toolCounts),
        toolErrors: this.toolErrors,
        skills: [],
      },
      issues: this.issues,
      droppedIssues: this.droppedIssues,
    };
  }
}

/** True when `text` has more than {@link MAX_TRANSCRIPT_LINES} lines; a final `\n` starts no line. Nothing is allocated per line. */
function tooManyLines(text: string): boolean {
  let lines = 0;
  for (let from = 0; from < text.length; lines += 1) {
    if (lines === MAX_TRANSCRIPT_LINES) return true;
    const end = text.indexOf('\n', from);
    if (end === -1) break;
    from = end + 1;
  }
  return false;
}

function sortedCounts(counts: Map<string, number>): NameCount[] {
  return [...counts]
    .map(([name, n]) => ({ name, count: n }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** A whole, non-negative count. Safe integers only, so sums over the line limit stay finite. */
function count(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null;
}

function fail(code: TranscriptIssueCode, message: string): TranscriptResult {
  return { ok: false, issues: [{ code, message }] };
}
