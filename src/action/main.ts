/**
 * The HarnessCI GitHub Action (see `action.yml` and `docs/action.md`).
 *
 * {@link runAction} does the whole job for one `pull_request` event:
 *
 * 1. refuse any event but `pull_request` (and `pull_request_target`, whose fork PRs step 2 skips):
 *    a review or comment event lets anyone who can comment start paid runs;
 *    read the event payload from `GITHUB_EVENT_PATH` (untrusted JSON, size-capped);
 * 2. skip a PR whose head is in another repository (a fork) before anything reads the model key
 *    or builds an adapter: its config would steer an agent that holds the key;
 * 3. run `harnessci run` for the PR's base and head commits with the action's inputs (the same
 *    validation as the CLI, see `parseRunArgs`);
 * 4. with no agent-config change, stop there and post nothing;
 * 5. otherwise create or update one sticky comment with the HC-009 report through forge-core's
 *    GitHub client (`upsertStickyComment`, marker {@link COMMENT_MARKER}), unless the PR's head
 *    moved during the run: a slow run for an older push must not replace a newer report;
 * 6. exit 1 only on a significant regression, 2 when the run or the comment could not happen.
 *
 * Inputs come as `HARNESSCI_*` environment variables, set by the composite action from its
 * inputs, so no input is ever pasted into a shell script.
 */

import { readFile } from 'node:fs/promises';
import { appendFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ForgeError, err, ok, type Result } from 'forge-core';
import { createGitHubRest, upsertStickyComment, type GitHubRest } from 'forge-core/github';
import { createFetchClient, type HttpClient } from 'forge-core/http';
import { defaultEnvironment, parseRunArgs, type EnvironmentFactory, type RunArgs } from '../cli.ts';
import { runHarness } from '../run/command.ts';

/** First line of the sticky comment; only a comment by the configured author with it is updated. */
export const COMMENT_MARKER = '<!-- harnessci:report -->';
/** The login that posts with the job's `GITHUB_TOKEN`. */
export const DEFAULT_COMMENT_AUTHOR = 'github-actions[bot]';
/** Largest event payload read. */
export const MAX_EVENT_BYTES = 10 * 1024 * 1024;

const SHA = /^[0-9a-f]{40}$/;
const FULL_NAME = /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})$/;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/;
/** Events the action runs for. */
export const PULL_REQUEST_EVENTS: readonly string[] = ['pull_request', 'pull_request_target'];

/** The parts of a `pull_request` event the action uses. */
export interface PullRequestEvent {
  readonly number: number;
  readonly baseSha: string;
  readonly headSha: string;
  /** `owner/repo` of the base repository. */
  readonly baseRepo: string;
  /** `owner/repo` of the head repository; null when the fork was deleted. */
  readonly headRepo: string | null;
}

/** What the action needs from outside; replaced in tests. */
export interface ActionDeps {
  /** The job's environment: `GITHUB_*` and `HARNESSCI_*` variables. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The checkout of the base repository. */
  readonly cwd: string;
  /** Builds git, the adapter and the cache; called only for a PR that is not from a fork. */
  readonly makeEnvironment?: EnvironmentFactory;
  /** HTTP client for the GitHub API. Defaults to forge-core's fetch client. */
  readonly http?: HttpClient;
  readonly log: (line: string) => void;
  /** Writes the report where the job summary or log shows it. */
  readonly report?: (markdown: string) => void;
}

/**
 * How the action ended. `superseded`: the PR's head moved during the run, so the report (for an
 * older commit) was not posted; the exit code still reflects that commit's result.
 */
export interface ActionOutcome {
  readonly exitCode: 0 | 1 | 2;
  readonly status: 'skipped-fork' | 'no-change' | 'commented' | 'superseded' | 'failed';
  readonly comment?: 'created' | 'updated' | 'unchanged';
}

