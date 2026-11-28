/**
 * Pi adapter — in-process via `@earendil-works/pi-coding-agent`.
 *
 * Pi is a fully-featured TypeScript coding agent SDK. Unlike the
 * subprocess-based adapters (claude-code, codex-cli, ACP), pi runs in
 * the same Node process: the adapter calls `createAgentSession`,
 * subscribes to its event stream, and forwards each event into the
 * canonical AgentEvent vocabulary.
 *
 * The headline difference from every other adapter: **pi supports
 * native mid-stream steering and follow-up.** This is the first
 * adapter where both `steer()` and `followUp()` on
 * `SteerableAgentRun` actually work at runtime — pi accepts new
 * messages while the model is still generating.
 *
 * Capabilities:
 *   streaming        'text'
 *   cancellation     'cooperative'   (session.abort())
 *   resumption       'session-file'  (pi's SessionManager persists to disk)
 *   structuredOutput 'prompted'
 *
 * Event translation:
 *   pi agent_start                  -> canonical agent_start
 *   pi message_update + text_delta  -> canonical text
 *   pi message_update + thinking_*  -> canonical thinking
 *   pi tool_execution_start         -> canonical tool_call
 *   pi tool_execution_end           -> canonical tool_result
 *   pi turn_end                     -> canonical turn_end (via endTurn)
 *   pi agent_end                    -> canonical agent_end
 *   everything else                 -> native events (kind: 'pi:*')
 *
 * @internal
 */

import {
  defineAgentAdapter,
  type AgentAdapterMeta,
  type AgentRun,
  type AgentRunOptions,
  type AgentRunResult,
  type ResumeToken,
  type SerializableError,
  type SteerableAgentRun,
  type StructuredOutputConfig,
} from '@autonome-research/thread-phase/agents';
import {
  TurnAccumulator,
  applyStructuredOutputPrompt,
  composeAbort,
  createEventQueue,
  lazyEvents,
  parseStructuredFromText,
  serializeError,
} from '@autonome-research/thread-phase/agents/authoring';
import type { ToolCall } from '@autonome-research/thread-phase';

// We use the SDK's public re-exports, kept as `unknown` here to avoid
// pulling pi's transitive type-only generics across the type boundary.
// Runtime calls happen via dynamic import to keep load-time costs out of
// the consumer's path when they don't use pi.
type AgentSession = unknown;
type AgentSessionEvent = unknown;

const ADAPTER_ID = 'pi';

/** @internal */
export interface PiAgentConfig {
  /** Working directory. Default: process.cwd(). */
  cwd?: string;
  /** Prompt text sent to `session.prompt`. */
  prompt: string;
  /**
   * Resume a specific pi session file. Mutually exclusive with
   * `continueSession`. The path is exposed as `ResumeToken{ kind:
   * 'session-file' }` on agent_start and agent_end.
   */
  resumeSessionFile?: string;
  /** Continue the most recent session in cwd via `SessionManager.continueRecent`. */
  continueSession?: boolean;
  /**
   * Pi model object — pass `getModel('provider', 'model')` from
   * `@earendil-works/pi-ai`. When omitted, pi uses the default from
   * settings.json.
   */
  model?: unknown;
  /** Thinking level override. */
  thinkingLevel?: 'low' | 'medium' | 'high';
  /**
   * Additional options forwarded to `createAgentSession`. Use this to
   * pass tools, customTools, resource loaders, auth storage, etc.
   */
  sessionOptions?: Record<string, unknown>;
  /**
   * Pre-built pi session — bypasses `createAgentSession` entirely.
   * Useful for tests and for callers managing the session lifecycle
   * themselves. When provided, the adapter does NOT dispose the
   * session at run end.
   */
  session?: AgentSession;
  /** Optional structured-output spec (prompted path). */
  outputSchema?: StructuredOutputConfig;
}

/** @internal */
export const piAgent: AgentAdapterMeta<PiAgentConfig> = defineAgentAdapter({
  id: ADAPTER_ID,
  capabilities: {
    streaming: 'text',
    cancellation: 'cooperative',
    resumption: 'session-file',
    structuredOutput: 'prompted',
  },
  adapter: createPiAdapter,
});

