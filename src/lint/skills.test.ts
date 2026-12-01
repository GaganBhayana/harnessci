import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadSkill } from '../config/skill.ts';
import {
  findMissingReferences,
  findTriggerOverlaps,
  lintDescription,
  lintSkills,
  saysWhenToUse,
  vagueReason,
} from './skills.ts';
import type { SkillLintFinding, SkillLintInput, SkillLintRule } from './skills.ts';

const fixtures = join(import.meta.dirname, '../../test/fixtures/lint');

/** Loads a fixture repository: its file list and every parsed SKILL.md, in path order. */
function fixtureRepo(name: string): { files: string[]; skills: SkillLintInput[] } {
  const root = join(fixtures, name);
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1).replace(/\\/g, '/'))
    .sort();
  const skills = files
    .filter((path) => path.endsWith('/SKILL.md'))
    .map((path) => {
      const result = loadSkill(readFileSync(join(root, path), 'utf8'));
      assert.ok(result.ok, `${path}: ${JSON.stringify(result)}`);
      return { path, skill: result.value };
    });
  return { files, skills };
}

function skill(path: string, description: string, body = '', bodyLine = 5): SkillLintInput {
  const name = path.split('/').at(-2) ?? 'x';
  return { path, skill: { name, description, body, bodyLine } };
}

const rulesOf = (findings: readonly SkillLintFinding[]): SkillLintRule[] => findings.map((finding) => finding.rule);

test('a well-written fixture repository has no findings', () => {
  const { files, skills } = fixtureRepo('good');
  assert.equal(skills.length, 2);
  assert.deepEqual(lintSkills(skills, { files }), []);
});

test('the bad fixture repository gets one finding per problem, in input then rule order', () => {
  const { files, skills } = fixtureRepo('bad');
  const findings = lintSkills(skills, { files });
  assert.deepEqual(
    findings.map((finding) => [finding.path, finding.rule, finding.line]),
    [
      ['skills/broken-refs/SKILL.md', 'missing-reference', 6],
      ['skills/broken-refs/SKILL.md', 'missing-reference', 7],
      ['skills/broken-refs/SKILL.md', 'missing-reference', 8],
      ['skills/broken-refs/SKILL.md', 'missing-reference', 8],
      ['skills/helper/SKILL.md', 'description-missing-when', undefined],
      ['skills/helper/SKILL.md', 'description-vague', undefined],
      ['skills/pdf-fill/SKILL.md', 'trigger-overlap', undefined],
    ],
  );
  assert.ok(findings.every((finding) => finding.severity === (finding.rule === 'missing-reference' ? 'error' : 'warning')));
});

test('description-missing-when: accepts usage clauses and rejects descriptions without one', () => {
  for (const good of [
    'Fills PDF forms. Use when the user asks to fill one in.',
    'Formats SQL. Use this skill only for Postgres dialect queries.',
    'Release checklist. Invoke before tagging a version.',
    'Triggers on any mention of Terraform plans.',
    'Reviews Dockerfiles whenever one changes.',
    'Explains stack traces when asked about a crash.',
    'Builds charts if the user provides a CSV.',
  ]) {
    assert.equal(saysWhenToUse(good), true, good);
  }
  for (const bad of [
    'Fills and flattens PDF forms.',
    'Uses pandas for reports on sales data.',
    'Use the official API client.',
    'A guide for writing changelogs.',
    '',
  ]) {
    assert.equal(saysWhenToUse(bad), false, bad);
  }
  const findings = lintDescription(skill('s/a/SKILL.md', 'Fills and flattens PDF forms.'));
  assert.deepEqual(rulesOf(findings), ['description-missing-when']);
  assert.match(findings[0]?.message ?? '', /Use when/);
});