/** Parses a `pull_request` or `pull_request_target` payload. Fails with `INVALID_INPUT` naming the bad field. */
export function parsePullRequestEvent(text: string): Result<PullRequestEvent, ForgeError> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return invalid('the event payload is not JSON');
  }
  const pr = field(value, 'pull_request');
  const number = field(pr, 'number');
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) return invalid('the event has no pull_request.number; run the action on pull_request events');
  const baseSha = field(field(pr, 'base'), 'sha');
  const headSha = field(field(pr, 'head'), 'sha');
  if (typeof baseSha !== 'string' || !SHA.test(baseSha)) return invalid('pull_request.base.sha is not a commit id');
  if (typeof headSha !== 'string' || !SHA.test(headSha)) return invalid('pull_request.head.sha is not a commit id');
  const baseRepo = field(field(field(pr, 'base'), 'repo'), 'full_name');
  if (typeof baseRepo !== 'string' || !FULL_NAME.test(baseRepo)) return invalid('pull_request.base.repo.full_name is not owner/repo');
  const headRepo = field(field(field(pr, 'head'), 'repo'), 'full_name');
  return ok({ number, baseSha, headSha, baseRepo, headRepo: typeof headRepo === 'string' ? headRepo : null });
}

/** True when the PR's head is not in the base repository (compared ignoring case, as GitHub names are). */
export function isForkPullRequest(event: PullRequestEvent): boolean {
  return event.headRepo === null || event.headRepo.toLowerCase() !== event.baseRepo.toLowerCase();
}

/** The `harnessci run` arguments for the event and the `HARNESSCI_*` inputs. */
export function actionRunArgs(event: PullRequestEvent, env: Readonly<Record<string, string | undefined>>): Result<RunArgs, ForgeError> {
  const args = ['--base', event.baseSha, '--head', event.headSha, '--budget-usd', input(env, 'BUDGET_USD')];
  const optional: [string, string][] = [['TASKS', '--tasks'], ['REPEATS', '--repeats'], ['MAX_TURNS', '--max-turns'], ['MODEL', '--model'], ['CACHE_DIR', '--cache-dir']];
  for (const [name, flag] of optional) {
    const value = input(env, name);
    if (value !== '') args.push(`${flag}=${value}`);
  }
  const smoke = input(env, 'SMOKE');
  if (smoke !== '' && smoke !== 'true' && smoke !== 'false') return invalid('smoke must be true or false');
  if (smoke === 'true') args.push('--smoke');
  return parseRunArgs(args);
}

