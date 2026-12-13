/**
 * Parser for Claude Code transcripts.
 *
 * `claude -p --output-format stream-json --verbose` prints one JSON object per line:
 *
 * - `system` with `subtype: "init"`: session id, model, tools and Claude Code version;
 * - `assistant`: an API message whose `message.content` holds `text`, `thinking` and `tool_use`
 *   blocks. Claude Code prints one line per content block, so the same `message.id` and the same
 *   `usage` repeat across lines;
 * - `user`: tool results (`tool_result` blocks with `tool_use_id` and `is_error`);
 * - `result`: the run's totals (`total_cost_usd`, `usage`, `num_turns`, `duration_ms`,
 *   `is_error`, `subtype`).
 *
 * {@link parseClaudeTranscript} turns those lines into typed events and a summary of tokens,
 * cost, tool calls, tool errors and skills invoked. Token totals come from the `result` line when
 * there is one; otherwise they are summed over assistant messages, counting each message id once.
 *
 * A transcript is untrusted output of an agent run, so the parser never throws on bad input: blank
 * lines are skipped, malformed lines and unknown types are reported as issues with their line
 * number, and only input over the size or line limits is rejected as a whole. Nothing in the
 * transcript is executed or interpreted beyond reading these fields.
 */

/** Longest transcript accepted, in characters. */
export const MAX_TRANSCRIPT_LENGTH = 64 * 1024 * 1024;
/** Most lines accepted in one transcript. */
export const MAX_TRANSCRIPT_LINES = 200_000;
/** Longest tool result text kept on an event; longer text is cut and marked `truncated`. */
export const MAX_TOOL_RESULT_TEXT = 4096;
/** Most non-fatal issues kept; later ones are counted in {@link ParsedTranscript.droppedIssues}. */
export const MAX_ISSUES = 100;

/** Token counts as the Anthropic API reports them. */
export interface TokenUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheCreation: number;
}

interface EventBase {
  /** 1-based line of the transcript the event came from. */
  readonly line: number;
}

interface MessageEventBase extends EventBase {
  /** API message id, when the line has one. */
  readonly messageId: string | null;
  /** Set when the message comes from a subagent: the id of the `Task` tool call that started it. */
  readonly parentToolUseId: string | null;
}

/** One event read from a transcript. */
export type TranscriptEvent =
  | (EventBase & {
      readonly kind: 'init';
      readonly sessionId: string | null;
      readonly model: string | null;
      readonly tools: readonly string[];
      readonly version: string | null;
    })
  | (MessageEventBase & { readonly kind: 'text'; readonly text: string })
  | (MessageEventBase & { readonly kind: 'thinking'; readonly length: number })
  /** `id` is null when the `tool_use` block has none, so it never matches another call or result. */
  | (MessageEventBase & { readonly kind: 'tool-call'; readonly id: string | null; readonly name: string; readonly input: unknown })
  | (MessageEventBase & {
      readonly kind: 'tool-result';
      /** Id of the call this answers; null when the block has none. */
      readonly toolUseId: string | null;
      readonly isError: boolean;
      readonly text: string;
      readonly truncated: boolean;
    })
  /** Usage of one assistant message, once per message id (the last value seen wins). */
  | (MessageEventBase & { readonly kind: 'usage'; readonly usage: TokenUsage })
  | (EventBase & {
      readonly kind: 'result';
      readonly subtype: string | null;
      readonly isError: boolean;
      readonly numTurns: number | null;
      readonly durationMs: number | null;
      readonly costUsd: number | null;
      readonly usage: TokenUsage | null;
    });

/** A count per name, sorted by count (highest first), then name. */
export interface NameCount {
  readonly name: string;
  readonly count: number;
}

/** What a run did, summed over the transcript. */
export interface TranscriptSummary {
  readonly sessionId: string | null;
  readonly model: string | null;
  /** True when the transcript ends with a `result` line. */
  readonly completed: boolean;
  /** From the `result` line; null when there is none. */
  readonly isError: boolean | null;
  readonly subtype: string | null;
  readonly tokens: TokenUsage;
  /** `result` when the totals come from the result line, `messages` when summed per message. */
  readonly tokensSource: 'result' | 'messages';
  /** Total cost reported by Claude Code; null without a result line. */
  readonly costUsd: number | null;
  readonly numTurns: number | null;
  readonly durationMs: number | null;
  readonly toolCalls: number;
  readonly toolCounts: readonly NameCount[];
  /** Tool results marked `is_error`. */
  readonly toolErrors: number;
  /** Skills invoked through the `Skill` tool. */
  readonly skills: readonly NameCount[];
}

/** Why a line, or the whole transcript, could not be read. */
export type TranscriptIssueCode =
  | 'too-large'
  | 'too-many-lines'
  | 'malformed-json'
  | 'invalid-message'
  | 'unknown-type'
  | 'multiple-results'
  | 'no-result';

