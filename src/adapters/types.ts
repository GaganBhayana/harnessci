/**
 * The interface every harness adapter implements.
 *
 * A harness is an agent CLI that HarnessCI runs headless (Claude Code first, then Codex and
 * OpenCode). An adapter knows how to start it on one task in a prepared worktree (see
 * `src/runner/worktree.ts`), within limits, and how to read what it printed. Running the task's
 * setup and check commands is the same for every harness (see `src/adapters/commands.ts`).
 */

import type { ForgeError, Result } from 'forge-core';
import type { Worktree } from '../runner/worktree.ts';
import type { Task } from '../tasks/model.ts';
import type { TranscriptResult } from '../transcripts/claude.ts';

/** Limits for one run. They are part of what a cached result depends on (see `src/cache/key.ts`). */
export interface RunLimits {
  /** Most agent turns. */
  readonly maxTurns: number;
  /** Most the agent may spend, in US dollars. The harness enforces it between turns, so a run can go a little over. */
  readonly budgetUsd: number;
  /** Wall-clock limit for the agent, in milliseconds. Defaults to the task's `timeoutSec`. */
  readonly timeoutMs?: number;
}

/**
 * How the agent process ended:
 * - `completed`: it exited with code 0;
 * - `failed`: it exited with another code or was ended by a signal, such as at the turn limit;
 * - `timeout`: it ran past {@link RunLimits.timeoutMs} and was killed.
 */
export type AgentStatus = 'completed' | 'failed' | 'timeout';

/** The agent process's exit. */
export interface AgentExit {
  readonly status: AgentStatus;
  /** Exit code, or null when the process was killed or ended by a signal. */
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** Wall time of the agent process, in milliseconds. */
  readonly wallTimeMs: number;
  /** True when the agent printed more than the transcript limit and the transcript was cut. */
  readonly outputTruncated: boolean;
  /**
   * The end of what the agent wrote to stderr, with the model key hidden and token-shaped strings
   * masked; it starts with `OUTPUT_CUT_MARKER` when stderr went past the transcript limit. Untrusted text.
   */
  readonly stderrTail: string;
}

/**
 * Whether the transcript could be read:
 * - `complete`: every line parsed and it ends with a result line;
 * - `incomplete`: it parsed but has no result line, as after a timeout or a crash;
 * - `malformed`: lines that are not JSON or not messages, more than one result line, output cut
 *   at the limit, or a transcript too large to parse at all.
 *
 * Unknown message types alone do not make a transcript malformed; harnesses add new ones.
 */
export type TranscriptStatus = 'complete' | 'incomplete' | 'malformed';

/**
 * How the task's check ended: `passed` or `failed` by its exit code, `timeout` when it was killed
 * at its limit, `skipped` when it did not run because the agent timed out.
 */
export type CheckStatus = 'passed' | 'failed' | 'timeout' | 'skipped';

/** The task's check command and what it returned. Fits `CheckOutcome` in `src/metrics.ts`. */
export interface CheckRun {
  readonly status: CheckStatus;
  /** Exit code; null when the check did not run, timed out or was ended by a signal. */
  readonly exitCode: number | null;
  /** The task's `check.expectExit`. */
  readonly expectExit: number;
  /** Wall time of the check, in milliseconds; null when it did not run. */
  readonly wallTimeMs: number | null;
  /** True when the check printed more than was kept, so {@link CheckRun.outputTail} is not the end of its output. */
  readonly outputTruncated: boolean;
  /**
   * The end of the check's stdout and stderr as kept, with the model key hidden and token-shaped
   * strings masked; it starts with `OUTPUT_CUT_MARKER` when the output was cut. Untrusted text.
   */
  readonly outputTail: string;
}

/** Everything one run of a harness on one task produced. */
export interface HarnessRun {
  readonly agent: AgentExit;
  readonly transcriptStatus: TranscriptStatus;
  /**
   * The parsed transcript and its issues, or why it could not be parsed (see
   * `src/transcripts/claude.ts`). The model key's value is replaced with `[REDACTED]` before parsing.
   */
  readonly transcript: TranscriptResult;
  readonly check: CheckRun;
  /**
   * Limits the harness could not enforce on this run, such as `maxTurns` and `budgetUsd` for
   * Codex, which has no flags for them. Absent or empty when every limit was passed on. The
   * agent timeout is always enforced, by the runner.
   */
  readonly unenforcedLimits?: readonly UnenforcedLimit[];
}

/** A {@link RunLimits} field a harness has no way to enforce. */
export type UnenforcedLimit = 'maxTurns' | 'budgetUsd';

/** One agent harness, run headless. */
export interface HarnessAdapter {
  /** Stable name used in cache keys and reports, such as `claude-code`. */
  readonly name: string;
  /** The installed harness's version, such as `2.3.0`. Part of every cache key. */
  version(): Promise<Result<string, ForgeError>>;
  /**
   * Runs the task's setup, then the agent on the task's prompt in `worktree`, then the task's
   * check. An agent that fails, times out or prints a malformed transcript is still a run;
   * only a run that cannot happen (missing harness or model key, failed setup) is an error.
   */
  run(task: Task, worktree: Worktree, limits: RunLimits): Promise<Result<HarnessRun, ForgeError>>;
}