function createPiAdapter(config: PiAgentConfig, options: AgentRunOptions = {}): AgentRun {
  const source = ADAPTER_ID;
  const traceId = options.traceId;

  const { signal: compositeSignal, controller } = composeAbort(options.signal);
  const queue = createEventQueue(options.eventBus);
  const turns = new TurnAccumulator(queue.push, source, traceId);

  // Track session for steer/followUp/abort.
  let activeSession: PiSessionLike | null = null;
  let hasEnded = false;

  let started = false;
  let runPromise: Promise<AgentRunResult> | null = null;
  const startIfNeeded = (): Promise<AgentRunResult> => {
    if (runPromise) return runPromise;
    started = true;
    runPromise = runOnce();
    return runPromise;
  };

  async function runOnce(): Promise<AgentRunResult> {
    let resumeToken: ResumeToken | undefined = config.resumeSessionFile
      ? { kind: 'session-file', path: config.resumeSessionFile }
      : sessionFileToken(config.session as PiSessionLike | undefined);
    queue.push({ type: 'agent_start', source, traceId, resumeToken });

    if (compositeSignal.aborted) {
      if (config.session) {
        await settleCleanup(() => (config.session as PiSessionLike).abort());
      }
      turns.close();
      queue.push({ type: 'agent_end', source, traceId, reason: 'aborted', resumeToken });
      hasEnded = true;
      queue.close();
      return {
        text: '',
        finishReason: 'aborted',
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        executedToolCalls: [],
        resumeToken,
      };
    }

    const effectivePrompt = config.outputSchema
      ? `${config.prompt}\n\n${applyStructuredOutputPrompt('', config.outputSchema)}`
      : config.prompt;

    let assembledText = '';
    let finishReason: AgentRunResult['finishReason'] = 'unknown';
    let inputTokens = 0;
    let outputTokens = 0;
    const executedToolCalls: ToolCall[] = [];
    let ownsSession = false;
    let session: PiSessionLike | undefined;
    let unsubscribe: (() => void) | undefined;
    let abortPromise: Promise<void> | undefined;
    let onAbort: (() => void) | undefined;

    try {
      if (config.session) {
        session = config.session as PiSessionLike;
      } else {
        // Dynamic import keeps pi-coding-agent out of the type/runtime
        // path for consumers who don't use this adapter.
        let piModule: typeof import('@earendil-works/pi-coding-agent');
        try {
          piModule = await import('@earendil-works/pi-coding-agent');
        } catch {
          throw new Error(
            'piAgent requires the optional peer dep @earendil-works/pi-coding-agent. ' +
              'Install it with: npm install @earendil-works/pi-coding-agent (requires Node >=22.19.0)',
          );
        }
        const factory = (piModule as { createAgentSession?: (opts: unknown) => Promise<{ session: unknown }> }).createAgentSession;
        if (typeof factory !== 'function') {
          throw new Error('@earendil-works/pi-coding-agent: createAgentSession not exported');
        }
        const cwd = config.cwd ?? process.cwd();
        const sessionOptions: Record<string, unknown> = {
          cwd,
          model: config.model,
          thinkingLevel: config.thinkingLevel,
          ...config.sessionOptions,
        };
        if (config.resumeSessionFile) {
          sessionOptions.sessionManager = piModule.SessionManager.open(config.resumeSessionFile);
        } else if (config.continueSession) {
          sessionOptions.sessionManager = piModule.SessionManager.continueRecent(cwd);
        }
        const result = await factory(sessionOptions);
        session = result.session as PiSessionLike;
        ownsSession = true;
      }
      const currentSession = session;
      activeSession = currentSession;
      resumeToken = sessionFileToken(currentSession) ?? resumeToken;

      if (compositeSignal.aborted) {
        await settleCleanup(() => currentSession.abort());
        if (ownsSession) await settleCleanup(() => currentSession.dispose());
        activeSession = null;
        turns.close();
        queue.push({ type: 'agent_end', source, traceId, reason: 'aborted', resumeToken });
        hasEnded = true;
        queue.close();
        return {
          text: '',
          finishReason: 'aborted',
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          executedToolCalls: [],
          resumeToken,
        };
      }

      // Subscribe and translate events.
      unsubscribe = currentSession.subscribe((event: PiAgentSessionEvent) => {
        try {
          translateEvent(event);
        } catch (err) {
          queue.push({
            type: 'error',
            source,
            traceId,
            error: serializeError(err),
            transient: false,
          });
        }
      });

      function translateEvent(event: PiAgentSessionEvent): void {
        if (event === null || typeof event !== 'object') return;
        const eventType = (event as { type?: string }).type;

        switch (eventType) {
          case 'agent_start': {
            // pi emits its own agent_start; we already emitted ours.
            // Forward as native so the audit log keeps both.
            turns.native('pi:agent_start', event);
            return;
          }
          case 'agent_end': {
            // Stop reason comes from the last assistant message. Usage is
            // captured per-turn via turn_end events — DO NOT re-add it
            // here, since agent_end.messages contains every assistant
            // message of the run and would double-count.
            const messages = (event as { messages?: PiAssistantMessage[] }).messages ?? [];
            const last = messages[messages.length - 1];
            if (last) {
              finishReason = mapStopReason(last.stopReason);
              if (typeof last.errorMessage === 'string' && last.errorMessage) {
                queue.push({
                  type: 'error',
                  source,
                  traceId,
                  error: { name: 'PiAgentError', message: last.errorMessage },
                  transient: false,
                });
              }
            }
            turns.native('pi:agent_end', event);
            return;
          }
          case 'turn_start': {
            turns.native('pi:turn_start', event);
            return;
          }
          case 'turn_end': {
            const turnMsg = (event as { message?: PiAssistantMessage }).message;
            if (turnMsg?.usage) {
              const usage = {
                promptTokens: Number(turnMsg.usage.input) || 0,
                completionTokens: Number(turnMsg.usage.output) || 0,
                totalTokens:
                  (Number(turnMsg.usage.input) || 0) + (Number(turnMsg.usage.output) || 0),
              };
              turns.endTurn(usage);
              inputTokens += usage.promptTokens;
              outputTokens += usage.completionTokens;
            } else {
              turns.endTurn();
            }
            return;
          }
          case 'message_update': {
            const inner = (event as { assistantMessageEvent?: PiAssistantMessageEvent }).assistantMessageEvent;
            if (!inner) return;
            switch (inner.type) {
              case 'text_delta': {
                const delta = typeof inner.delta === 'string' ? inner.delta : '';
                if (delta) {
                  assembledText += delta;
                  turns.text(delta);
                }
                return;
              }
              case 'thinking_delta': {
                const delta = typeof inner.delta === 'string' ? inner.delta : '';
                if (delta) turns.thinking(delta);
                return;
              }
              case 'toolcall_end': {
                // Tool call args finalized inside the message stream.
                // The canonical tool_call event fires from
                // `tool_execution_start` below — surface the inner
                // event as native for audit.
                turns.native('pi:toolcall_end', inner);
                return;
              }
              default: {
                turns.native(`pi:message_update:${inner.type}`, inner);
                return;
              }
            }
          }
          case 'tool_execution_start': {
            const e = event as PiToolExecEvent;
            const input: Record<string, unknown> =
              e.args && typeof e.args === 'object' && !Array.isArray(e.args)
                ? (e.args as Record<string, unknown>)
                : { value: e.args };
            turns.toolCall(e.toolCallId, e.toolName, input);
            executedToolCalls.push({ id: e.toolCallId, name: e.toolName, input });
            return;
          }
          case 'tool_execution_end': {
            const e = event as PiToolExecEvent;
            turns.toolResult(e.toolCallId, e.toolName, e.result, e.isError === true);
            return;
          }
          case 'tool_execution_update': {
            turns.native('pi:tool_execution_update', event);
            return;
          }
          case 'message_start':
          case 'message_end': {
            turns.native(`pi:${eventType}`, event);
            return;
          }
          default: {
            turns.native(`pi:${eventType ?? 'unknown'}`, event);
            return;
          }
        }
      }

      // Wire abort. Pi's session.abort() is async and graceful.
      onAbort = (): void => {
        abortPromise ??= settleCleanup(() => currentSession.abort());
      };
      if (compositeSignal.aborted) {
        onAbort();
      } else {
        compositeSignal.addEventListener('abort', onAbort, { once: true });
      }

      try {
        await currentSession.prompt(effectivePrompt);
      } catch (err) {
        queue.push({
          type: 'error',
          source,
          traceId,
          error: serializeError(err),
          transient: false,
        });
        finishReason = compositeSignal.aborted ? 'aborted' : 'error';
      }

      await abortPromise;
      if (onAbort) compositeSignal.removeEventListener('abort', onAbort);
      await settleCleanup(() => unsubscribe?.());
      unsubscribe = undefined;

      // If agent_end never fired (rare), close the accumulator.
      turns.close();

      if (compositeSignal.aborted) {
        finishReason = 'aborted';
      }
      resumeToken = sessionFileToken(currentSession) ?? resumeToken;

      let parsed: unknown = undefined;
      let parseError: SerializableError | undefined = undefined;
      // finishReason can be any AgentFinishReason (set via translateEvent
      // callback which TS can't flow-analyze); cast through unknown to
      // bypass the narrowed view TS infers from the catch path.
      if (config.outputSchema && (finishReason as unknown) === 'stop') {
        try {
          parsed = parseStructuredFromText(assembledText, config.outputSchema);
        } catch (err) {
          parseError = serializeError(err);
        }
      }

      queue.push({ type: 'agent_end', source, traceId, reason: finishReason, resumeToken });
      hasEnded = true;
      queue.close();

      if (ownsSession) {
        await settleCleanup(() => currentSession.dispose());
      }
      activeSession = null;

      return {
        text: assembledText,
        finishReason,
        usage: {
          promptTokens: inputTokens,
          completionTokens: outputTokens,
          totalTokens: inputTokens + outputTokens,
        },
        executedToolCalls,
        parsed,
        parseError,
        resumeToken,
      };
    } catch (err) {
      const aborted = compositeSignal.aborted;
      await abortPromise;
      if (onAbort) compositeSignal.removeEventListener('abort', onAbort);
      await settleCleanup(() => unsubscribe?.());
      if (ownsSession && session) {
        const ownedSession = session;
        await settleCleanup(() => ownedSession.dispose());
      }
      activeSession = null;
      resumeToken = sessionFileToken(session) ?? resumeToken;
      turns.close();
      queue.push({
        type: 'error',
        source,
        traceId,
        error: serializeError(err),
        transient: false,
      });
      const reason = aborted ? 'aborted' : 'error';
      queue.push({ type: 'agent_end', source, traceId, reason, resumeToken });
      hasEnded = true;
      queue.close();
      return {
        text: assembledText,
        finishReason: reason,
        usage: {
          promptTokens: inputTokens,
          completionTokens: outputTokens,
          totalTokens: inputTokens + outputTokens,
        },
        executedToolCalls,
        resumeToken,
      };
    }
  }

  // Returned object includes the SteerableAgentRun shape — pi natively
  // supports both steer() and followUp().
  const run: SteerableAgentRun = {
    events: lazyEvents(queue.events, startIfNeeded),
    get result(): Promise<AgentRunResult> {
      return startIfNeeded();
    },
    abort(reason?: string): void {
      controller.abort(reason);
      if (!started) startIfNeeded();
    },
    async steer(message: string): Promise<void> {
      if (hasEnded) {
        throw new Error('cannot steer after agent_end');
      }
      const session = activeSession;
      if (!session) {
        throw new Error('cannot steer before the pi session has started');
      }
      await session.steer(message);
    },
    async followUp(message: string): Promise<void> {
      if (hasEnded) {
        throw new Error('cannot followUp after agent_end');
      }
      const session = activeSession;
      if (!session) {
        throw new Error('cannot followUp before the pi session has started');
      }
      await session.followUp(message);
    },
  };

  return run as AgentRun;
}

