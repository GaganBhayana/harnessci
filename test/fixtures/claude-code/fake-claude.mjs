#!/usr/bin/env node
// A stand-in for the `claude` CLI in the Claude Code adapter tests (src/adapters/claude-code.test.ts).
//
// `--version` prints a version. Otherwise it records its arguments, working directory and whole
// environment in `.fake-claude-call.json` in the working directory, then acts out the scenario
// named by `scenario=<name>` in the prompt (the last argument):
//   success    writes fixed.txt and prints success.jsonl
//   max-turns  prints max-turns.jsonl and exits 1, as Claude Code does at the turn limit
//   malformed  prints ../transcripts/malformed.jsonl
//   hang       prints the init line, then waits until it is killed
import { readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
  process.stdout.write('2.3.0 (Claude Code)\n');
  process.exit(0);
}
writeFileSync('.fake-claude-call.json', JSON.stringify({ args, cwd: process.cwd(), env: process.env }));
const transcript = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const scenario = /\bscenario=([a-z-]+)/.exec(args.at(-1) ?? '')?.[1] ?? 'success';
switch (scenario) {
  case 'success':
    writeFileSync('fixed.txt', 'fixed\n');
    process.stdout.write(transcript('success.jsonl'));
    break;
  case 'max-turns':
    process.stdout.write(transcript('max-turns.jsonl'));
    process.exitCode = 1;
    break;
  case 'malformed':
    process.stdout.write(transcript('../transcripts/malformed.jsonl'));
    break;
  case 'hang':
    process.stdout.write(transcript('success.jsonl').split('\n')[0] + '\n');
    setInterval(() => {}, 1000);
    break;
  default:
    process.stderr.write(`unknown scenario ${scenario}\n`);
    process.exitCode = 2;
}
