/**
 * A parser for git's unified diff format and a function that reverses a parsed file patch.
 *
 * Input is the output of `git diff` (or GitHub's `.diff` view of a PR): it must start with a
 * `diff --git` line and use git's default `a/` and `b/` prefixes. Renames, mode changes, quoted
 * paths, `\ No newline at end of file` markers and binary files are understood. Copies
 * (`git diff -C`) are read but cannot be reversed.
 *
 * Diffs are untrusted text, so the parser checks hunk line counts and that every place a path
 * appears agrees, rejects paths with `..` or `.git` segments or with control or invisible
 * formatting characters (quoted or not), and its messages give line numbers, never the diff's own
 * text. Blank lines before the first file and after the last are ignored.
 */

/** How a file changed. A mode-only change is `modified`. */
export type FileStatus = 'added' | 'deleted' | 'modified' | 'renamed' | 'copied';

/** One file's part of a diff. */
export interface FilePatch {
  /** Path before the change, `null` for an added file. */
  readonly oldPath: string | null;
  /** Path after the change, `null` for a deleted file. */
  readonly newPath: string | null;
  readonly status: FileStatus;
  /** True when git reported the file as binary; there are no text hunks then. */
  readonly binary: boolean;
  /** Lines added and removed in text hunks. */
  readonly additions: number;
  readonly deletions: number;
  /** This file's part of the diff, exactly as given, ending in a newline. */
  readonly text: string;
}

/** Why a diff could not be read. `line` is 1-based, when known. */
export interface DiffIssue {
  readonly code: 'too-large' | 'malformed-diff' | 'unsafe-path';
  readonly message: string;
  readonly line?: number;
}

/** Result of {@link parseUnifiedDiff}. Files are in diff order. */
export type DiffParseResult =
  | { readonly ok: true; readonly value: readonly FilePatch[] }
  | { readonly ok: false; readonly issue: DiffIssue };

/** Largest diff accepted, in UTF-16 code units. */
export const MAX_DIFF_LENGTH = 16 * 1024 * 1024;

const HUNK_HEADER = /^@@ -(\d+(?:,\d+)?) \+(\d+(?:,\d+)?) @@(.*)$/;
const INDEX_LINE = /^index ([0-9a-f]+)\.\.([0-9a-f]+)( [0-7]+)?$/;
const MODE = /^[0-7]{6}$/;

/** One hunk of a text file patch. */
export interface Hunk {
  readonly oldRange: string;
  readonly newRange: string;
  readonly tail: string;
  /** Body lines with their first character, `\` markers included; an empty context line is `' '`. */
  readonly lines: readonly string[];
}

/** A parsed file with what {@link reverseFilePatch} needs. */
export interface ParsedFile extends FilePatch {
  readonly oldMode?: string;
  readonly newMode?: string;
  /** Mode of an added or deleted file. */
  readonly fileMode?: string;
  readonly similarity?: string;
  readonly index?: { readonly from: string; readonly to: string; readonly mode: string };
  readonly hunks: readonly Hunk[];
}

/** Parses a git unified diff into one {@link FilePatch} per file. */
export function parseUnifiedDiff(text: string): DiffParseResult {
  const parsed = parseDiffFiles(text);
  return parsed.ok ? { ok: true, value: parsed.value.map(toFilePatch) } : parsed;
}

/** As {@link parseUnifiedDiff}, keeping the details needed to reverse each file. */
export function parseDiffFiles(text: string):
  | { readonly ok: true; readonly value: readonly ParsedFile[] }
  | { readonly ok: false; readonly issue: DiffIssue } {
  if (text.length > MAX_DIFF_LENGTH) {
    return { ok: false, issue: { code: 'too-large', message: `diff is longer than ${MAX_DIFF_LENGTH} characters` } };
  }
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  let at = 0;
  while (at < lines.length && isBlank(lines[at])) at++;
  // Lines from `tail` on are all blank; they may still be empty context lines of the last hunk.
  let tail = lines.length;
  while (tail > at && isBlank(lines[tail - 1])) tail--;
  const files: ParsedFile[] = [];
  try {
    while (at < lines.length) {
      const end = nextFileStart(lines, at + 1);
      files.push(parseFile(lines, at, end, tail));
      at = end;
    }
  } catch (error) {
    if (error instanceof DiffError) return { ok: false, issue: error.issue };
    throw error;
  }
  return { ok: true, value: files };
}

class DiffError extends Error {
  readonly issue: DiffIssue;
  constructor(issue: DiffIssue) {
    super(issue.message);
    this.issue = issue;
  }
}