test('description-vague: flags filler phrases and descriptions with too few specific words', () => {
  assert.match(vagueReason('Helps with stuff.') ?? '', /"stuff"/);
  assert.match(vagueReason('Handles various tasks for the team. Use when needed.') ?? '', /"various tasks"/);
  assert.match(vagueReason('A general-purpose assistant for code. Use when coding.') ?? '', /"general-purpose"/);
  assert.match(vagueReason('Deals with all kinds of documents. Use for docs.') ?? '', /"all kinds of"/);
  assert.match(vagueReason('Use when the user asks.') ?? '', /has 0 specific words/);
  assert.match(vagueReason('Formats code. Use when asked.') ?? '', /has 2 specific words/);
  assert.equal(vagueReason('Fills and flattens PDF forms. Use when the user asks to fill one in.'), undefined);
  assert.equal(vagueReason('Lists things to check before a release, such as changelog and version bump.'), undefined);
  assert.equal(vagueReason('Creates and handles tasks in Linear and Jira: titles, assignees, due dates. Use when asked.'), undefined);
  assert.match(vagueReason('Helps with tasks.') ?? '', /has 0 specific words/);
});

test('trigger-overlap: reports near-duplicate descriptions once, with the shared words', () => {
  const skills = [
    skill('skills/pdf-fill/SKILL.md', 'Fills PDF forms and flattens filled forms. Use when the user asks to fill in a PDF form.'),
    skill('skills/pdf-forms/SKILL.md', 'Fills in PDF forms, reads form fields and flattens forms. Use for any PDF form.'),
    skill('skills/csv/SKILL.md', 'Builds sales totals from CSV exports. Use when a spreadsheet of orders needs totals.'),
  ];
  const findings = findTriggerOverlaps(skills);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.path, 'skills/pdf-fill/SKILL.md');
  assert.equal(findings[0]?.related, 'skills/pdf-forms/SKILL.md');
  assert.match(findings[0]?.message ?? '', /overlaps "pdf-forms" \(score 0\.57; shared: fill, flatten, form, pdf\)/);
});

test('trigger-overlap: respects the threshold and needs several shared words', () => {
  const pair = [
    skill('a/x/SKILL.md', 'Lints Python imports and sorts them. Use when asked.'),
    skill('a/y/SKILL.md', 'Formats Python code and sorts imports. Use before committing Python.'),
  ];
  // shared: python, sort, import (3) of 7 distinct specific words: score 3/7 = 0.43.
  assert.equal(findTriggerOverlaps(pair).length, 0, 'score 0.43 is below the 0.5 default');
  assert.equal(findTriggerOverlaps(pair, 0.4).length, 1);
  const tiny = [skill('a/x/SKILL.md', 'Docker builds. Use when building.'), skill('a/y/SKILL.md', 'Docker builds. Use when shipping.')];
  assert.deepEqual(findTriggerOverlaps(tiny), [], 'two shared words are not enough');
  assert.deepEqual(findTriggerOverlaps([]), []);
  assert.throws(() => findTriggerOverlaps(pair, 0), RangeError);
  assert.throws(() => findTriggerOverlaps(pair, Number.NaN), RangeError);
  assert.throws(() => lintSkills(pair, { files: [], overlapThreshold: 1.5 }), RangeError);
});

test('missing-reference: checks links, reference definitions and path-like code spans', () => {
  const body = [
    'See [guide](guide.md), [missing](nope.md) and ![img](assets/a.png).',
    'Run `scripts/run.sh` and `scripts/gone.sh`; `npm run check`, `src/**/*.ts` and `node:test` are not paths.',
    '`lib/util.js` is checked because lib/ exists here; `other/x.js` is not checked.',
    '[spec]: ./docs/spec.md',
    '[^1]: a footnote, not a link',
    '[root](/README.md) [gone root](/MISSING.md) [web](https://x.dev/a.md) [anchor](#top) [mail](mailto:a@b.c)',
    '[spaced](<my file.md>) [encoded](my%20file.md) [with fragment](guide.md#part "Title")',
  ].join('\n');
  const files = new Set([
    'README.md',
    'skills/s/SKILL.md',
    'skills/s/guide.md',
    'skills/s/my file.md',
    'skills/s/assets/a.png',
    'skills/s/scripts/run.sh',
    'skills/s/lib/util.js',
  ]);
  const findings = findMissingReferences(skill('skills/s/SKILL.md', 'x', body, 10), files);
  assert.deepEqual(
    findings.map((finding) => [finding.line, finding.message]),
    [
      [10, 'body references "nope.md", but skills/s/nope.md is not in the repository'],
      [11, 'body references "scripts/gone.sh", but skills/s/scripts/gone.sh is not in the repository'],
      [13, 'body references "./docs/spec.md", but skills/s/docs/spec.md is not in the repository'],
      [15, 'body references "/MISSING.md", but MISSING.md is not in the repository'],
    ],
  );
});

