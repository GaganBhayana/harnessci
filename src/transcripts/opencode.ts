/**
 * Parser for OpenCode transcripts.
 *
 * `opencode run --format json` prints one JSON object per line (JSONL). Every line has `type`,
 * `timestamp` (milliseconds) and `sessionID`; all but `error` carry a `part`:
 *
 * - `step_start`: one model call begins (`part.type` `step-start`);
 * - `text`: the model's text in `part.text`;
 * - `reasoning`: the model's reasoning in `part.text`, when the model returns it;
 * - `tool_use`: a finished tool call: `part.tool` (such as `bash`, `read`, `edit`, `skill`),
 *   `part.callID` and `part.state` with `status` `completed` (`input`, `output`) or `error`
 *   (`input`, `error`);
 * - `step_finish`: the model call ended, with `part.reason` (`tool-calls` when the agent goes on,
 *   `stop` or another reason when it is done), `part.cost` in US dollars and `part.tokens`
 *   (`input` without cached tokens, `output`, `reasoning`, `cache.read`, `cache.write`);
 * - `error`: the session failed, with `error.name` and `error.data.message`.
 *
 * {@link parseOpenCodeTranscript} turns those lines into the same events and summary as
 * `parseClaudeTranscript` (see `src/transcripts/claude.ts`). A tool call is a `tool-call` named as
 * OpenCode names it, plus a `tool-result` (an error when the state is `error`); a call to the
 * `skill` tool also counts the skill in `input.name`. Each `step_finish` is a `usage` event with
 * reasoning tokens counted as output, as Anthropic counts thinking. OpenCode prints no result line:
 * the parser adds a `result` event once a step has finished with a reason other than `tool-calls`
 * and no step is open, or after an `error` line, which always makes the result an error. Cost and
 * turns (finished steps, one model call each) are summed over the steps, and are null until the
 * run has ended, as for Claude Code.
 *
 * Like the other parsers, it never throws on bad input: malformed lines and unknown types are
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

type Json = Record<string, unknown>;
type Base = { readonly line: number; readonly messageId: string | null; readonly parentToolUseId: null };

/** Parses OpenCode `run --format json` output into events and a summary. Never throws. */
export function parseOpenCodeTranscript(text: string): TranscriptResult {
  if (text.length > MAX_TRANSCRIPT_LENGTH) return fail('too-large', `transcript is longer than ${MAX_TRANSCRIPT_LENGTH} characters`);
  const body = text.replace(/^\uFEFF/, '');
  if (tooManyLines(body)) return fail('too-many-lines', `transcript has more than ${MAX_TRANSCRIPT_LINES} lines`);
  const state = new OpenCodeState();
  body.split('\n').forEach((raw, index) => state.readLine(raw, index + 1));
  return { ok: true, value: state.finish() };
}