/** Runs the action (see the module comment). Never throws for expected failures. */
export async function runAction(deps: ActionDeps): Promise<ActionOutcome> {
  const failed = (message: string): ActionOutcome => {
    deps.log(`::error::${oneLine(message)}`);
    return { exitCode: 2, status: 'failed' };
  };
  const eventName = deps.env['GITHUB_EVENT_NAME'] ?? '';
  if (!PULL_REQUEST_EVENTS.includes(eventName)) {
    return failed(`run the action on pull_request events, not ${eventName === '' ? 'an unnamed event' : eventName.slice(0, 50)}: other events let people who cannot push start paid runs`);
  }
  const eventPath = deps.env['GITHUB_EVENT_PATH'];
  if (eventPath === undefined || eventPath === '') return failed('GITHUB_EVENT_PATH is not set; run this as a GitHub Action');
  const text = await readEvent(eventPath);
  if (!text.ok) return failed(text.error.message);
  const event = parsePullRequestEvent(text.value);
  if (!event.ok) return failed(event.error.message);
  if (isForkPullRequest(event.value)) {
    deps.log(`::notice::skipped: pull request #${event.value.number} comes from a fork, which must never get the model key`);
    return { exitCode: 0, status: 'skipped-fork' };
  }
  const author = input(deps.env, 'COMMENT_AUTHOR') || DEFAULT_COMMENT_AUTHOR;
  if (!LOGIN.test(author)) return failed('comment-author is not a GitHub login');
  const token = input(deps.env, 'GITHUB_TOKEN');
  if (token === '') return failed('github-token is empty');
  const args = actionRunArgs(event.value, deps.env);
  if (!args.ok) return failed(args.error.message);

  const environment = (deps.makeEnvironment ?? defaultEnvironment)(args.value, deps.cwd);
  if (!environment.ok) return failed(environment.error.message);
  const outcome = await runHarness(args.value, environment.value);
  for (const message of outcome.messages) deps.log(oneLine(message));
  if (outcome.report === '') {
    if (outcome.exitCode === 0) {
      deps.log('no agent-config change; nothing to run or comment');
      return { exitCode: 0, status: 'no-change' };
    }
    return { exitCode: outcome.exitCode, status: 'failed' };
  }
  deps.report?.(outcome.report);

  const [owner, repo] = event.value.baseRepo.split('/') as [string, string];
  const rest: GitHubRest = createGitHubRest({ http: deps.http ?? createFetchClient(), token, userAgent: 'harnessci' });
  const current = await rest.getPullRequest({ owner, repo }, event.value.number);
  if (!current.ok) {
    deps.log(`::warning::could not check whether pull request #${event.value.number} moved on (${current.error.code}); posting the report anyway`);
  } else if (current.value.head.sha !== event.value.headSha) {
    deps.log(`::notice::pull request #${event.value.number} moved to ${short(current.value.head.sha)} during the run; the report for ${short(event.value.headSha)} is not posted over the newer run's`);
    return { exitCode: outcome.exitCode, status: 'superseded' };
  }
  const comment = await upsertStickyComment(rest, { owner, repo, number: event.value.number }, COMMENT_MARKER, outcome.report, { author });
  if (!comment.ok) {
    deps.log(`::error::${oneLine(`could not post the report comment (${comment.error.code}): ${describe(comment.error)}`)}`);
    return { exitCode: outcome.exitCode === 1 ? 1 : 2, status: 'failed' };
  }
  if (outcome.exitCode === 1) deps.log('::error::significant regression; see the report comment');
  return { exitCode: outcome.exitCode, status: 'commented', comment: comment.value.action };
}

async function readEvent(path: string): Promise<Result<string, ForgeError>> {
  try {
    const bytes = await readFile(path);
    if (bytes.length > MAX_EVENT_BYTES) return invalid(`the event payload is over ${MAX_EVENT_BYTES} bytes`);
    return ok(bytes.toString('utf8'));
  } catch (error) {
    return err(new ForgeError('NOT_FOUND', 'cannot read the event payload at GITHUB_EVENT_PATH', { cause: error }));
  }
}

function input(env: Readonly<Record<string, string | undefined>>, name: string): string {
  return (env[`HARNESSCI_${name}`] ?? '').trim();
}

/** The error's message and, for an API error, GitHub's own message (for example a missing scope). */
function describe(error: ForgeError): string {
  const github = field(error.details, 'githubMessage');
  return typeof github === 'string' ? `${error.message}: ${github.slice(0, 300)}` : error.message;
}

/** The first 12 characters of a commit id, or a placeholder for anything that is not one. */
function short(sha: string): string {
  return SHA.test(sha) ? sha.slice(0, 12) : '(not a commit id)';
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>)[name] : undefined;
}

/** Workflow commands end at a newline, so messages are kept on one line. */
function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').slice(0, 2000);
}

function invalid(message: string): Result<never, ForgeError> {
  return err(new ForgeError('INVALID_INPUT', message));
}

function isEntryPoint(entry: string | undefined): boolean {
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint(process.argv[1])) {
  const outcome = await runAction({
    env: process.env,
    cwd: process.env['GITHUB_WORKSPACE'] ?? process.cwd(),
    log: (line) => process.stdout.write(`${line}\n`),
    report: (markdown) => {
      const summary = process.env['GITHUB_STEP_SUMMARY'];
      if (summary !== undefined && summary !== '') appendFileSync(summary, markdown);
    },
  });
  process.exitCode = outcome.exitCode;
}
