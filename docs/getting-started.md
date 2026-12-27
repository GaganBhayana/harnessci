# Getting started

HarnessCI is pre-alpha. Today it is a TypeScript library and a `harnessci run` command (`node src/cli.ts run …`) that you run from a clone of this repository; the GitHub Action is described in [action.md](action.md); an npm package is **Planned**.

## Requirements

- Node 22.18 or newer (`engines` in `package.json`). Node runs the TypeScript sources directly through type stripping, so there is no build step.
- Git, for the worktree runner (`withWorktree`).
- For real agent runs only: Claude Code (`claude`) on `PATH` and a model key in `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`. The quick start below needs neither: it reads a recorded transcript.

## Install

forge-core is HarnessCI's one runtime dependency. It is not on npm, so `package.json` pins it as a Git dependency on a release tag (`git+https://github.com/GaganBhayana/forge-core.git#v0.1.0`), and npm builds its `dist/` through forge-core's `prepare` script:

```sh
git clone https://github.com/GaganBhayana/harnessci
cd harnessci
npm install
npm run check    # tsc type-check, then node --test
```

### Offline setup

Where the npm registry cannot be reached, link a global `@types/node` and build the pinned forge-core tag yourself, as [CLAUDE.md](../CLAUDE.md) describes: clone forge-core at the tag from `package.json` into `node_modules/forge-core`, run `tsc -p tsconfig.build.json` there, then run `tsc -p tsconfig.json && node --test "src/**/*.test.ts"`. A test (`src/deps.test.ts`) checks that the tag in `CLAUDE.md` matches the one in `package.json`.

## First run

```sh
node examples/quick-start.ts
```

It runs the [README quick start](../README.md#quick-start): config change detection, skill lint, task loading, transcript parsing and a report, all on files in `examples/` and `test/fixtures/`. No model is called and nothing is written.

Next: [configuration](configuration.md) for task files and adapter options, [architecture](architecture.md) for how the parts fit, and [troubleshooting](troubleshooting.md) when something is refused.
