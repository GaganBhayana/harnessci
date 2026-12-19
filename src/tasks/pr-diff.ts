/**
 * Rebuilds a git unified diff from the changed files GitHub lists for a pull request.
 *
 * forge-core's GitHub client returns a PR's changes as `GET /pulls/{n}/files` entries: a status,
 * the paths and the file's hunks as `patch`, without the `diff --git` headers. This module writes
 * those headers back so the result reads like `git diff` and can go to {@link splitDiff}.
 *
 * What the API does not say is filled in conservatively:
 * - file modes are not listed, so added and removed files are written as `100644`; an executable
 *   that a PR adds (a test script, say) is a plain file when the patch is applied;
 * - `patch` is missing for binary files and for diffs GitHub finds too large. A file with no patch
 *   and no changed lines (other than a pure rename) is written as binary, so a binary source file
 *   rejects the PR in {@link splitDiff}; a file with changed lines but no patch rejects it here;
 * - a `changed` file (a mode change) cannot be rebuilt, since its modes are unknown.
 *
 * File entries are untrusted: paths are checked again by the diff parser.
 */

import type { PullRequestFile } from 'forge-core/github';
import { quotePath } from './diff.ts';

/** Why a PR's file list cannot be turned into a diff. */
export type PullRequestDiffIssueCode = 'missing-patch' | 'unsupported-file' | 'incomplete-files';

/** One reason a PR's files could not be rebuilt into a diff. */
export interface PullRequestDiffIssue {
  readonly code: PullRequestDiffIssueCode;
  readonly message: string;
  /** The file it is about, when there is one. */
  readonly path?: string;
}

/** Result of {@link pullRequestDiff}. */
export type PullRequestDiffResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly issues: readonly PullRequestDiffIssue[] };

const ASSUMED_MODE = '100644';

/**
 * Writes the unified diff for `files`, in their order.
 * @param changedFiles The PR's `changed_files` count, when known; a shorter file list (GitHub stops
 *   listing at 3,000 files) is reported as `incomplete-files` rather than mined as a partial diff.
 */
export function pullRequestDiff(files: readonly PullRequestFile[], changedFiles?: number): PullRequestDiffResult {
  if (changedFiles !== undefined && files.length < changedFiles) {
    return fail({ code: 'incomplete-files', message: `GitHub listed ${files.length} of the PR's ${changedFiles} changed files` });
  }
  const parts: string[] = [];
  const issues: PullRequestDiffIssue[] = [];
  for (const file of files) {
    const part = filePart(file);
    if (typeof part === 'string') parts.push(part);
    else issues.push(part);
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, value: parts.join('') };
}

function filePart(file: PullRequestFile): string | PullRequestDiffIssue {
  const path = file.filename;
  const from = file.status === 'renamed' || file.status === 'copied' ? file.previous_filename : path;
  if (from === undefined) return { code: 'unsupported-file', path, message: `a ${file.status} file without its previous name` };
  const header = [`diff --git ${quotePath(`a/${from}`)} ${quotePath(`b/${path}`)}`];
  switch (file.status) {
    case 'added':
      header.push(`new file mode ${ASSUMED_MODE}`);
      break;
    case 'removed':
      header.push(`deleted file mode ${ASSUMED_MODE}`);
      break;
    case 'renamed':
      header.push(`rename from ${quotePath(from)}`, `rename to ${quotePath(path)}`);
      break;
    case 'copied':
      header.push(`copy from ${quotePath(from)}`, `copy to ${quotePath(path)}`);
      break;
    case 'modified':
      break;
    default:
      // `changed` is a mode change and `unchanged` has nothing to rebuild; neither can be written without modes.
      return { code: 'unsupported-file', path, message: `GitHub file status "${statusName(file.status)}" cannot be rebuilt into a diff` };
  }
  const patch = file.patch;
  if (patch === undefined || patch === '') {
    if (file.additions + file.deletions > 0) {
      return { code: 'missing-patch', path, message: 'GitHub sent no patch for this file (the diff is too large for the API)' };
    }
    if (file.status !== 'renamed') {
      header.push(`Binary files ${side('a/', file.status === 'added' ? null : from)} and ${side('b/', file.status === 'removed' ? null : path)} differ`);
    }
    return `${header.join('\n')}\n`;
  }
  header.push(`--- ${side('a/', file.status === 'added' ? null : from)}`, `+++ ${side('b/', file.status === 'removed' ? null : path)}`);
  return `${header.join('\n')}\n${patch.endsWith('\n') ? patch : `${patch}\n`}`;
}

function side(prefix: string, path: string | null): string {
  if (path === null) return '/dev/null';
  const name = quotePath(prefix + path);
  // As git writes it: a name with a space ends in a tab, so readers that expect a timestamp stop there.
  return !name.startsWith('"') && name.includes(' ') ? `${name}\t` : name;
}

/** The status, cut short and limited to plain characters, since it is untrusted text in a message. */
function statusName(status: string): string {
  return status.replace(/[^a-z_-]/gi, '?').slice(0, 20);
}

function fail(issue: PullRequestDiffIssue): PullRequestDiffResult {
  return { ok: false, issues: [issue] };
}