class OpenCodeState {
  readonly events: TranscriptEvent[] = [];
  readonly issues: TranscriptIssue[] = [];
  droppedIssues = 0;
  readonly toolCounts = new Map<string, number>();
  readonly skillCounts = new Map<string, number>();
  toolErrors = 0;
  sessionId: string | null = null;
  /** True once the first step started and the `init` event was added. */
  started = false;
  openStep = false;
  stepsFinished = 0;
  lastFinishLine = 0;
  lastReason: string | null = null;
  /** Line of the last `error`; 0 when there is none. */
  errorLine = 0;
  costUsd = 0;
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
    // The first line with a session id names the session, also an error before any step (an
    // unknown model, a refused key) or a step line without one.
    this.sessionId ??= str(value.sessionID) ?? (isObject(value.part) ? str(value.part.sessionID) : null);
    if (value.type === 'error') {
      this.readError(value.error, line);
      return;
    }
    const part = value.part;
    if (!isObject(part)) {
      this.issue({ code: 'invalid-message', line, message: 'line has no `part` object' });
      return;
    }
    const base: Base = { line, messageId: str(part.messageID), parentToolUseId: null };
    switch (value.type) {
      case 'step_start':
        if (!this.started) {
          this.started = true;
          this.events.push({ kind: 'init', line, sessionId: this.sessionId, model: null, tools: [], version: null });
        }
        this.openStep = true;
        return;
      case 'text':
        this.events.push({ kind: 'text', ...base, text: str(part.text) ?? '' });
        return;
      case 'reasoning':
        this.events.push({ kind: 'thinking', ...base, length: (str(part.text) ?? '').length });
        return;
      case 'tool_use':
        this.readTool(part, base);
        return;
      case 'step_finish':
        this.readStepFinish(part, base);
        return;
      default:
        this.issue({ code: 'unknown-type', line, message: 'unknown event type; line skipped' });
    }
  }

  readError(error: unknown, line: number): void {
    const data = isObject(error) && isObject(error.data) ? error.data : {};
    const message = str(data.message) ?? (isObject(error) ? str(error.name) : null) ?? '';
    this.events.push({ kind: 'text', line, messageId: null, parentToolUseId: null, text: message });
    this.errorLine = line;
  }

  readTool(part: Json, base: Base): void {
    const name = str(part.tool) ?? 'unknown';
    const state = isObject(part.state) ? part.state : {};
    const input = state.input ?? null;
    const id = str(part.callID);
    this.events.push({ kind: 'tool-call', ...base, id, name, input });
    this.toolCounts.set(name, (this.toolCounts.get(name) ?? 0) + 1);
    if (name === 'skill' && isObject(input) && typeof input.name === 'string') {
      this.skillCounts.set(input.name, (this.skillCounts.get(input.name) ?? 0) + 1);
    }
    // The CLI prints a tool only once it has ended; a pending or running state has no result yet.
    if (state.status !== 'completed' && state.status !== 'error') return;
    const isError = state.status === 'error';
    const full = (isError ? str(state.error) : str(state.output)) ?? '';
    const truncated = full.length > MAX_TOOL_RESULT_TEXT;
    const text = truncated ? full.slice(0, MAX_TOOL_RESULT_TEXT) : full;
    this.events.push({ kind: 'tool-result', ...base, toolUseId: id, isError, text, truncated });
    if (isError) this.toolErrors += 1;
  }

  readStepFinish(part: Json, base: Base): void {
    this.openStep = false;
    this.stepsFinished += 1;
    this.lastFinishLine = base.line;
    this.lastReason = str(part.reason);
    const cost = part.cost;
    // A cost that would make the sum infinite is dropped, so the total stays a number.
    if (typeof cost === 'number' && cost >= 0 && Number.isFinite(this.costUsd + cost)) this.costUsd += cost;
    const tokens = isObject(part.tokens) ? part.tokens : {};
    const cache = isObject(tokens.cache) ? tokens.cache : {};
    const usage: TokenUsage = {
      input: count(tokens.input) ?? 0,
      output: (count(tokens.output) ?? 0) + (count(tokens.reasoning) ?? 0),
      cacheRead: count(cache.read) ?? 0,
      cacheCreation: count(cache.write) ?? 0,
    };
    this.events.push({ kind: 'usage', ...base, usage });
    this.tokens.input += usage.input;
    this.tokens.output += usage.output;
    this.tokens.cacheRead += usage.cacheRead;
    this.tokens.cacheCreation += usage.cacheCreation;
  }

  issue(issue: TranscriptIssue): void {
    if (this.issues.length < MAX_ISSUES) this.issues.push(issue);
    else this.droppedIssues += 1;
  }

  finish(): ParsedTranscript {
    const failed = this.errorLine > 0;
    const stopped = !this.openStep && this.stepsFinished > 0 && this.lastReason !== 'tool-calls';
    const completed = failed || stopped;
    if (completed) {
      this.events.push({
        kind: 'result',
        line: Math.max(this.lastFinishLine, this.errorLine),
        subtype: failed ? 'error' : 'success',
        isError: failed,
        numTurns: this.stepsFinished,
        durationMs: null,
        costUsd: this.costUsd,
        usage: { ...this.tokens },
      });
    } else {
      this.issue({ code: 'no-result', message: 'transcript has no finished last step; the run may not have finished' });
    }
    return {
      events: this.events,
      summary: {
        sessionId: this.sessionId,
        model: null,
        completed,
        isError: completed ? failed : null,
        subtype: completed ? (failed ? 'error' : 'success') : null,
        tokens: { ...this.tokens },
        tokensSource: completed ? 'result' : 'messages',
        costUsd: completed ? this.costUsd : null,
        numTurns: completed ? this.stepsFinished : null,
        durationMs: null,
        toolCalls: [...this.toolCounts.values()].reduce((a, b) => a + b, 0),
        toolCounts: sortedCounts(this.toolCounts),
        toolErrors: this.toolErrors,
        skills: sortedCounts(this.skillCounts),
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
