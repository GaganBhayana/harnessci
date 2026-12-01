/**
 * Lint rules for the skills in one repository.
 *
 * Rules (each finding names its rule):
 *
 * - `description-missing-when` (warning): the description does not say when to use the skill.
 *   Agents pick skills from their descriptions alone, so "what it does" without "when to use it"
 *   is the most common reason a skill never triggers.
 * - `description-vague` (warning): the description uses filler ("helps with stuff", "various
 *   tasks") or has too few specific words to tell the skill apart.
 * - `trigger-overlap` (warning): two skills' descriptions share most of their specific words, so
 *   the agent cannot tell which one a request is for.
 * - `missing-reference` (error): the body links to, or names in a code span, a file that is not in
 *   the repository.
 *
 * All rules are pure: the caller passes the parsed skills and the repository's file list. Inputs
 * are untrusted repository text, so every scan is linear in the input length: the repository's
 * folders are indexed once per file list, and only `trigger-overlap` compares skills pairwise.
 */

import { normalizePath } from '../config/detect.ts';
import type { Skill } from '../config/skill.ts';

/** Names of the skill lint rules. */
export const SKILL_LINT_RULES = ['description-missing-when', 'description-vague', 'trigger-overlap', 'missing-reference'] as const;

/** One of {@link SKILL_LINT_RULES}. */
export type SkillLintRule = (typeof SKILL_LINT_RULES)[number];

/** How serious a finding is. Errors are definite breakage; warnings are quality problems. */
export type SkillLintSeverity = 'error' | 'warning';

/** One lint finding. `line` is 1-based in the SKILL.md file, when the finding points at a line. */
export interface SkillLintFinding {
  readonly rule: SkillLintRule;
  readonly severity: SkillLintSeverity;
  /** Repository path of the SKILL.md file the finding is about. */
  readonly path: string;
  readonly message: string;
  readonly line?: number;
  /** For `trigger-overlap`: the other skill's SKILL.md path. */
  readonly related?: string;
}

/** A parsed skill and where it lives. */
export interface SkillLintInput {
  /** Repository path of the SKILL.md file, with forward slashes (for example `skills/pdf/SKILL.md`). */
  readonly path: string;
  readonly skill: Pick<Skill, 'name' | 'description' | 'body' | 'bodyLine'>;
}

/** Options for {@link lintSkills}. */
export interface SkillLintOptions {
  /** Every file path in the repository, relative to its root. Needed for `missing-reference`. */
  readonly files: Iterable<string>;
  /** Overlap score (0–1) at or above which two skills are reported. Defaults to {@link DEFAULT_OVERLAP_THRESHOLD}. */
  readonly overlapThreshold?: number;
}

/** Default `trigger-overlap` threshold: the Jaccard score of the two descriptions' specific words. */
export const DEFAULT_OVERLAP_THRESHOLD = 0.5;
/** Fewest shared specific words for a `trigger-overlap` finding, so two tiny descriptions don't match on one word. */
export const MIN_SHARED_WORDS = 3;
/** Fewest specific words a description needs to avoid `description-vague`. */
export const MIN_SPECIFIC_WORDS = 3;

/**
 * Runs every rule over the skills of one repository. Findings come in input order, then rule order;
 * an overlap is reported once, on the skill listed first.
 */
export function lintSkills(skills: readonly SkillLintInput[], options: SkillLintOptions): SkillLintFinding[] {
  const files = new Set<string>();
  for (const file of options.files) files.add(normalizePath(file));
  const overlaps = findTriggerOverlaps(skills, options.overlapThreshold);
  const findings: SkillLintFinding[] = [];
  for (const input of skills) {
    findings.push(...lintDescription(input));
    findings.push(...overlaps.filter((finding) => finding.path === input.path));
    findings.push(...findMissingReferences(input, files));
  }
  return findings;
}