function sessionFileToken(session: PiSessionLike | undefined): ResumeToken | undefined {
  return session?.sessionFile ? { kind: 'session-file', path: session.sessionFile } : undefined;
}

async function settleCleanup(action: () => void | Promise<void>): Promise<void> {
  try {
    await action();
  } catch {
    // Cleanup must not replace the run's outcome.
  }
}

function mapStopReason(reason: unknown): AgentRunResult['finishReason'] {
  if (typeof reason !== 'string') return 'unknown';
  switch (reason) {
    case 'stop':
      return 'stop';
    case 'length':
      return 'length';
    case 'toolUse':
      return 'tool_calls';
    case 'error':
      return 'error';
    case 'aborted':
      return 'aborted';
    default:
      return 'unknown';
  }
}

// ---------------------------------------------------------------------------
// Loose structural types for the pi surface we touch
// ---------------------------------------------------------------------------

interface PiSessionLike {
  readonly sessionFile?: string;
  subscribe(listener: (event: PiAgentSessionEvent) => void): () => void;
  prompt(text: string, options?: unknown): Promise<void>;
  steer(text: string, images?: unknown): Promise<void>;
  followUp(text: string, images?: unknown): Promise<void>;
  abort(): void | Promise<void>;
  dispose(): void | Promise<void>;
}

type PiAgentSessionEvent = AgentSessionEvent;

interface PiAssistantMessage {
  stopReason?: string;
  errorMessage?: string;
  usage?: { input?: number; output?: number };
}

interface PiAssistantMessageEvent {
  type: string;
  delta?: string;
  [key: string]: unknown;
}

interface PiToolExecEvent {
  toolCallId: string;
  toolName: string;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
}
