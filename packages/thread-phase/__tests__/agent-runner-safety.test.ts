import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgentWithTools, type AgentStreamEvent } from '../src/agent-runner.js';
import type { AgentConfig, AgentRunnerOptions } from '../src/agent-runner.js';
import type { ToolExecutor } from '../src/messages.js';

const tool = {
  name: 'work',
  description: '',
  inputSchema: {
    type: 'object' as const,
    properties: { value: { type: 'number' } },
    additionalProperties: true,
  },
};

const config = (overrides: Partial<AgentConfig> = {}): AgentConfig => ({
  name: 'safety',
  systemPrompt: 'system',
  model: 'mock',
  tools: [tool],
  maxToolRounds: 4,
  maxTokens: 100,
  ...overrides,
});

const contentChunk = (content: string, finishReason: string | null = 'stop') => ({
  id: 'c',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'm',
  choices: [{ index: 0, delta: { content }, finish_reason: finishReason }],
});

const toolChunk = (
  calls: Array<{ index: number; id?: string; name?: string; args?: string }>,
  finishReason: string | null = 'tool_calls',
) => ({
  id: 'c',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'm',
  choices: [{
    index: 0,
    delta: {
      tool_calls: calls.map((call) => ({
        index: call.index,
        id: call.id,
        type: 'function',
        function: {
          name: call.name,
          ...(call.args === undefined ? {} : { arguments: call.args }),
        },
      })),
    },
    finish_reason: finishReason,
  }],
});

function stream(chunks: unknown[], error?: unknown): AsyncIterable<any> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
      if (error !== undefined) throw error;
    },
  };
}

function clientFrom(
  create: (body: any, options: any, call: number) => Promise<AsyncIterable<any>> | AsyncIterable<any>,
): { client: any; bodies: any[] } {
  const bodies: any[] = [];
  let calls = 0;
  return {
    bodies,
    client: {
      chat: {
        completions: {
          create: async (body: any, options: any) => {
            bodies.push(body);
            return create(body, options, calls++);
          },
        },
      },
    },
  };
}

const executor = (fn = vi.fn(async (_name: string, id: string) => ({ toolCallId: id, content: 'ok' }))): ToolExecutor => ({
  execute: fn,
});

const retryable = (message = 'overloaded') => Object.assign(new Error(message), { status: 503 });

async function run(
  client: any,
  toolExecutor: ToolExecutor,
  options: Partial<AgentRunnerOptions> = {},
) {
  return runAgentWithTools(
    config(),
    [{ role: 'user', content: 'go' }],
    { client, toolExecutor, ...options } as AgentRunnerOptions,
  );
}