/** `description-missing-when` and `description-vague` for one skill. */
export function lintDescription(input: SkillLintInput): SkillLintFinding[] {
  const { description } = input.skill;
  const findings: SkillLintFinding[] = [];
  if (!saysWhenToUse(description)) {
    findings.push({
      rule: 'description-missing-when',
      severity: 'warning',
      path: input.path,
      message: 'description does not say when to use the skill; add a sentence like "Use when the user asks to ..."',
    });
  }
  const vague = vagueReason(description);
  if (vague !== undefined) findings.push({ rule: 'description-vague', severity: 'warning', path: input.path, message: vague });
  return findings;
}

/**
 * Words that start a usage clause ("Use when", "Invoke for", "Triggers on"). Third-person "uses"
 * is left out: "Uses pandas for reports" says how the skill works, not when to use it.
 */
const USE_WORDS = new Set(['use', 'used', 'invoke', 'invoked', 'apply', 'load', 'trigger', 'triggers', 'triggered', 'activate']);
/** Words that complete a usage clause within a few words of a {@link USE_WORDS} word. */
const WHEN_WORDS = new Set(['when', 'whenever', 'if', 'for', 'before', 'after', 'during', 'while', 'on']);
/** How many words after a use word may separate it from the when word ("Use this skill only when"). */
const USE_WINDOW = 4;

/**
 * True when the description has a usage clause: a use word followed within a few words by a
 * condition word ("Use when...", "Use this skill for...", "Triggers on..."), or a bare
 * "whenever", "when the user", "when asked" or "if the user".
 */
export function saysWhenToUse(description: string): boolean {
  const words = description.toLowerCase().match(/[a-z]+/g) ?? [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? '';
    if (word === 'whenever') return true;
    if (word === 'when' && words[i + 1] === 'asked') return true;
    if ((word === 'when' || word === 'if') && words[i + 1] === 'the' && (words[i + 2] === 'user' || words[i + 2] === 'users')) return true;
    if (!USE_WORDS.has(word)) continue;
    for (let j = i + 1; j <= i + USE_WINDOW && j < words.length; j += 1) {
      if (WHEN_WORDS.has(words[j] ?? '')) return true;
    }
  }
  return false;
}

/** Filler phrases that say nothing about what a skill does. */
const VAGUE_PHRASES: readonly RegExp[] = [
  /\bstuff\b/,
  /\b(?:various|misc|miscellaneous|random|other|some|many|several|different|general) (?:things|tasks|stuff|purposes|requests)\b/,
  /\b(?:helps?|assists?|deals?|handles?|does|do) (?:with )?(?:things|everything|anything|it all)\b/,
  /\ball (?:kinds|sorts|types) of\b/,
  /\bgeneral[- ]purpose\b/,
];

/** Returns why a description is vague, or `undefined` when it is specific enough. */
export function vagueReason(description: string): string | undefined {
  const lower = description.toLowerCase();
  const phrase = VAGUE_PHRASES.map((pattern) => pattern.exec(lower)?.[0]).find((match) => match !== undefined);
  if (phrase !== undefined) return `description uses the vague phrase "${phrase}"; name the files, tools or tasks the skill covers`;
  const specific = specificWords(description, FILLER_WORDS);
  if (specific.size < MIN_SPECIFIC_WORDS) {
    return `description has ${specific.size} specific word${specific.size === 1 ? '' : 's'}; name what the skill does and when to use it`;
  }
  return undefined;
}

/**
 * Finds pairs of skills whose descriptions share most of their specific words (Jaccard score of
 * the two word sets at or above `threshold`, with at least {@link MIN_SHARED_WORDS} words shared).
 * Each pair is reported once, on the skill listed first.
 */
export function findTriggerOverlaps(skills: readonly SkillLintInput[], threshold = DEFAULT_OVERLAP_THRESHOLD): SkillLintFinding[] {
  if (!(threshold > 0 && threshold <= 1)) throw new RangeError('overlapThreshold must be greater than 0 and at most 1');
  const words = skills.map((input) => specificWords(input.skill.description, GENERIC_WORDS));
  const findings: SkillLintFinding[] = [];
  for (let i = 0; i < skills.length; i += 1) {
    for (let j = i + 1; j < skills.length; j += 1) {
      const a = words[i] ?? new Set<string>();
      const b = words[j] ?? new Set<string>();
      const shared = [...a].filter((word) => b.has(word));
      const score = shared.length / (a.size + b.size - shared.length || 1);
      if (shared.length < MIN_SHARED_WORDS || score < threshold) continue;
      const first = skills[i];
      const second = skills[j];
      if (first === undefined || second === undefined) continue;
      findings.push({
        rule: 'trigger-overlap',
        severity: 'warning',
        path: first.path,
        related: second.path,
        message: `description overlaps "${second.skill.name}" (score ${score.toFixed(2)}; shared: ${shared.sort().join(', ')}); say how the two differ`,
      });
    }
  }
  return findings;
}

