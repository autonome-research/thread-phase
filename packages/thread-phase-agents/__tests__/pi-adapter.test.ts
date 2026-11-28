import { describe, expect, it, vi } from 'vitest';

import { runAdapterConformance } from '@autonome-research/thread-phase/agents/test-utils';
import { isSteerable, type AgentEvent } from '@autonome-research/thread-phase/agents';

const sdkMock = vi.hoisted(() => ({
  createAgentSession: vi.fn(),
  open: vi.fn((path: string) => ({ mode: 'open', path })),
  continueRecent: vi.fn((cwd: string) => ({ mode: 'continue', cwd })),
}));

vi.mock('@earendil-works/pi-coding-agent', () => ({
  createAgentSession: sdkMock.createAgentSession,
  SessionManager: {
    open: sdkMock.open,
    continueRecent: sdkMock.continueRecent,
  },
}));

import { piAgent, type PiAgentConfig } from '../src/pi/index.js';

class MockPiSession {
  readonly sessionFile: string;
  private listener: ((event: unknown) => void) | undefined;

  subscribe = vi.fn((listener: (event: unknown) => void) => {
    this.listener = listener;
    return vi.fn(() => {
      this.listener = undefined;
    });
  });
  prompt = vi.fn(async (_text: string) => {
    this.complete('Hello world.');
  });
  steer = vi.fn(async (_text: string) => undefined);
  followUp = vi.fn(async (_text: string) => undefined);
  abort = vi.fn(async (): Promise<void> => undefined);
  dispose = vi.fn((): void | Promise<void> => undefined);

  constructor(sessionFile = '/tmp/pi-session.jsonl') {
    this.sessionFile = sessionFile;
  }

  emit(event: unknown): void {
    this.listener?.(event);
  }

  complete(text: string, stopReason = 'stop'): void {
    this.emit({ type: 'agent_start' });
    this.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: text },
    });
    this.emit({
      type: 'turn_end',
      message: { usage: { input: 4, output: 2 } },
    });
    this.emit({ type: 'agent_end', messages: [{ stopReason }] });
  }
}

function buildConfig(session = new MockPiSession()): PiAgentConfig {
  return { prompt: 'hello', session };
}

async function collect(run: { events: AsyncIterable<AgentEvent> }): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of run.events) events.push(event);
  return events;
}