function fail(line: number, message: string, code: DiffIssue['code'] = 'malformed-diff'): never {
  throw new DiffError({ code, message, line: line + 1 });
}

function nextFileStart(lines: readonly string[], from: number): number {
  // Hunk bodies are skipped by count in parseFile; a `diff --git` line inside one would be
  // content, so only lines outside hunks are boundaries. parseFile checks that the slice it
  // gets is fully consumed, which catches a boundary found inside a hunk.
  let at = from;
  while (at < lines.length) {
    const line = lines[at] ?? '';
    if (line.startsWith('diff --git ')) return at;
    const hunk = HUNK_HEADER.exec(stripCr(line));
    at = hunk ? skipHunk(lines, at, hunk) : at + 1;
  }
  return at;
}

function skipHunk(lines: readonly string[], at: number, header: RegExpExecArray): number {
  let oldLeft = rangeCount(header[1] ?? '');
  let newLeft = rangeCount(header[2] ?? '');
  let i = at + 1;
  while ((oldLeft > 0 || newLeft > 0) && i < lines.length) {
    const first = (lines[i] ?? '')[0];
    if (first === '-') oldLeft--;
    else if (first === '+') newLeft--;
    else if (first !== '\\') {
      oldLeft--;
      newLeft--;
    }
    i++;
  }
  while (i < lines.length && (lines[i] ?? '').startsWith('\\')) i++;
  return i;
}

function rangeCount(range: string): number {
  const comma = range.indexOf(',');
  return comma < 0 ? 1 : Number(range.slice(comma + 1));
}

function isBlank(line: string | undefined): boolean {
  return line === '' || line === '\r';
}

function stripCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

interface Draft {
  oldMode?: string;
  newMode?: string;
  fileMode?: string;
  kind?: 'added' | 'deleted';
  similarity?: string;
  renameFrom?: string;
  renameTo?: string;
  copy?: boolean;
  index?: { from: string; to: string; mode: string };
  minus?: string | null;
  plus?: string | null;
  binary: boolean;
}

function parseFile(lines: readonly string[], start: number, fileEnd: number, tail: number): ParsedFile {
  const header = stripCr(lines[start] ?? '');
  if (!header.startsWith('diff --git ')) fail(start, 'expected a "diff --git" line');
  const draft: Draft = { binary: false };
  let end = fileEnd;
  let at = start + 1;
  while (at < end && !(lines[at] ?? '').startsWith('@@')) {
    if (at >= tail) end = at;
    else if (readHeaderLine(stripCr(lines[at] ?? ''), draft, at) === 'binary-data') {
      at = end;
      break;
    } else at++;
  }
  const hunks: Hunk[] = [];
  while (at < end) {
    const hunk = readHunk(lines, at, end, tail);
    hunks.push(hunk.hunk);
    at = hunk.next;
    if (at >= tail) end = Math.min(end, at);
  }
  if ((draft.minus !== undefined) !== (draft.plus !== undefined)) fail(start, 'file has only one of the "---" and "+++" lines');
  if (hunks.length > 0 && draft.minus === undefined) fail(start, 'hunks without "---" and "+++" lines');
  const { oldPath, newPath } = resolvePaths(header.slice('diff --git '.length), draft, start);
  for (const path of [oldPath, newPath]) if (path !== null) checkSafePath(path, start);
  const status: FileStatus = draft.kind ?? (draft.copy ? 'copied' : oldPath !== newPath ? 'renamed' : 'modified');
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line[0] === '+') additions++;
      else if (line[0] === '-') deletions++;
    }
  }
  return {
    oldPath,
    newPath,
    status,
    binary: draft.binary,
    additions,
    deletions,
    text: `${lines.slice(start, end).join('\n')}\n`,
    hunks,
    ...(draft.oldMode !== undefined && { oldMode: draft.oldMode }),
    ...(draft.newMode !== undefined && { newMode: draft.newMode }),
    ...(draft.fileMode !== undefined && { fileMode: draft.fileMode }),
    ...(draft.similarity !== undefined && { similarity: draft.similarity }),
    ...(draft.index !== undefined && { index: draft.index }),
  };
}