/** Folders that skills conventionally use for bundled files; code spans under them are checked. */
const SKILL_FOLDERS = new Set(['scripts', 'references', 'reference', 'assets', 'templates', 'examples']);

/**
 * Reports body references to files that are not in `files`. Checked references:
 *
 * - Markdown link and image targets (`[text](target)`) and reference definitions (`[id]: target`)
 *   that are not URLs or in-page anchors. Targets resolve against the SKILL.md folder; a target
 *   starting with `/` resolves against the repository root.
 * - Code spans holding one relative path (`` `scripts/fill.py` ``, `` `./forms.md` ``) whose first
 *   folder is `.`, `..`, a conventional skill folder (`scripts`, `references`, `assets`, ...) or a
 *   folder that exists next to SKILL.md. Other code spans are usually commands or identifiers.
 *
 * Fenced code blocks are skipped. A target naming a folder exists when any file is inside it.
 * `files` is indexed on first use and the index is reused, so pass a new set if the list changes.
 */
export function findMissingReferences(input: SkillLintInput, files: ReadonlySet<string>): SkillLintFinding[] {
  const skillDir = parentOf(normalizePath(input.path));
  const findings: SkillLintFinding[] = [];
  const reported = new Set<string>();
  const lines = input.skill.body.split('\n');
  let fence: string | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1] ?? '';
      if (fence === undefined) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
      continue;
    }
    if (fence !== undefined) continue;
    for (const ref of referencesIn(line, skillDir, files)) {
      const resolved = resolve(ref.target, ref.fromRoot ? '' : skillDir);
      const key = resolved ?? ref.target;
      if (reported.has(key) || (resolved !== undefined && exists(resolved, files))) continue;
      reported.add(key);
      findings.push({
        rule: 'missing-reference',
        severity: 'error',
        path: input.path,
        line: input.skill.bodyLine + i,
        message: resolved === undefined
          ? `body references "${ref.target}", which points outside the repository`
          : `body references "${ref.target}", but ${resolved} is not in the repository`,
      });
    }
  }
  return findings;
}

interface Reference {
  readonly target: string;
  /** True for a link target starting with `/`, which resolves against the repository root. */
  readonly fromRoot: boolean;
}

function referencesIn(line: string, skillDir: string, files: ReadonlySet<string>): Reference[] {
  const refs: Reference[] = [];
  const withoutCode = line.replace(/`[^`]*`/g, (span) => {
    const path = span.slice(1, -1).trim();
    if (isCodePath(path, skillDir, files)) refs.push({ target: path, fromRoot: false });
    return ' ';
  });
  const definition = /^ {0,3}\[(?!\^)[^\]]+\]:[ \t]*(\S+)/.exec(withoutCode);
  const targets = definition === null ? linkTargets(withoutCode) : [definition[1] ?? ''];
  for (const raw of targets) {
    const target = cleanTarget(raw);
    if (target !== undefined) refs.push({ target, fromRoot: target.startsWith('/') });
  }
  return refs;
}

/** Targets of inline links on one line, found with a linear scan for `](`. */
function linkTargets(line: string): string[] {
  const targets: string[] = [];
  let at = line.indexOf('](');
  while (at !== -1) {
    const start = at + 2;
    let end: number;
    if (line[start] === '<') {
      end = line.indexOf('>', start);
      if (end !== -1) targets.push(line.slice(start + 1, end));
    } else {
      end = start;
      while (end < line.length && line[end] !== ')' && line[end] !== ' ' && line[end] !== '\t') end += 1;
      targets.push(line.slice(start, end));
    }
    at = line.indexOf('](', Math.max(end, start));
  }
  return targets;
}

/** Strips a fragment and query and decodes `%xx`; `undefined` for URLs, anchors and empty targets. */
function cleanTarget(raw: string): string | undefined {
  if (raw === '' || raw.startsWith('#') || raw.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return undefined;
  const path = raw.replace(/[?#].*$/, '');
  if (path === '') return undefined;
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function isCodePath(text: string, skillDir: string, files: ReadonlySet<string>): boolean {
  if (text === '' || /[\s*?{}[\]<>|$"'`:\\]/.test(text) || text.startsWith('/') || !text.includes('/')) return false;
  const first = text.split('/')[0] ?? '';
  if (first === '.' || first === '..' || SKILL_FOLDERS.has(first)) return true;
  return exists(skillDir === '' ? first : `${skillDir}/${first}`, files);
}

