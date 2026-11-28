import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { runAdapterConformance } from '@autonome-research/thread-phase/agents/test-utils';
import type { AgentEvent } from '@autonome-research/thread-phase/agents';

import { codexCliAgent, type CodexCliAgentConfig } from '../src/codex-cli/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STUB = resolve(__dirname, 'fixtures/codex-cli-stub.mjs');

function buildConfig(prompt = 'hello'): CodexCliAgentConfig {
  return {
    cwd: __dirname,
    prompt,
    codexExecutable: process.execPath,
    codexArgs: [STUB, prompt],
    killGraceMs: 20,
  };
}

async function collect(run: { events: AsyncIterable<AgentEvent> }): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of run.events) events.push(event);
  return events;
}

describe('codexCliAgent — offline mock executable', () => {
  it('translates lifecycle, text, usage, and thread resumption', async () => {
    const run = codexCliAgent.adapter(buildConfig());
    const [events, result] = await Promise.all([collect(run), run.result]);

    expect(events[0]?.type).toBe('agent_start');
    expect(events.at(-1)?.type).toBe('agent_end');
    expect(result.text).toBe('Hello world.');
    expect(result.finishReason).toBe('stop');
    expect(result.usage).toEqual({ promptTokens: 9, completionTokens: 3, totalTokens: 12 });
    expect(result.resumeToken).toEqual({ kind: 'opaque', data: 'thread-new' });
  });

  it('records completed command executions and reasoning events', async () => {
    const run = codexCliAgent.adapter(buildConfig('force-tool reasoning'));
    const [events, result] = await Promise.all([collect(run), run.result]);

    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_call',
      id: 'cmd-1',
      name: 'shell',
      input: { command: 'printf hello' },
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'thinking',
      delta: 'thinking',
    }));
    expect(result.executedToolCalls).toEqual([
      { id: 'cmd-1', name: 'shell', input: { command: 'printf hello' } },
    ]);
    expect(result.finishReason).toBe('tool_calls');
  });

  it('uses the default resume argv and preserves the resumed thread id', async () => {
    const run = codexCliAgent.adapter({
      cwd: __dirname,
      prompt: 'resume prompt',
      resumeThreadId: 'thread-existing',
      codexExecutable: STUB,
      killGraceMs: 20,
    });
    const [events, result] = await Promise.all([collect(run), run.result]);
    const argsEvent = events.find(
      (event): event is Extract<AgentEvent, { type: 'native' }> =>
        event.type === 'native' && event.kind === 'codex-cli:fixture.args',
    );

    expect(argsEvent?.payload).toMatchObject({
      argv: expect.arrayContaining(['resume', 'thread-existing', 'resume prompt']),
    });
    expect(result.resumeToken).toEqual({ kind: 'opaque', data: 'thread-existing' });
  });

  it('surfaces malformed output as native without failing the run', async () => {
    const run = codexCliAgent.adapter(buildConfig('non-json'));
    const [events, result] = await Promise.all([collect(run), run.result]);

    expect(events).toContainEqual(expect.objectContaining({
      type: 'native',
      kind: 'codex-cli:non-json',
      payload: 'not json',
    }));
    expect(result.finishReason).toBe('stop');
  });

  it('parses prompted structured output', async () => {
    const run = codexCliAgent.adapter({
      ...buildConfig('structured'),
      outputSchema: {
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
        },
      },
    });
    const result = await run.result;

    expect(result.parsed).toEqual({ ok: true });
    expect(result.parseError).toBeUndefined();
  });

  it('forcefully cancels a stubborn subprocess', async () => {
    const run = codexCliAgent.adapter(buildConfig('hang'));
    const resultPromise = run.result;
    setTimeout(() => run.abort(), 30);

    const result = await resultPromise;

    expect(result.finishReason).toBe('aborted');
  });

  it('resolves non-zero exits as errors with diagnostics', async () => {
    const run = codexCliAgent.adapter(buildConfig('force-error'));
    const [events, result] = await Promise.all([collect(run), run.result]);

    expect(result.finishReason).toBe('error');
    expect(events.some((event) => event.type === 'error')).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'native',
      kind: 'codex-cli:stderr',
    }));
  });

  it('declares the expected capabilities', () => {
    expect(codexCliAgent.capabilities).toEqual({
      streaming: 'text',
      cancellation: 'forceful',
      resumption: 'opaque',
      structuredOutput: 'prompted',
    });
  });
});

describe('codexCliAgent — conformance', () => {
  runAdapterConformance({
    meta: codexCliAgent,
    buildConfig: () => buildConfig(),
    buildErrorConfig: () => buildConfig('force-error'),
    timeoutMs: 5_000,
  });
});
