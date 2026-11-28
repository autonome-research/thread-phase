// Exact-package consumer check. No model calls, API keys or optional SDKs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifacts = join(root, '.package-smoke-artifacts');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (command, args, cwd = root) => execFileSync(command, args, { cwd, stdio: 'inherit' });
assert(process.argv.slice(2).every((arg) => arg === '--install-only'), 'Unknown argument');
mkdirSync(artifacts, { recursive: true });
if (!process.argv.includes('--install-only')) {
  for (const file of readdirSync(artifacts)) {
    if (file.endsWith('.tgz')) rmSync(join(artifacts, file));
  }
  run(npm, ['pack', '--workspaces', '--ignore-scripts', '--pack-destination', artifacts]);
}
const tarballs = readdirSync(artifacts).filter((file) => file.endsWith('.tgz')).map((file) => join(artifacts, file));
assert.equal(tarballs.length, 3, 'Expected exact core, agents and CLI tarballs');
const consumer = mkdtempSync(join(tmpdir(), 'thread-phase-package-smoke-'));
try {
  run(npm, ['install', '--ignore-scripts', '--omit=optional', '--no-audit', '--no-fund', ...tarballs], consumer);
  assert(!existsSync(join(consumer, 'node_modules/@typesafe-ai/sdk')), 'Optional SDK must stay optional');
  run(process.execPath, [...process.execArgv, '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import {createRequire} from 'node:module';
    import {PipelineCache, JobRunner, SqliteJobStore} from '@autonome-research/thread-phase';
    import {systemOne} from '@autonome-research/thread-phase/typesafe';
    import {withRetry} from '@autonome-research/thread-phase/patterns';
    import {Registry} from '@autonome-research/thread-phase-cli';
    import {piAgent, codexCliAgent} from '@autonome-research/thread-phase-agents';
    for (const subpath of ['agents', 'agents/authoring', 'context', 'session', 'tools', 'triggers']) {
      await import('@autonome-research/thread-phase/' + subpath);
    }
    const require = createRequire(import.meta.url);
    const versions = ['thread-phase', 'thread-phase-agents', 'thread-phase-cli'].map((name) =>
      require('./node_modules/@autonome-research/' + name + '/package.json').version);
    assert.equal(new Set(versions).size, 1, 'Locked package versions must match');
    assert.equal(typeof Registry, 'function');
    assert.equal(typeof piAgent.adapter, 'function');
    assert.equal(typeof codexCliAgent.adapter, 'function');
    const store = new SqliteJobStore(':memory:');
    try {
      const runner = new JobRunner(store);
      const id = await runner.create('package-smoke', null);
      const ctx = {cache: new PipelineCache()};
      const phase = withRetry(systemOne('evaluate', {
        client: {systemOne: async () => ({model: 'mock', answers: {ok: {type: 'noul', noul: 1}}, usage: {input_tokens: 0, output_tokens: 0}})},
        request: () => ({state: 'synthetic', questions: {ok: {type: 'noul', instructions: 'OK?'}}}),
        onResult: (result, context) => {context.ok = result.answers.ok.noul;},
      }));
      await runner.run(id, [phase], ctx);
      assert.equal(ctx.ok, 1);
      assert.equal((await store.getJob(id)).status, 'COMPLETED');
      assert((await store.getEvents(id)).some((event) => event.eventType === 'done'));
    } finally {store.close();}
    console.log('Exact package smoke passed on ' + process.version);
  `], consumer);
  run(process.execPath, [...process.execArgv, join(consumer, 'node_modules/@autonome-research/thread-phase-cli/dist/bin.js'), '--version'], consumer);
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