/** Joins `target` onto `base` and resolves `.` and `..`; `undefined` when it climbs above the root. */
function resolve(target: string, base: string): string | undefined {
  const parts = base === '' ? [] : base.split('/');
  for (const segment of target.replace(/\\/g, '/').split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join('/');
}

/** Folders of each file list, built once per list so {@link exists} is a set lookup. */
const foldersOf = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();

function folders(files: ReadonlySet<string>): ReadonlySet<string> {
  let found = foldersOf.get(files);
  if (found === undefined) {
    const built = new Set<string>();
    for (const file of files) {
      // Walk up from the deepest folder; stop at one already seen, since its ancestors are too.
      for (let slash = file.lastIndexOf('/'); slash > 0; slash = file.lastIndexOf('/', slash - 1)) {
        const folder = file.slice(0, slash);
        if (built.has(folder)) break;
        built.add(folder);
      }
    }
    found = built;
    foldersOf.set(files, found);
  }
  return found;
}

/** True when `path` is a file in `files` or a folder holding one. */
function exists(path: string, files: ReadonlySet<string>): boolean {
  return path === '' || files.has(path) || folders(files).has(path);
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

/** Common English words that say nothing about a skill. */
const STOP_WORDS = [
  'a', 'about', 'after', 'all', 'also', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'before', 'but', 'by', 'can',
  'do', 'does', 'during', 'e', 'eg', 'etc', 'for', 'from', 'g', 'has', 'have', 'how', 'i', 'ie', 'if', 'in', 'into',
  'is', 'it', 'its', 'like', 'more', 'need', 'needs', 'no', 'not', 'of', 'on', 'one', 'only', 'or', 'other', 'out',
  'over', 'own', 's', 'should', 'so', 'some', 'such', 'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these',
  'they', 'this', 'those', 'to', 'up', 'via', 'was', 'way', 'we', 'what', 'when', 'whenever', 'where', 'which', 'while',
  'who', 'will', 'with', 'within', 'without', 'you', 'your',
];
/** Words every skill description uses, ignored when comparing two descriptions. */
const GENERIC_WORDS = new Set([
  ...STOP_WORDS,
  'agent', 'ask', 'asked', 'asks', 'claude', 'file', 'help', 'helps', 'invoke', 'mention', 'mentions', 'request',
  'requests', 'skill', 'task', 'trigger', 'triggers', 'use', 'used', 'user', 'uses', 'using', 'want', 'wants', 'work',
  'working', 'works',
]);
/** Generic words plus filler, ignored when counting a description's specific words. */
const FILLER_WORDS = new Set([
  ...GENERIC_WORDS,
  'anything', 'assist', 'assists', 'everything', 'general', 'handle', 'handles', 'helpful', 'misc', 'miscellaneous',
  'purpose', 'random', 'something', 'stuff', 'thing', 'things', 'useful', 'various',
]);

/** Lowercase words of a description minus `ignore`, with a plural `s` dropped. */
function specificWords(text: string, ignore: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    const word = raw.length > 3 && raw.endsWith('s') && !raw.endsWith('ss') ? raw.slice(0, -1) : raw;
    if (!ignore.has(raw) && !ignore.has(word)) out.add(word);
  }
  return out;
}