test('missing-reference: skips fenced code, reports each target once, and flags paths above the root', () => {
  const body = [
    '[a](gone.md) and again [a](gone.md)',
    '```sh',
    'cat [x](inside-fence.md) `scripts/inside.sh`',
    '````',
    '~~~',
    '[x](inside-tilde.md)',
    '~~~',
    '[up](../../../escape.md) [folder](scripts/) [folder link](scripts)',
  ].join('\n');
  const files = new Set(['s/SKILL.md', 's/scripts/a.sh']);
  const findings = findMissingReferences(skill('s/SKILL.md', 'x', body, 4), files);
  assert.deepEqual(
    findings.map((finding) => [finding.line, finding.message]),
    [
      [4, 'body references "gone.md", but s/gone.md is not in the repository'],
      [11, 'body references "../../../escape.md", which points outside the repository'],
    ],
  );
});

test('missing-reference: a skill at the repository root resolves against the root', () => {
  const findings = findMissingReferences(skill('SKILL.md', 'x', '[ok](a.md) [no](b.md)', 3), new Set(['a.md', 'SKILL.md']));
  assert.deepEqual(rulesOf(findings), ['missing-reference']);
  assert.equal(findings[0]?.line, 3);
});

test('lintSkills normalises the file list', () => {
  const input = [skill('skills/s/SKILL.md', 'Fills PDF forms. Use when the user asks to fill a PDF form.', '[g](guide.md)')];
  assert.deepEqual(lintSkills(input, { files: ['./skills/s/guide.md'] }), []);
  assert.deepEqual(lintSkills(input, { files: ['skills\\s\\guide.md'] }), []);
});

test('missing-reference: a folder exists when any file is inside it, at any depth', () => {
  const files = new Set(['skills/s/SKILL.md', 'skills/s/assets/img/logo.png']);
  const body = '[a](assets) [b](assets/img/) [c](assets/im) `assets/img` `assets/none/x.png`';
  const findings = findMissingReferences(skill('skills/s/SKILL.md', 'x', body), files);
  assert.deepEqual(findings.map((finding) => finding.message.match(/"([^"]+)"/)?.[1]), ['assets/none/x.png', 'assets/im']);
});

test('missing-reference stays fast with many references in a large repository', () => {
  const files = new Set(Array.from({ length: 100_000 }, (_, i) => `src/pkg${i}/file${i}.ts`));
  const body = Array.from({ length: 3_000 }, (_, i) => `See \`lib${i}/x.ts\` and [a](missing${i}.md)`).join('\n');
  const started = performance.now();
  const findings = findMissingReferences(skill('skills/a/SKILL.md', 'x', body), files);
  assert.equal(findings.length, 3_000);
  assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`);
});

test('scans stay linear on hostile bodies', () => {
  const hostile = `${'[x]('.repeat(50_000)}\n${'`a/'.repeat(50_000)}\n${'](('.repeat(50_000)}`;
  const started = performance.now();
  findMissingReferences(skill('s/SKILL.md', 'x', hostile), new Set(['s/SKILL.md']));
  lintDescription(skill('s/SKILL.md', 'use '.repeat(100_000)));
  assert.ok(performance.now() - started < 1000, 'lint must not backtrack');
});