/** One problem found while parsing. `line` is 1-based when the issue is about one line. */
export interface TranscriptIssue {
  readonly code: TranscriptIssueCode;
  readonly message: string;
  readonly line?: number;
}

/** A parsed transcript. `issues` lists lines that were skipped or are suspicious. */
export interface ParsedTranscript {
  readonly events: readonly TranscriptEvent[];
  readonly summary: TranscriptSummary;
  readonly issues: readonly TranscriptIssue[];
  /** Issues not kept because there were more than {@link MAX_ISSUES}. */
  readonly droppedIssues: number;
}

/** Result of {@link parseClaudeTranscript}: fails only when the input is over a limit. */
export type TranscriptResult =
  | { readonly ok: true; readonly value: ParsedTranscript }
  | { readonly ok: false; readonly issues: readonly TranscriptIssue[] };

/** Top-level types that are known and carry nothing the summary needs. */
const IGNORED_TYPES: ReadonlySet<string> = new Set(['stream_event']);

type Json = Record<string, unknown>;

/** Parses Claude Code `stream-json` output into events and a summary. Never throws. */
export function parseClaudeTranscript(text: string): TranscriptResult {
  if (text.length > MAX_TRANSCRIPT_LENGTH) {
    return fail('too-large', `transcript is longer than ${MAX_TRANSCRIPT_LENGTH} characters`);
  }
  const body = text.replace(/^\uFEFF/, '');
  if (countLines(body, MAX_TRANSCRIPT_LINES + 1) > MAX_TRANSCRIPT_LINES) {
    return fail('too-many-lines', `transcript has more than ${MAX_TRANSCRIPT_LINES} lines`);
  }
  const lines = body.split('\n');
  const state = new ParseState();
  lines.forEach((raw, index) => state.readLine(raw, index + 1));
  return { ok: true, value: state.finish() };
}

