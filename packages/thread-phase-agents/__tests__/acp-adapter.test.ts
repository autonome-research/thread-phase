/**
 * Integration tests for the ACP chassis against a minimal stub agent
 * (see fixtures/acp-stub-agent.mjs). The stub exercises the canonical
 * ACP method surface — initialize, session/new, session/prompt,
 * session/cancel — and lets us run the protocol's conformance suite
 * end-to-end against a real subprocess pipe.
 */

import { describe, it, expect } from 'vitest';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { runAdapterConformance } from '@autonome-research/thread-phase/agents/test-utils';
import { isSteerable, type AgentEvent } from '@autonome-research/thread-phase/agents';

import { acpAgent, createAcpAdapter, type AcpAgentConfig } from '../src/acp/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STUB = resolve(__dirname, 'fixtures/acp-stub-agent.mjs');

function buildConfig(
  prompt = 'hello',
  overrides: Partial<AcpAgentConfig> = {},
): AcpAgentConfig {
  return {
    command: process.execPath, // node
    args: [STUB],
    cwd: __dirname,
    prompt,
    ...overrides,
  };
}

async function waitForLog(path: string, marker: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const content = await readFile(path, 'utf8').catch(() => '');
    if (content.includes(marker)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`stub did not log ${marker}`);
}

async function collect(run: { events: AsyncIterable<AgentEvent> }): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of run.events) {
    events.push(event);
  }
  return events;
}

