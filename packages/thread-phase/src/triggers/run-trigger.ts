/**
 * runTrigger — the canonical Trigger consumer.
 *
 * Reads events from a `Trigger`, calls a user-supplied factory to produce
 * `{ phases, ctx }` per event, and dispatches each pipeline. If a
 * `JobRunner` is supplied, dispatch is persisted (job rows, event log,
 * cancellation); otherwise the pipeline runs inline via
 * `runPipelineToSummary` and events are discarded after dispatch.
 *
 * Resolves when the trigger generator exhausts, the abort signal fires,
 * or `stop()` is called via the returned handle.
 *
 * Concurrency cap is a blocking semaphore. When `maxConcurrency` pipelines
 * are in flight, the loop awaits a slot before pulling the next event
 * from the trigger. The trigger's generator naturally pauses production
 * — the consumer adds no queue. Push-based triggers must bound their own queues.
 *
 * Pipeline failures are isolated — one failing pipeline does not stop
 * the trigger loop. Errors go through `onError` (or default stderr log)
 * and the next event is still dispatched.
 *
 * Cancellation: each in-flight dispatch owns an `AbortController`. Call
 * `handle.cancel(triggerEventId)` to abort that specific pipeline; the
 * signal flows into `runPipelineToSummary` (inline) or `jobRunner.cancel`
 * (persisted). Returns `true` if the pipeline was found and aborted,
 * `false` if the event id is unknown or already completed.
 *
 * Observability: `onCapacityFull(event)` fires when an event arrives
 * while the concurrency cap is full (the loop blocks on `Promise.race`
 * before pulling the event, so this is the moment backpressure starts).
 * `onDispatchStart(event)` fires immediately when a dispatch begins,
 * before the user-supplied factory runs.
 */

import { toError } from '../internal/error-message.js';
import type { JobRunner } from '../session/index.js';
import { runPipelineToSummary } from '../orchestrator.js';
import type {
  BasePipelineContext,
  Phase,
} from '../phase.js';
import type { Trigger, TriggerEvent } from './types.js';

export interface RunTriggerOptions<TInput, TCtx extends BasePipelineContext> {
  /**
   * Optional JobRunner. If provided, each event creates a persisted job
   * row and pipelines run through `runner.run()` (events go to the
   * event log, cancellation works via `runner.cancel(jobId)`). If
   * omitted, pipelines run inline.
   */
  jobRunner?: JobRunner;
  /** Name used for job rows when `jobRunner` is set. Default: `trigger.name`. */
  pipelineName?: string;
  /**
   * Maximum concurrent in-flight pipelines from this trigger. When the
   * cap is reached, the loop blocks before pulling the next event
   * (backpressure flows back to the trigger). Default: 1.
   */
  maxConcurrency?: number;
  /** Abort the run loop and call `trigger.stop()`. Outstanding pipelines complete. */
  signal?: AbortSignal;
  /** Called before execution. Callback promises are awaited; other return values are ignored. */
  onStart?: (event: TriggerEvent<TInput>, jobId?: string) => void;
  /** Called when a pipeline completes successfully. */
  onComplete?: (event: TriggerEvent<TInput>, jobId?: string) => void;
  /** Called when a pipeline throws. Default: log to stderr. */
  onError?: (event: TriggerEvent<TInput>, error: Error, jobId?: string) => void;
  /**
   * Called when an event arrives while the concurrency cap is full —
   * the moment backpressure begins. The dispatch still happens once a
   * slot frees; this hook only signals the wait.
   */
  onCapacityFull?: (event: TriggerEvent<TInput>) => void;
  /** Called the moment dispatch starts, before the pipeline factory runs. */
  onDispatchStart?: (event: TriggerEvent<TInput>) => void;
}

export interface RunTriggerHandle {
  /** Resolves when the run loop has exited (trigger exhausted, signal fired, or `stop()` called). */
  done: Promise<void>;
  /** Stop the trigger and resolve `done` once outstanding pipelines complete. */
  stop(): Promise<void>;
  /**
   * Abort a specific in-flight pipeline by its trigger event id. Returns
   * `true` if the pipeline was found and cancellation was initiated;
   * `false` if the event id is unknown or already completed.
   */
  cancel(triggerEventId: number): boolean;
}

