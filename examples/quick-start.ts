// examples/quick-start.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeRunMetrics, detectConfigChanges, lintSkills, loadSkill, loadTasks, parseClaudeTranscript, renderReport } from 'harnessci';

const here = import.meta.dirname;
const read = (path: string): string => readFileSync(join(here, path), 'utf8');

// 1. Which changed paths are agent config?
const changes = detectConfigChanges(['src/date.ts', '.claude/skills/notes/SKILL.md', 'CLAUDE.md']);
console.log('config changes:', changes.changes.map((change) => `${change.kind} ${change.path}`).join(', '));

// 2. Lint the skill.
const skill = loadSkill(read('.claude/skills/notes/SKILL.md'), { directoryName: 'notes' });
if (!skill.ok) throw new Error(skill.issues[0]?.message);
const findings = lintSkills([{ path: '.claude/skills/notes/SKILL.md', skill: skill.value }], { files: ['.claude/skills/notes/SKILL.md'] });
for (const finding of findings) console.log(`lint: ${finding.severity} ${finding.rule}: ${finding.message}`);

// 3. Load the hand-written tasks.
const tasks = loadTasks([{ path: 'harness/tasks/fix-date.yml', text: read('harness/tasks/fix-date.yml') }]);
if (!tasks.ok) throw new Error(tasks.issues[0]?.message);
console.log('tasks:', tasks.value.map((task) => task.id).join(', '));

// 4. Parse a recorded Claude Code transcript (no model is called).
const transcript = parseClaudeTranscript(read('../test/fixtures/transcripts/success.jsonl'));
if (!transcript.ok) throw new Error(transcript.issues[0]?.message);
const { summary } = transcript.value;
console.log(`transcript: completed=${summary.completed} toolCalls=${summary.toolCalls} costUsd=${summary.costUsd}`);

// 5. Render a report from runs built on that transcript: base passes 1 of 2, PR passes 2 of 2.
const run = (exitCode: number) => {
  const metrics = computeRunMetrics({ transcript: summary, diff: '', check: { exitCode, expectExit: 0 } });
  if (!metrics.ok) throw new Error(metrics.issues[0]?.message);
  return metrics.value;
};
const report = renderReport({ tasks: [{ id: 'fix-date', title: 'Parse ISO dates', base: [run(0), run(1)], head: [run(0), run(0)] }] });
if (!report.ok) throw new Error(report.issues[0]?.message);
console.log(`report verdict: ${report.value.verdict}`);
