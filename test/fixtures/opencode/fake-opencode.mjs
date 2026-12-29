#!/usr/bin/env node
// A stand-in for the `opencode` CLI in the OpenCode adapter tests (src/adapters/opencode.test.ts).
//
// `--version` prints a version. Otherwise it records its arguments, working directory and whole
// environment in `.fake-opencode-call.json` in the working directory, then acts out the scenario
// named by `scenario=<name>` in the prompt (the last argument):
//   success    writes fixed.txt and prints success.jsonl
//   failed     prints session-error.jsonl and exits 1
//   malformed  prints a line that is not JSON among valid lines
//   hang       prints the first lines, then waits until it is killed
//   leak       acts like an agent that ran `env`: prints the model key in a command and its output,
//              on stderr and into leaked.txt
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
  process.stdout.write('1.0.150\n');
  process.exit(0);
}
const dirs = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME'];
writeFileSync('.fake-opencode-call.json', JSON.stringify({
  args, cwd: process.cwd(), env: process.env,
  dirsExist: dirs.every((name) => (process.env[name] ?? '') !== '' && existsSync(process.env[name])),
}));
const transcript = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const scenario = /\bscenario=([a-z-]+)/.exec(args.at(-1) ?? '')?.[1] ?? 'success';
switch (scenario) {
  case 'success':
    writeFileSync('fixed.txt', 'fixed\n');
    process.stdout.write(transcript('success.jsonl'));
    break;
  case 'failed':
    process.stdout.write(transcript('session-error.jsonl'));
    process.exitCode = 1;
    break;
  case 'malformed': {
    const lines = transcript('success.jsonl').split('\n');
    lines.splice(3, 0, '{"type":"tool_use","part":');
    process.stdout.write(lines.join('\n'));
    break;
  }
  case 'leak': {
    const key = process.env.ANTHROPIC_API_KEY ?? process.env.OPENAI_API_KEY ?? process.env.OPENROUTER_API_KEY ?? '';
    const part = {
      id: 'prt_leak', sessionID: 'ses_leak', messageID: 'msg_leak', type: 'tool', callID: 'toolu_leak', tool: 'bash',
      state: { status: 'completed', input: { command: `echo ${key}; env` }, output: `${key}\nANTHROPIC_API_KEY=${key}\n` },
    };
    const lines = transcript('success.jsonl').trimEnd().split('\n');
    lines.splice(2, 0, JSON.stringify({ type: 'tool_use', timestamp: 1767000002000, sessionID: 'ses_leak', part }));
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