interface Dispatch {
  controller: AbortController;
  jobId?: string;
  promise: Promise<void>;
}

export function runTrigger<TInput, TCtx extends BasePipelineContext>(
  trigger: Trigger<TInput>,
  pipelineFactory: (input: TInput, event: TriggerEvent<TInput>) => {
    phases: ReadonlyArray<Phase<TCtx>>;
    ctx: TCtx;
  },
  options: RunTriggerOptions<TInput, TCtx> = {},
): RunTriggerHandle {
  // Preserve the existing <=0 clamp while rejecting values that bypass the cap.
  const maxConcurrency = Math.max(1, options.maxConcurrency ?? 1);
  if (!Number.isSafeInteger(maxConcurrency)) {
    throw new RangeError('runTrigger maxConcurrency must be a positive safe integer');
  }
  const pipelineName = options.pipelineName ?? trigger.name;

  const onError =
    options.onError ??
    ((event, err) => {
      console.error(
        `[trigger:${trigger.name}] event ${event.id} failed:`,
        err.message,
      );
    });

  const inflight = new Map<number, Dispatch>();
  let aborted = false;

  const reportError = async (event: TriggerEvent<TInput>, error: unknown, jobId?: string): Promise<void> => {
    try {
      await onError(event, toError(error), jobId);
    } catch (observerError) {
      console.error(`[trigger:${trigger.name}] onError failed:`, toError(observerError).message);
    }
  };

  const dispatch = (event: TriggerEvent<TInput>): Promise<void> => {
    const controller = new AbortController();
    let jobId: string | undefined;

    // Defer setup until the dispatch is registered, including synchronous failures.
    const work = Promise.resolve().then(async (): Promise<void> => {
      try {
        await options.onDispatchStart?.(event);
        const { phases, ctx } = pipelineFactory(event.input, event);
        ctx.signal = ctx.signal
          ? AbortSignal.any([ctx.signal, controller.signal])
          : controller.signal;
        if (options.jobRunner) {
          jobId = await options.jobRunner.create(pipelineName, {
            triggerName: trigger.name,
            triggerEventId: event.id,
            occurredAt: event.occurredAt,
            input: event.input,
            metadata: event.metadata,
          });
        }
        await options.onStart?.(event, jobId);

        if (options.jobRunner && jobId) {
          // JobRunner composes ctx.signal and persists caller cancellation itself.
          await options.jobRunner.run(jobId, phases, ctx);
        } else {
          // Inline path: forward the signal to runPipelineToSummary so
          // phase code that observes it (or the orchestrator's pre-phase
          // check) can unwind cleanly.
          await runPipelineToSummary(phases, ctx);
        }
        await options.onComplete?.(event, jobId);
      } catch (err) {
        await reportError(event, err, jobId);
      }
    });

    inflight.set(event.id, { controller, promise: work, jobId });
    void work.then(() => inflight.delete(event.id));
    return work;
  };

  const stop = async (): Promise<void> => {
    if (aborted) return;
    aborted = true;
    await trigger.stop();
  };

  const onAbort = (): void => { void stop(); };
  if (options.signal) {
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  const loop = async (): Promise<void> => {
    const gen = trigger.start();
    try {
      for await (const event of gen) {
        if (aborted) break;

        // Block until a concurrency slot is available — backpressure flows
        // back to the trigger by way of the generator pausing. If we have
        // to wait, fire onCapacityFull so the user knows.
        if (inflight.size >= maxConcurrency) {
          try {
            await options.onCapacityFull?.(event);
          } catch (error) {
            await reportError(event, error);
          }
        }
        while (inflight.size >= maxConcurrency && !aborted) {
          await Promise.race(
            Array.from(inflight.values()).map((d) => d.promise),
          );
        }
        if (aborted) break;

        void dispatch(event);
      }
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      // Wait for any in-flight pipelines to settle before resolving.
      await Promise.allSettled(
        Array.from(inflight.values()).map((d) => d.promise),
      );
    }
  };

  const cancel = (triggerEventId: number): boolean => {
    const dispatchRec = inflight.get(triggerEventId);
    if (!dispatchRec) return false;
    if (dispatchRec.controller.signal.aborted) return false;
    dispatchRec.controller.abort('cancelled by handle');
    return true;
  };

  return {
    done: loop(),
    stop,
    cancel,
  };
}