describe('runAgentWithTools safety', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('retries only the failed provider request after a completed tool round', async () => {
    vi.useFakeTimers();
    const execute = vi.fn(async (_name: string, id: string) => ({ toolCallId: id, content: 'ok' }));
    const { client, bodies } = clientFrom((body, _options, call) => {
      if (call === 0) {
        return stream([toolChunk([{ index: 0, id: 'call-1', name: 'work', args: '{"value":1}' }])]);
      }
      if (call === 1) throw retryable();
      const hasToolResult = body.messages.some((message: any) => message.role === 'tool');
      return hasToolResult
        ? stream([contentChunk('done')])
        : stream([toolChunk([{ index: 0, id: 'call-2', name: 'work', args: '{"value":2}' }])]);
    });

    const resultPromise = run(client, executor(execute), { maxRetries: 1 });
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(result.text).toBe('done');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.executedToolCalls.map((call) => call.id)).toEqual(['call-1']);
    expect(bodies).toHaveLength(3);
    expect(bodies[2].messages.some((message: any) => message.role === 'tool')).toBe(true);
  });

  it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid maxRetries %s before requests', async (maxRetries) => {
    const { client, bodies } = clientFrom(() => stream([contentChunk('done')]));
    const result = await run(client, executor(), { maxRetries });
    expect(result.finishReason).toBe('error');
    expect(result.text).toContain('maxRetries must be a non-negative safe integer');
    expect(bodies).toHaveLength(0);
  });

  it('accepts a text-only response containing an empty tool_calls array', async () => {
    const { client } = clientFrom(() => stream([
      { choices: [{ delta: { content: 'done', tool_calls: [] }, finish_reason: 'stop' }] },
    ]));
    const result = await run(client, executor());
    expect(result.finishReason).toBe('stop');
    expect(result.text).toBe('done');
  });

  it('does not retry a stream after any chunk was consumed', async () => {
    const events: AgentStreamEvent[] = [];
    const { client, bodies } = clientFrom((_body, _options, call) => {
      if (call > 0) return stream([contentChunk('duplicated')]);
      return stream([contentChunk('partial', null)], retryable('stream reset'));
    });

    const result = await run(client, executor(), {
      maxRetries: 2,
      onStreamEvent: (event) => events.push(event),
    });

    expect(result.finishReason).toBe('error');
    expect(bodies).toHaveLength(1);
    expect(events.filter((event) => event.type === 'content_delta')).toHaveLength(1);
  });

  it.each([
    ['length', 'length'],
    ['content filter', 'content_filter'],
    ['missing final status', null],
    ['incorrect stop status', 'stop'],
  ])('does not execute valid tool args with %s', async (_label, finishReason) => {
    const execute = vi.fn(async (_name: string, id: string) => ({ toolCallId: id, content: 'ok' }));
    const { client } = clientFrom(() => stream([
      toolChunk([{ index: 0, id: 'call-1', name: 'work', args: '{"value":1}' }], finishReason),
    ]));

    const result = await run(client, executor(execute), { maxRetries: 0 });

    expect(execute).not.toHaveBeenCalled();
    expect(result.executedToolCalls).toEqual([]);
    expect(result.finishReason).toBe(finishReason === 'stop' ? 'error' : finishReason ?? 'unknown');
  });

  it('rejects the whole batch before execution when one call has invalid JSON', async () => {
    const execute = vi.fn(async (_name: string, id: string) => ({ toolCallId: id, content: 'ok' }));
    const events: AgentStreamEvent[] = [];
    const { client } = clientFrom(() => stream([
      toolChunk([
        { index: 0, id: 'valid', name: 'work', args: '{"value":1}' },
        { index: 1, id: 'broken', name: 'work', args: '{"value":' },
      ]),
    ]));

    const result = await run(client, executor(execute), {
      maxRetries: 0,
      onStreamEvent: (event) => events.push(event),
    });

    expect(result.finishReason).toBe('error');
    expect(execute).not.toHaveBeenCalled();
    expect(result.executedToolCalls).toEqual([]);
    expect(events.some((event) => event.type === 'tool_call_started')).toBe(false);
    expect(result.text).not.toContain('_raw');
  });

  it.each([
    ['array', '[]'],
    ['null', 'null'],
    ['string', '"value"'],
    ['number', '1'],
  ])('requires %s tool args to be a JSON object', async (_label, args) => {
    const execute = vi.fn(async (_name: string, id: string) => ({ toolCallId: id, content: 'ok' }));
    const { client } = clientFrom(() => stream([
      toolChunk([{ index: 0, id: 'call-1', name: 'work', args }]),
    ]));

    const result = await run(client, executor(execute), { maxRetries: 0 });

    expect(result.finishReason).toBe('error');
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ['missing id', { index: 0, name: 'work', args: '{}' }],
    ['missing name', { index: 0, id: 'call-1', args: '{}' }],
    ['missing arguments', { index: 0, id: 'call-1', name: 'work' }],
  ])('does not execute an incomplete batch with %s', async (_label, call) => {
    const execute = vi.fn(async (_name: string, id: string) => ({ toolCallId: id, content: 'ok' }));
    const { client } = clientFrom(() => stream([toolChunk([call])]));

    const result = await run(client, executor(execute), { maxRetries: 0 });

    expect(result.finishReason).toBe('error');
    expect(execute).not.toHaveBeenCalled();
  });

  it('forwards cancellation through retry backoff', async () => {
    const controller = new AbortController();
    const { client, bodies } = clientFrom(() => {
      queueMicrotask(() => controller.abort('cancel backoff'));
      throw retryable();
    });

    const result = await run(client, executor(), {
      maxRetries: 3,
      signal: controller.signal,
    });

    expect(result.finishReason).toBe('error');
    expect(result.activity.some((entry) => entry.action === 'aborted')).toBe(true);
    expect(bodies).toHaveLength(1);
  });

  it('does not invoke tools when a lifecycle observer cancels before dispatch', async () => {
    const controller = new AbortController();
    const execute = vi.fn(async (_name: string, id: string) => ({ toolCallId: id, content: 'ok' }));
    const { client } = clientFrom(() => stream([
      toolChunk([{ index: 0, id: 'call-1', name: 'work', args: '{}' }]),
    ]));
    const result = await run(client, executor(execute), {
      signal: controller.signal,
      onStreamEvent: (event) => { if (event.type === 'tool_call_started') controller.abort(); },
    });
    expect(result.finishReason).toBe('error');
    expect(result.executedToolCalls).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('awaits all started tool siblings and accounts for them when one fails', async () => {
    let settleSibling!: () => void;
    const sibling = new Promise<void>((resolve) => { settleSibling = resolve; });
    const execute = vi.fn(async (_name: string, id: string) => {
      if (id === 'failed') throw retryable('tool failed');
      await sibling;
      return { toolCallId: id, content: 'ok' };
    });
    const { client, bodies } = clientFrom(() => stream([
      toolChunk([
        { index: 0, id: 'failed', name: 'work', args: '{}' },
        { index: 1, id: 'sibling', name: 'work', args: '{}' },
      ]),
    ]));

    let finished = false;
    const resultPromise = run(client, executor(execute), { maxRetries: 2 });
    void resultPromise.then(() => { finished = true; });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(finished).toBe(false);

    settleSibling();
    const result = await resultPromise;

    expect(result.finishReason).toBe('error');
    expect(result.executedToolCalls.map((call) => call.id)).toEqual(['failed', 'sibling']);
    expect(bodies).toHaveLength(1);
  });
});