/** Reads one extended header, `---` or `+++` line into `draft`. */
function readHeaderLine(line: string, draft: Draft, at: number): 'ok' | 'binary-data' {
  const space = line.indexOf(' ');
  const word = space < 0 ? line : line.slice(0, space);
  const rest = space < 0 ? '' : line.slice(space + 1);
  const mode = (value: string): string => (MODE.test(value) ? value : fail(at, 'bad file mode'));
  if (line.startsWith('old mode ')) draft.oldMode = mode(line.slice(9));
  else if (line.startsWith('new mode ')) draft.newMode = mode(line.slice(9));
  else if (line.startsWith('new file mode ')) setKind(draft, 'added', mode(line.slice(14)), at);
  else if (line.startsWith('deleted file mode ')) setKind(draft, 'deleted', mode(line.slice(18)), at);
  else if (/^(?:dis)?similarity index \d{1,3}%$/.test(line)) draft.similarity = line;
  else if (line.startsWith('rename from ')) draft.renameFrom = unquotePath(line.slice(12), at);
  else if (line.startsWith('rename to ')) draft.renameTo = unquotePath(line.slice(10), at);
  else if (line.startsWith('copy from ')) [draft.copy, draft.renameFrom] = [true, unquotePath(line.slice(10), at)];
  else if (line.startsWith('copy to ')) [draft.copy, draft.renameTo] = [true, unquotePath(line.slice(8), at)];
  else if (word === 'index') draft.index = readIndex(line, at);
  else if (word === '---' && draft.minus === undefined) draft.minus = sidePath(rest, 'a/', at);
  else if (word === '+++' && draft.plus === undefined && draft.minus !== undefined) draft.plus = sidePath(rest, 'b/', at);
  else if (/^Binary files .* differ$/.test(line)) draft.binary = true;
  else if (line === 'GIT binary patch') {
    draft.binary = true;
    return 'binary-data';
  } else fail(at, 'unexpected line in a file header');
  return 'ok';
}

function setKind(draft: Draft, kind: 'added' | 'deleted', mode: string, at: number): void {
  if (draft.kind !== undefined) fail(at, 'file is marked both new and deleted');
  draft.kind = kind;
  draft.fileMode = mode;
}

function readIndex(line: string, at: number): { from: string; to: string; mode: string } {
  const match = INDEX_LINE.exec(line);
  if (!match) fail(at, 'bad index line');
  return { from: match[1] ?? '', to: match[2] ?? '', mode: match[3] ?? '' };
}

/** The path on a `---` or `+++` line without its prefix, or `null` for `/dev/null`. */
function sidePath(rest: string, prefix: string, at: number): string | null {
  if (rest === '/dev/null' || rest.startsWith('/dev/null\t')) return null;
  const name = rest.startsWith('"') ? unquotePath(rest, at, true) : rest.split('\t')[0] ?? '';
  if (!name.startsWith(prefix)) fail(at, `path does not start with "${prefix}"`);
  return name.slice(prefix.length);
}

function readHunk(lines: readonly string[], at: number, end: number, tail: number): { hunk: Hunk; next: number } {
  const header = HUNK_HEADER.exec(stripCr(lines[at] ?? ''));
  if (!header) fail(at, 'expected a hunk header');
  const oldRange = header[1] ?? '';
  const newRange = header[2] ?? '';
  let oldLeft = rangeCount(oldRange);
  let newLeft = rangeCount(newRange);
  const body: string[] = [];
  let i = at + 1;
  while (oldLeft > 0 || newLeft > 0) {
    if (i >= end) fail(at, 'hunk has fewer lines than its header says');
    const line = lines[i] ?? '';
    const first = line[0];
    if (first === '-' && oldLeft > 0) oldLeft--;
    else if (first === '+' && newLeft > 0) newLeft--;
    else if ((first === ' ' || line === '' || line === '\r') && oldLeft > 0 && newLeft > 0) {
      oldLeft--;
      newLeft--;
    } else if (first === '\\' && body.length > 0 && !(body.at(-1) ?? '').startsWith('\\')) {
      body.push(line);
      i++;
      continue;
    } else fail(i, 'hunk line does not match the counts in its header');
    body.push(line === '' || line === '\r' ? ` ${line}` : line);
    i++;
  }
  if (i < end && (lines[i] ?? '').startsWith('\\') && !(body.at(-1) ?? '').startsWith('\\')) body.push(lines[i++] ?? '');
  if (i < end && i < tail && !(lines[i] ?? '').startsWith('@@')) fail(i, 'unexpected line after a hunk');
  return { hunk: { oldRange, newRange, tail: header[3] ?? '', lines: body }, next: i };
}

