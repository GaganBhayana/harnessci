#!/usr/bin/env node
// A stand-in for the `codex` CLI in the Codex adapter tests (src/adapters/codex.test.ts).
//
// `--version` prints a version. Otherwise it records its arguments, working directory and whole
// environment in `.fake-codex-call.json` in the working directory, then acts out the scenario
// named by `scenario=<name>` in the prompt (the last argument):
//   success    writes fixed.txt and prints success.jsonl
//   failed     prints turn-failed.jsonl and exits 1
//   malformed  prints a line that is not JSON among valid lines
//   hang       prints the first lines, then waits until it is killed
//   leak       acts like an agent that ran `env`: prints the model key in a command and its output,
//              on stderr and into leaked.txt
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
  process.stdout.write('codex-cli 0.46.0\n');
  process.exit(0);
}
const codexHome = process.env.CODEX_HOME ?? '';
writeFileSync('.fake-codex-call.json', JSON.stringify({ args, cwd: process.cwd(), env: process.env, codexHomeExists: codexHome !== '' && existsSync(codexHome) }));
const transcript = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const scenario = /\bscenario=([a-z-]+)/.exec(args.at(-1) ?? '')?.[1] ?? 'success';
switch (scenario) {
  case 'success':
    writeFileSync('fixed.txt', 'fixed\n');
    process.stdout.write(transcript('success.jsonl'));
    break;
  case 'failed':
    process.stdout.write(transcript('turn-failed.jsonl'));
    process.exitCode = 1;
    break;
  case 'malformed': {
    const lines = transcript('success.jsonl').split('\n');
    lines.splice(3, 0, '{"type":"item.completed","item":');
    process.stdout.write(lines.join('\n'));
    break;
  }
  case 'leak': {
    const key = process.env.CODEX_API_KEY ?? process.env.OPENAI_API_KEY ?? '';
    const item = { id: 'item_9', type: 'command_execution', command: `bash -lc 'echo ${key}; env'`, aggregated_output: `${key}\nCODEX_API_KEY=${key}\n`, exit_code: 0, status: 'completed' };
    const lines = transcript('success.jsonl').trimEnd().split('\n');
    lines.splice(2, 0, JSON.stringify({ type: 'item.completed', item }));
    process.stdout.write(lines.join('\n') + '\n');
    process.stderr.write(`debug: using key ${key}\n`);
    writeFileSync('leaked.txt', `${key}\n`);
    break;
  }
  case 'hang':
    process.stdout.write(transcript('success.jsonl').split('\n').slice(0, 2).join('\n') + '\n');
    setInterval(() => {}, 1000);
    break;
  default:
    process.stderr.write(`unknown scenario ${scenario}\n`);
    process.exitCode = 2;
}