class ParseState {
  readonly events: TranscriptEvent[] = [];
  readonly issues: TranscriptIssue[] = [];
  droppedIssues = 0;
  /** Index in `events` of the usage event for each message id. */
  readonly usageIndex = new Map<string, number>();
  readonly toolCounts = new Map<string, number>();
  readonly skillCounts = new Map<string, number>();
  toolErrors = 0;
  init: Extract<TranscriptEvent, { kind: 'init' }> | null = null;
  result: Extract<TranscriptEvent, { kind: 'result' }> | null = null;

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
      case 'system':
        if (value.subtype === 'init') this.readInit(value, line);
        return;
      case 'assistant':
      case 'user':
        this.readMessage(value, line);
        return;
      case 'result':
        this.readResult(value, line);
        return;
      default:
        if (!IGNORED_TYPES.has(value.type)) {
          this.issue({ code: 'unknown-type', line, message: 'unknown message type; line skipped' });
        }
    }
  }

  readInit(value: Json, line: number): void {
    const tools = Array.isArray(value.tools) ? value.tools.filter((t): t is string => typeof t === 'string') : [];
    const event = {
      kind: 'init',
      line,
      sessionId: str(value.session_id),
      model: str(value.model),
      tools,
      version: str(value.claude_code_version),
    } as const;
    this.init ??= event;
    this.events.push(event);
  }

  readMessage(value: Json, line: number): void {
    const message = value.message;
    if (!isObject(message) || (typeof message.content !== 'string' && !Array.isArray(message.content))) {
      this.issue({ code: 'invalid-message', line, message: `\`${String(value.type)}\` line has no message content` });
      return;
    }
    const base = { line, messageId: str(message.id), parentToolUseId: str(value.parent_tool_use_id) };
    const blocks = Array.isArray(message.content) ? message.content : [];
    if (value.type === 'assistant') {
      if (typeof message.content === 'string') this.events.push({ kind: 'text', ...base, text: message.content });
      for (const block of blocks) this.readAssistantBlock(block, base);
      const usage = readUsage(message.usage);
      if (usage !== null) this.recordUsage(base, usage);
    } else {
      for (const block of blocks) this.readUserBlock(block, base);
    }
  }

  readAssistantBlock(block: unknown, base: MessageEventBase): void {
    if (!isObject(block)) return;
    if (block.type === 'text' && typeof block.text === 'string') {
      this.events.push({ kind: 'text', ...base, text: block.text });
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      this.events.push({ kind: 'thinking', ...base, length: block.thinking.length });
    } else if (block.type === 'tool_use' && typeof block.name === 'string') {
      this.events.push({ kind: 'tool-call', ...base, id: str(block.id), name: block.name, input: block.input ?? null });
      bump(this.toolCounts, block.name);
      if (block.name === 'Skill' && isObject(block.input) && typeof block.input.skill === 'string') {
        bump(this.skillCounts, block.input.skill);
      }
    }
  }

  readUserBlock(block: unknown, base: MessageEventBase): void {
    if (!isObject(block) || block.type !== 'tool_result') return;
    const isError = block.is_error === true;
    const full = resultText(block.content);
    const truncated = full.length > MAX_TOOL_RESULT_TEXT;
    const text = truncated ? cut(full, MAX_TOOL_RESULT_TEXT) : full;
    this.events.push({ kind: 'tool-result', ...base, toolUseId: str(block.tool_use_id), isError, text, truncated });
    if (isError) this.toolErrors += 1;
  }

  /** One usage event per message id; a later line for the same id replaces the earlier value. */
  recordUsage(base: MessageEventBase, usage: TokenUsage): void {
    const event = { kind: 'usage', ...base, usage } as const;
    const known = base.messageId === null ? undefined : this.usageIndex.get(base.messageId);
    if (known === undefined) {
      if (base.messageId !== null) this.usageIndex.set(base.messageId, this.events.length);
      this.events.push(event);
    } else {
      const first = this.events[known];
      this.events[known] = { ...event, line: first?.line ?? base.line };
    }
  }

  readResult(value: Json, line: number): void {
    if (this.result !== null) {
      this.issue({ code: 'multiple-results', line, message: 'more than one `result` line; the last one is used' });
    }
    const event = {
      kind: 'result',
      line,
      subtype: str(value.subtype),
      isError: value.is_error === true,
      numTurns: count(value.num_turns),
      durationMs: count(value.duration_ms),
      costUsd: count(value.total_cost_usd) ?? count(value.cost_usd),
      usage: readUsage(value.usage),
    } as const;
    this.result = event;
    this.events.push(event);
  }

  issue(issue: TranscriptIssue): void {
    if (this.issues.length < MAX_ISSUES) this.issues.push(issue);
    else this.droppedIssues += 1;
  }

  finish(): ParsedTranscript {
    if (this.result === null) this.issue({ code: 'no-result', message: 'transcript has no `result` line; the run may not have finished' });
    const result = this.result;
    const summed = this.sumMessageUsage();
    const summary: TranscriptSummary = {
      sessionId: this.init?.sessionId ?? null,
      model: this.init?.model ?? null,
      completed: result !== null,
      isError: result?.isError ?? null,
      subtype: result?.subtype ?? null,
      tokens: result?.usage ?? summed,
      tokensSource: result?.usage ? 'result' : 'messages',
      costUsd: result?.costUsd ?? null,
      numTurns: result?.numTurns ?? null,
      durationMs: result?.durationMs ?? null,
      toolCalls: [...this.toolCounts.values()].reduce((a, b) => a + b, 0),
      toolCounts: sortedCounts(this.toolCounts),
      toolErrors: this.toolErrors,
      skills: sortedCounts(this.skillCounts),
    };
    return { events: this.events, summary, issues: this.issues, droppedIssues: this.droppedIssues };
  }

  sumMessageUsage(): TokenUsage {
    const total = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
    for (const event of this.events) {
      if (event.kind !== 'usage') continue;
      total.input += event.usage.input;
      total.output += event.usage.output;
      total.cacheRead += event.usage.cacheRead;
      total.cacheCreation += event.usage.cacheCreation;
    }
    return total;
  }
}

/**
 * Lines in `text`, counting up to `stop`. A final `\n` ends the last line rather than starting
 * an empty one, so `"a\n"` is one line and `""` is none. Nothing is allocated per line.
 */
function countLines(text: string, stop: number): number {
  let lines = 0;
  let from = 0;
  while (from < text.length && lines < stop) {
    lines += 1;
    const end = text.indexOf('\n', from);
    if (end === -1) break;
    from = end + 1;
  }
  return lines;
}

/** The first `max` UTF-16 units of `text`, one fewer when the cut would split a surrogate pair. */
function cut(text: string, max: number): string {
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

function readUsage(value: unknown): TokenUsage | null {
  if (!isObject(value)) return null;
  return {
    input: count(value.input_tokens) ?? 0,
    output: count(value.output_tokens) ?? 0,
    cacheRead: count(value.cache_read_input_tokens) ?? 0,
    cacheCreation: count(value.cache_creation_input_tokens) ?? 0,
  };
}

/** Text of a tool result: a string, or the `text` blocks of a content array joined by newlines. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function sortedCounts(counts: Map<string, number>): NameCount[] {
  return [...counts]
    .map(([name, n]) => ({ name, count: n }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function bump(counts: Map<string, number>, name: string): void {
  counts.set(name, (counts.get(name) ?? 0) + 1);
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** A finite, non-negative number, or null. */
function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function fail(code: TranscriptIssueCode, message: string): TranscriptResult {
  return { ok: false, issues: [{ code, message }] };
}