/** Works out old and new paths and checks that the header, rename and `---`/`+++` lines agree. */
function resolvePaths(headerRest: string, draft: Draft, at: number): { oldPath: string | null; newPath: string | null } {
  const renamed = draft.renameFrom !== undefined || draft.renameTo !== undefined;
  if (renamed && (draft.renameFrom === undefined || draft.renameTo === undefined)) fail(at, 'rename or copy is missing its other half');
  if (renamed && draft.kind !== undefined) fail(at, 'a renamed file cannot also be new or deleted');
  if (draft.renameFrom !== undefined && draft.minus !== undefined && draft.minus !== draft.renameFrom) fail(at, '"---" path does not match the rename');
  if (draft.renameTo !== undefined && draft.plus !== undefined && draft.plus !== draft.renameTo) fail(at, '"+++" path does not match the rename');
  if ((draft.minus === null) !== (draft.kind === 'added' && draft.minus !== undefined)) fail(at, '"---" and "new file mode" disagree');
  if ((draft.plus === null) !== (draft.kind === 'deleted' && draft.plus !== undefined)) fail(at, '"+++" and "deleted file mode" disagree');
  const oldSide = draft.renameFrom ?? draft.minus ?? undefined;
  const newSide = draft.renameTo ?? draft.plus ?? undefined;
  const names = headerNames(headerRest, oldSide ?? newSide, newSide ?? oldSide, at);
  if (names.old !== names.new && !renamed) fail(at, 'file changes name without "rename" or "copy" lines');
  return { oldPath: draft.kind === 'added' ? null : names.old, newPath: draft.kind === 'deleted' ? null : names.new };
}

/**
 * Splits the rest of a `diff --git` line into its two names. When the names are known from other
 * lines, the split must reproduce them; otherwise the two names must be the same, which makes an
 * unquoted name with spaces unambiguous.
 */
function headerNames(rest: string, knownOld: string | undefined, knownNew: string | undefined, at: number): { old: string; new: string } {
  const [first, second] = headerSplit(rest, knownOld, at);
  if (first.startsWith('a/') && second.startsWith('b/')) {
    const old = first.slice(2);
    const next = second.slice(2);
    if (knownOld === undefined ? old === next : old === knownOld && next === knownNew) return { old, new: next };
  }
  return fail(at, 'file header names do not match the rest of the file');
}

/**
 * The one place the two names can be split: around a quoted name, after the known old name, or,
 * with no known name, in the middle (both names are then the same).
 */
function headerSplit(rest: string, knownOld: string | undefined, at: number): [string, string] {
  if (rest.startsWith('"')) {
    const close = closingQuote(rest, 0);
    if (close < 0 || rest[close + 1] !== ' ') fail(at, 'bad quoted path');
    const second = rest.slice(close + 2);
    return [unquote(rest.slice(0, close + 1), at), second.startsWith('"') ? unquote(second, at) : second];
  }
  if (rest.endsWith('"')) {
    const open = rest.lastIndexOf(' "');
    if (open > 0) return [rest.slice(0, open), unquote(rest.slice(open + 1), at)];
  }
  const cut = knownOld === undefined ? (rest.length - 1) / 2 : knownOld.length + 2;
  return Number.isInteger(cut) && rest[cut] === ' ' ? [rest.slice(0, cut), rest.slice(cut + 1)] : ['', ''];
}

function closingQuote(text: string, open: number): number {
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') return i;
  }
  return -1;
}

/**
 * Reads a name that may be C-quoted. With `wholeToken`, the quoted name may be followed by a tab
 * and anything after it, as on `---` and `+++` lines.
 */
function unquotePath(text: string, at: number, wholeToken = false): string {
  if (!text.startsWith('"')) return text;
  const close = closingQuote(text, 0);
  if (close < 0 || (!wholeToken && close !== text.length - 1)) fail(at, 'bad quoted path');
  if (wholeToken && close !== text.length - 1 && text[close + 1] !== '\t') fail(at, 'bad quoted path');
  return unquote(text.slice(0, close + 1), at);
}

const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/** Decodes git's C-style quoting: `"caf\303\251"` is `café`. */
function unquote(quoted: string, at: number): string {
  if (quoted.length < 2 || !quoted.startsWith('"') || !quoted.endsWith('"')) fail(at, 'bad quoted path');
  const chars = [...quoted.slice(1, -1)];
  const bytes: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i] ?? '';
    if (char === '"') fail(at, 'bad quoted path');
    if (char !== '\\') {
      bytes.push(...Buffer.from(char, 'utf8'));
      continue;
    }
    const octal = chars.slice(i + 1, i + 4).join('');
    const escape = ESCAPES[chars[i + 1] ?? ''];
    if (/^[0-3][0-7]{2}$/.test(octal)) {
      bytes.push(parseInt(octal, 8));
      i += 3;
    } else if (escape !== undefined) {
      bytes.push(escape);
      i += 1;
    } else fail(at, 'bad escape in a quoted path');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes));
  } catch {
    return fail(at, 'quoted path is not valid UTF-8', 'unsafe-path');
  }
}