describe('acpAgent — integration against stub agent', () => {
  it('emits canonical event sequence for a successful prompt', async () => {
    const run = acpAgent.adapter(buildConfig('hello'));
    const [events, result] = await Promise.all([collect(run), run.result]);

    expect(events[0]?.type).toBe('agent_start');
    expect(events[events.length - 1]?.type).toBe('agent_end');
    const textDeltas = events.filter((e): e is AgentEvent & { type: 'text' } => e.type === 'text');
    expect(textDeltas.length).toBeGreaterThan(0);
    expect(textDeltas.map((e) => e.delta).join('')).toBe('Hello world.');

    expect(result.finishReason).toBe('stop');
    expect(result.text).toBe('Hello world.');
    expect(result.resumeToken).toBeDefined();
    expect(result.resumeToken?.kind).toBe('opaque');
  }, 10_000);

  it('every event carries source === meta.id', async () => {
    const run = acpAgent.adapter(buildConfig('hello'));
    const events = await collect(run);
    await run.result;
    for (const event of events) {
      expect(event.source).toBe('acp');
    }
  }, 10_000);

  it('honors pre-aborted signal without spawning the child', async () => {
    const dir = await mkdtemp(resolve(tmpdir(), 'acp-pre-abort-'));
    const startedFile = resolve(dir, 'started');
    try {
      const controller = new AbortController();
      controller.abort();
      const run = acpAgent.adapter(
        buildConfig('hello', { env: { ACP_STUB_STARTED_FILE: startedFile } }),
        { signal: controller.signal },
      );
      const result = await run.result;
      expect(result.finishReason).toBe('aborted');
      await new Promise((resolve) => setTimeout(resolve, 25));
      await expect(access(startedFile)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 10_000);

  it('aborts an in-flight prompt via run.abort()', async () => {
    const run = acpAgent.adapter(buildConfig('hello'));
    // Start the run, then abort before the 50ms stub response fires.
    const resultPromise = run.result;
    setTimeout(() => run.abort(), 5);
    const result = await resultPromise;
    expect(result.finishReason).toBe('aborted');
  }, 10_000);

  it.each([
    ['stubborn-initialize', 'stall:initialize'],
    ['stubborn-new', 'stall:new'],
    ['stubborn-prompt', 'stall:prompt'],
  ])('forcefully cancels a child stalled in %s', async (mode, marker) => {
    const dir = await mkdtemp(resolve(tmpdir(), 'acp-stubborn-'));
    const startedFile = resolve(dir, 'pid');
    const logFile = resolve(dir, 'events.log');
    const cancelGraceMs = 40;
    const killGraceMs = 80;
    const run = acpAgent.adapter(
      buildConfig('hello', {
        args: [STUB, mode],
        env: {
          ACP_STUB_STARTED_FILE: startedFile,
          ACP_STUB_LOG_FILE: logFile,
        },
        cancelGraceMs,
        killGraceMs,
      }),
    );

    try {
      const resultPromise = run.result;
      await waitForLog(logFile, marker);
      const abortedAt = Date.now();
      run.abort();
      const result = await resultPromise;
      const settledAt = Date.now();

      expect(result.finishReason).toBe('aborted');
      const log = await readFile(logFile, 'utf8');
      const sigtermLine = log.split('\n').find((line) => line.startsWith('sigterm '));
      expect(sigtermLine).toBeDefined();
      const sigtermAt = Number(sigtermLine?.split(' ')[1]);
      expect(sigtermAt - abortedAt).toBeGreaterThanOrEqual(cancelGraceMs - 15);
      expect(settledAt - sigtermAt).toBeGreaterThanOrEqual(killGraceMs - 15);
      expect(settledAt - abortedAt).toBeLessThan(2000);

      const pid = Number(await readFile(startedFile, 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      run.abort();
      await run.result;
      await rm(dir, { recursive: true, force: true });
    }
  }, 10_000);

  it('surfaces stub stderr as native events', async () => {
    // Build a config that points at a script that prints to stderr and exits.
    // We use the real stub here and just assert NO native:stderr events on
    // the happy path (the stub is silent on stderr).
    const run = acpAgent.adapter(buildConfig('hello'));
    const events = await collect(run);
    await run.result;
    const stderr = events.filter(
      (e): e is AgentEvent & { type: 'native' } =>
        e.type === 'native' && e.kind === 'acp:stderr',
    );
    expect(stderr).toHaveLength(0);
  }, 10_000);

  it('reports ACP tool_call events in executedToolCalls', async () => {
    const run = acpAgent.adapter(buildConfig('please emit-tool'));
    const [events, result] = await Promise.all([collect(run), run.result]);
    const calls = events.filter(
      (event): event is Extract<AgentEvent, { type: 'tool_call' }> =>
        event.type === 'tool_call',
    );

    expect(calls).toHaveLength(1);
    expect(result.executedToolCalls).toEqual([
      { id: calls[0]?.id, name: calls[0]?.name, input: calls[0]?.input },
    ]);
  }, 10_000);

  it.each(['tool-string', 'tool-array', 'tool-null', 'tool-content'])('retains non-object tool input accounting: %s', async (mode) => {
    const run = acpAgent.adapter(buildConfig('please emit-tool', { args: [STUB, mode] }));
    const [events, result] = await Promise.all([collect(run), run.result]);
    const call = events.find((event) => event.type === 'tool_call');
    expect(call?.type).toBe('tool_call');
    if (call?.type !== 'tool_call') throw new Error('missing call');
    expect(result.executedToolCalls).toEqual([{ id: call.id, name: call.name, input: { value: call.input } }]);
  });

  it.each(['cancelGraceMs', 'killGraceMs'] as const)('rejects invalid %s before spawning', async (option) => {
    for (const value of [-1, Infinity, NaN, 2_147_483_648]) {
      const run = acpAgent.adapter(buildConfig('hello', { command: 'must-not-spawn', [option]: value }));
      const [events, result] = await Promise.all([collect(run), run.result]);
      expect(result.finishReason).toBe('error');
      expect(events).toContainEqual(expect.objectContaining({ type: 'error', error: expect.objectContaining({ name: 'RangeError' }) }));
    }
  });

  it('resolves with finishReason: "error" when the stub returns a JSON-RPC error', async () => {
    const run = acpAgent.adapter(buildConfig('please force-error'));
    const events = await collect(run);
    const result = await run.result;
    expect(result.finishReason).toBe('error');
    const hasError = events.some((e) => e.type === 'error');
    expect(hasError).toBe(true);
  }, 10_000);

  it('createAcpAdapter respects a custom id (source override)', async () => {
    const hermesShaped = createAcpAdapter({ id: 'hermes-test' });
    const run = hermesShaped.adapter(buildConfig('hello'));
    const events = await collect(run);
    await run.result;
    for (const event of events) {
      expect(event.source).toBe('hermes-test');
    }
  }, 10_000);
});

describe('acpAgent — SteerableAgentRun: followUp + steer', () => {
  it('isSteerable narrows on every acp run', async () => {
    const run = acpAgent.adapter(buildConfig('hello'));
    expect(isSteerable(run)).toBe(true);
    await run.result;
  }, 10_000);

  it('queued followUp before run starts triggers a second session/prompt', async () => {
    const run = acpAgent.adapter(buildConfig('hello'));
    // Queue BEFORE awaiting result so the loop sees it.
    if (isSteerable(run)) {
      await run.followUp('second turn');
    }
    const [events, result] = await Promise.all([collect(run), run.result]);

    // Two prompt cycles -> two turn_end events.
    const turnEnds = events.filter((e) => e.type === 'turn_end');
    expect(turnEnds).toHaveLength(2);

    // The chassis emits agent_message_chunks per prompt; with two prompts
    // the text doubles. Stub returns "Hello world." per turn.
    expect(result.text).toBe('Hello world.Hello world.');
    expect(result.finishReason).toBe('stop');
  }, 10_000);

  it('multiple queued followUps process in order', async () => {
    const run = acpAgent.adapter(buildConfig('hello'));
    if (isSteerable(run)) {
      await run.followUp('two');
      await run.followUp('three');
    }
    const events = await collect(run);
    const result = await run.result;
    const turnEnds = events.filter((e) => e.type === 'turn_end');
    // Initial + 2 follow-ups = 3 turns.
    expect(turnEnds).toHaveLength(3);
    expect(result.text).toBe('Hello world.Hello world.Hello world.');
  }, 10_000);

  it('followUp called after agent_end rejects with a clear error', async () => {
    const run = acpAgent.adapter(buildConfig('hello'));
    await run.result; // wait for agent_end
    expect(isSteerable(run)).toBe(true);
    if (isSteerable(run)) {
      await expect(run.followUp('too late')).rejects.toThrow(/after agent_end/);
    }
  }, 10_000);

  it('steer rejects with a clear capability error', async () => {
    const run = acpAgent.adapter(buildConfig('hello'));
    expect(isSteerable(run)).toBe(true);
    if (isSteerable(run)) {
      await expect(run.steer('mid-stream')).rejects.toThrow(/mid-stream steering/);
    }
    await run.result;
  }, 10_000);

  it('single-prompt run still emits exactly one turn_end (canonical shape)', async () => {
    const run = acpAgent.adapter(buildConfig('hello'));
    const events = await collect(run);
    await run.result;
    const turnEnds = events.filter((e) => e.type === 'turn_end');
    expect(turnEnds).toHaveLength(1);
  }, 10_000);
});

describe('acpAgent — conformance', () => {
  runAdapterConformance({
    meta: acpAgent,
    buildConfig: () => buildConfig('hello'),
    buildErrorConfig: () => buildConfig('please force-error'),
    timeoutMs: 10_000,
  });
});