async function waitForCall(mock: { mock: { calls: unknown[][] } }): Promise<void> {
  for (let i = 0; i < 100 && mock.mock.calls.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(mock.mock.calls.length).toBeGreaterThan(0);
}

describe('piAgent — mocked SDK session', () => {
  it('translates events, usage, tools, and the actual session-file token', async () => {
    const session = new MockPiSession('/tmp/actual-session.jsonl');
    session.prompt.mockImplementationOnce(async () => {
      session.emit({
        type: 'tool_execution_start',
        toolCallId: 'tool-1',
        toolName: 'read',
        args: { path: 'README.md' },
      });
      session.emit({
        type: 'tool_execution_end',
        toolCallId: 'tool-1',
        toolName: 'read',
        result: 'ok',
      });
      session.complete('done');
    });

    const run = piAgent.adapter(buildConfig(session));
    const [events, result] = await Promise.all([collect(run), run.result]);

    expect(result.text).toBe('done');
    expect(result.finishReason).toBe('stop');
    expect(result.usage).toEqual({ promptTokens: 4, completionTokens: 2, totalTokens: 6 });
    expect(result.executedToolCalls).toEqual([
      { id: 'tool-1', name: 'read', input: { path: 'README.md' } },
    ]);
    expect(result.resumeToken).toEqual({ kind: 'session-file', path: '/tmp/actual-session.jsonl' });
    expect(events.at(-1)).toMatchObject({
      type: 'agent_end',
      resumeToken: { kind: 'session-file', path: '/tmp/actual-session.jsonl' },
    });
  });

  it('opens a resume file through SessionManager and never forwards unsupported flags', async () => {
    const session = new MockPiSession('/tmp/resumed.jsonl');
    sdkMock.createAgentSession.mockResolvedValueOnce({ session });

    const result = await piAgent.adapter({
      cwd: '/workspace',
      prompt: 'resume',
      resumeSessionFile: '/tmp/resumed.jsonl',
    }).result;

    expect(sdkMock.open).toHaveBeenCalledWith('/tmp/resumed.jsonl');
    const options = sdkMock.createAgentSession.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(options.sessionManager).toEqual({ mode: 'open', path: '/tmp/resumed.jsonl' });
    expect(options).not.toHaveProperty('resumeSessionFile');
    expect(options).not.toHaveProperty('continueSession');
    expect(result.resumeToken).toEqual({ kind: 'session-file', path: '/tmp/resumed.jsonl' });
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('continues the latest cwd session through SessionManager.continueRecent', async () => {
    const session = new MockPiSession('/tmp/continued.jsonl');
    sdkMock.createAgentSession.mockResolvedValueOnce({ session });

    const result = await piAgent.adapter({
      cwd: '/workspace',
      prompt: 'continue',
      continueSession: true,
    }).result;

    expect(sdkMock.continueRecent).toHaveBeenCalledWith('/workspace');
    expect(result.resumeToken).toEqual({ kind: 'session-file', path: '/tmp/continued.jsonl' });
  });

  it('forwards steering and follow-up while the prompt is active', async () => {
    const session = new MockPiSession();
    let resolvePrompt: (() => void) | undefined;
    session.prompt.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolvePrompt = resolve;
    }));
    const run = piAgent.adapter(buildConfig(session));
    const resultPromise = run.result;
    await waitForCall(session.prompt);

    expect(isSteerable(run)).toBe(true);
    if (isSteerable(run)) {
      await run.steer('change course');
      await run.followUp('then verify');
    }
    session.complete('done');
    resolvePrompt?.();

    expect((await resultPromise).finishReason).toBe('stop');
    expect(session.steer).toHaveBeenCalledWith('change course');
    expect(session.followUp).toHaveBeenCalledWith('then verify');
  });

  it('does not prompt a pre-aborted run and forwards cancellation to a supplied session', async () => {
    const controller = new AbortController();
    controller.abort();
    const session = new MockPiSession();

    const result = await piAgent.adapter(buildConfig(session), { signal: controller.signal }).result;

    expect(result.finishReason).toBe('aborted');
    expect(session.prompt).not.toHaveBeenCalled();
    expect(session.abort).toHaveBeenCalledOnce();
  });

  it('does not prompt when cancellation arrives while the SDK session is opening', async () => {
    const session = new MockPiSession('/tmp/opening.jsonl');
    let resolveFactory: ((value: { session: MockPiSession }) => void) | undefined;
    sdkMock.createAgentSession.mockImplementationOnce(() => new Promise((resolve) => {
      resolveFactory = resolve;
    }));
    const run = piAgent.adapter({ prompt: 'hello' });
    const resultPromise = run.result;
    for (let i = 0; i < 100 && !resolveFactory; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(resolveFactory).toBeDefined();

    run.abort();
    resolveFactory?.({ session });
    const result = await resultPromise;

    expect(result.finishReason).toBe('aborted');
    expect(session.prompt).not.toHaveBeenCalled();
    expect(session.abort).toHaveBeenCalledOnce();
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('aborts an active prompt cooperatively', async () => {
    const session = new MockPiSession();
    let resolvePrompt: (() => void) | undefined;
    session.prompt.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolvePrompt = resolve;
    }));
    session.abort.mockImplementationOnce(async () => resolvePrompt?.());
    const run = piAgent.adapter(buildConfig(session));
    const resultPromise = run.result;
    await waitForCall(session.prompt);

    run.abort();
    const result = await resultPromise;

    expect(session.abort).toHaveBeenCalledOnce();
    expect(result.finishReason).toBe('aborted');
  });

  it('keeps cancellation authoritative when Pi emits stop during abort cleanup', async () => {
    const session = new MockPiSession();
    let resolvePrompt!: () => void;
    session.prompt.mockImplementationOnce(() => new Promise<void>((resolve) => { resolvePrompt = resolve; }));
    session.abort.mockImplementationOnce(async () => {
      session.complete('partial completion', 'stop');
      resolvePrompt();
    });
    const run = piAgent.adapter(buildConfig(session));
    const result = run.result;
    await waitForCall(session.prompt);
    run.abort();
    expect((await result).finishReason).toBe('aborted');
  });

  it('keeps cancellation and cleanup rejections from escaping or replacing the outcome', async () => {
    const session = new MockPiSession('/tmp/cleanup.jsonl');
    let resolvePrompt: (() => void) | undefined;
    session.prompt.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolvePrompt = resolve;
    }));
    session.abort.mockRejectedValueOnce(new Error('abort cleanup failed'));
    session.dispose.mockRejectedValueOnce(new Error('dispose cleanup failed'));
    sdkMock.createAgentSession.mockResolvedValueOnce({ session });
    const run = piAgent.adapter({ prompt: 'cancel me' });
    const resultPromise = run.result;
    await waitForCall(session.prompt);

    run.abort();
    resolvePrompt?.();
    const result = await resultPromise;

    expect(result.finishReason).toBe('aborted');
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('resolves prompt and factory failures as error results', async () => {
    const promptFailure = new MockPiSession();
    promptFailure.prompt.mockRejectedValueOnce(new Error('prompt failed'));
    const promptRun = piAgent.adapter(buildConfig(promptFailure));
    const [events, promptResult] = await Promise.all([collect(promptRun), promptRun.result]);
    expect(promptResult.finishReason).toBe('error');
    expect(events.some((event) => event.type === 'error')).toBe(true);

    sdkMock.createAgentSession.mockRejectedValueOnce(new Error('factory failed'));
    const factoryResult = await piAgent.adapter({ prompt: 'hello' }).result;
    expect(factoryResult.finishReason).toBe('error');
  });

  it('declares the expected capabilities', () => {
    expect(piAgent.capabilities).toEqual({
      streaming: 'text',
      cancellation: 'cooperative',
      resumption: 'session-file',
      structuredOutput: 'prompted',
    });
  });
});

describe('piAgent — conformance', () => {
  runAdapterConformance({
    meta: piAgent,
    buildConfig: () => buildConfig(),
    buildErrorConfig: () => {
      const session = new MockPiSession();
      session.prompt.mockRejectedValueOnce(new Error('prompt failed'));
      return buildConfig(session);
    },
    timeoutMs: 5_000,
  });
});