function checkSafePath(path: string, at: number): void {
  const segments = path.split('/');
  if (path === '' || path.startsWith('/') || segments.some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git')) {
    fail(at, 'path is empty, absolute or has an empty, ".", ".." or ".git" segment', 'unsafe-path');
  }
  if (UNSAFE_CHARACTER.test(path)) fail(at, 'path has a control or invisible formatting character', 'unsafe-path');
}

/**
 * C0 and C1 controls, DEL, and zero-width and bidi formatting characters. git quotes control
 * characters, so a raw one means the diff was not written by git; either way such paths would
 * reach task files and terminals.
 */
const UNSAFE_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/u;

/** The public {@link FilePatch} fields of a parsed file. */
export function toFilePatch(file: ParsedFile): FilePatch {
  const { oldPath, newPath, status, binary, additions, deletions, text } = file;
  return { oldPath, newPath, status, binary, additions, deletions, text };
}

/**
 * Writes the patch that undoes `file`: applied to the tree after the change, it gives the tree
 * before. Returns `null` for a binary file or a copy, which cannot be reversed from the diff.
 */
export function reverseFilePatch(file: ParsedFile): string | null {
  if (file.binary || file.status === 'copied') return null;
  const from = file.newPath;
  const to = file.oldPath;
  const out = [`diff --git ${quotePath(`a/${from ?? to}`)} ${quotePath(`b/${to ?? from}`)}`];
  if (file.oldMode !== undefined) out.push(`old mode ${file.newMode ?? file.oldMode}`);
  if (file.newMode !== undefined) out.push(`new mode ${file.oldMode ?? file.newMode}`);
  if (file.status === 'added') out.push(`deleted file mode ${file.fileMode}`);
  if (file.status === 'deleted') out.push(`new file mode ${file.fileMode}`);
  if (file.similarity !== undefined) out.push(file.similarity);
  if (file.status === 'renamed') out.push(`rename from ${quotePath(from ?? '')}`, `rename to ${quotePath(to ?? '')}`);
  if (file.index !== undefined) out.push(`index ${file.index.to}..${file.index.from}${file.index.mode}`);
  if (file.hunks.length > 0) {
    out.push(`--- ${sideName('a/', from)}`, `+++ ${sideName('b/', to)}`);
    for (const hunk of file.hunks) out.push(`@@ -${hunk.newRange} +${hunk.oldRange} @@${hunk.tail}`, ...reverseBody(hunk.lines));
  }
  return `${out.join('\n')}\n`;
}

function sideName(prefix: string, path: string | null): string {
  if (path === null) return '/dev/null';
  const name = quotePath(prefix + path);
  // git ends the name with a tab when it has a space, so tools that read a timestamp stop there.
  return !name.startsWith('"') && name.includes(' ') ? `${name}\t` : name;
}

/** Swaps `+` and `-` lines; in each run of changes the new `-` lines come first, as git writes them. */
function reverseBody(lines: readonly string[]): string[] {
  const out: string[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  const flush = (): void => {
    out.push(...removed, ...added);
    removed = [];
    added = [];
  };
  let last: string[] | undefined;
  for (const line of lines) {
    const first = line[0];
    if (first === '+') (last = removed).push(`-${line.slice(1)}`);
    else if (first === '-') (last = added).push(`+${line.slice(1)}`);
    else if (first === '\\' && last !== undefined) last.push(line);
    else {
      flush();
      last = undefined;
      out.push(line);
    }
  }
  flush();
  return out;
}

/** Quotes a path the way git does with `core.quotePath` on: non-ASCII and special bytes as escapes. */
export function quotePath(path: string): string {
  const bytes = Buffer.from(path, 'utf8');
  if (!bytes.some((b) => b < 0x20 || b >= 0x7f || b === 0x22 || b === 0x5c)) return path;
  let out = '"';
  for (const byte of bytes) {
    const named = Object.entries(ESCAPES).find(([, code]) => code === byte);
    if (named !== undefined) out += `\\${named[0]}`;
    else if (byte < 0x20 || byte >= 0x7f) out += `\\${byte.toString(8).padStart(3, '0')}`;
    else out += String.fromCharCode(byte);
  }
  return `${out}"`;
}
