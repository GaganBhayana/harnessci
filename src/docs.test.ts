import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const pages = ['README.md', ...readdirSync(join(root, 'docs')).filter((name) => name.endsWith('.md')).map((name) => `docs/${name}`)];
const MERMAID_TYPES = ['flowchart', 'sequenceDiagram', 'classDiagram', 'stateDiagram-v2'];

/** Text outside fenced code blocks, so links inside code are not checked. */
function prose(text: string): string {
  return text.replace(/^```[\s\S]*?^```/gm, '');
}

/** GitHub's heading anchors: lowercase, punctuation dropped, spaces to `-`, repeats numbered. */
function anchors(text: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const match of prose(text).matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const base = match[1]!.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-');
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    out.add(count === 0 ? base : `${base}-${count}`);
  }
  return out;
}

function blocks(text: string, lang: string): string[] {
  return [...text.matchAll(new RegExp(`^\`\`\`${lang}\\n([\\s\\S]*?)^\`\`\``, 'gm'))].map((match) => match[1]!);
}

describe('docs', () => {
  it('every relative link and anchor resolves', () => {
    const broken: string[] = [];
    for (const page of pages) {
      const text = readFileSync(join(root, page), 'utf8');
      for (const match of prose(text).matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = match[1]!;
        if (/^[a-z]+:/i.test(target)) continue;
        const [path = '', anchor] = target.split('#');
        const file = path === '' ? join(root, page) : resolve(dirname(join(root, page)), path);
        if (!existsSync(file)) {
          broken.push(`${page}: ${target} (no such file)`);
          continue;
        }
        if (anchor !== undefined && statSync(file).isFile() && !anchors(readFileSync(file, 'utf8')).has(anchor)) {
          broken.push(`${page}: ${target} (no heading ${anchor} in ${relative(root, file)})`);
        }
      }
    }
    assert.deepEqual(broken, []);
  });

  it('Mermaid blocks use the allowed diagram types', () => {
    let count = 0;
    for (const page of pages) {
      for (const block of blocks(readFileSync(join(root, page), 'utf8'), 'mermaid')) {
        count++;
        const type = block.trimStart().split(/\s/)[0];
        assert.ok(MERMAID_TYPES.includes(type ?? ''), `${page}: diagram type ${type}`);
      }
    }
    assert.ok(count >= 2);
  });

  it('code samples are the example files', () => {
    for (const page of pages) {
      const text = readFileSync(join(root, page), 'utf8');
      for (const [lang, comment] of [['ts', '//'], ['yaml', '#']] as const) {
        for (const block of blocks(text, lang)) {
          const first = block.split('\n')[0] ?? '';
          if (!first.startsWith(`${comment} examples/`)) continue;
          const file = first.slice(comment.length + 1).trim();
          assert.equal(block, readFileSync(join(root, file), 'utf8'), `${page}: sample differs from ${file}`);
        }
      }
    }
    const readme = readFileSync(join(root, 'README.md'), 'utf8');
    assert.ok(blocks(readme, 'ts').some((block) => block.startsWith('// examples/quick-start.ts\n')));
    assert.ok(blocks(readFileSync(join(root, 'docs/configuration.md'), 'utf8'), 'yaml').some((block) => block.startsWith('# examples/')));
  });

  it('the quick start runs and prints what the README says', () => {
    const out = execFileSync(process.execPath, [join(root, 'examples/quick-start.ts')], { cwd: root, encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '' } });
    assert.match(out, /^config changes: skill \.claude\/skills\/notes\/SKILL\.md, claude-md CLAUDE\.md$/m);
    assert.equal((out.match(/^lint: warning /gm) ?? []).length, 2);
    assert.match(out, /^lint: error missing-reference: /m);
    assert.match(out, /^tasks: fix-date$/m);
    assert.match(out, /^transcript: completed=true toolCalls=\d+ costUsd=[\d.]+$/m);
    assert.match(out, /^report verdict: no-significant-change$/m);
  });
});
