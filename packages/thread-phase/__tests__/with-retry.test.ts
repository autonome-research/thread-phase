/**
 * withRetry — higher-order phase wrapper.
 */

import { describe, it, expect, vi } from 'vitest';
import { withRetry } from '../src/patterns/with-retry.js';
import { PipelineCache } from '../src/cache.js';
import { runPipeline } from '../src/orchestrator.js';
import type {
  BasePipelineContext,
  Phase,
  PipelineEvent,
} from '../src/phase.js';

interface Ctx extends BasePipelineContext {
  attempts?: number;
  log?: string[];
}

const makeCtx = (): Ctx => ({
  cache: new PipelineCache(),
  attempts: 0,
  log: [],
});

describe('withRetry', () => {
  it('succeeds on first attempt with no retries', async () => {
    const inner: Phase<Ctx> = {
      name: 'inner',
      async *run(ctx) {
        ctx.attempts = (ctx.attempts ?? 0) + 1;
        yield { type: 'phase', phase: 'inner' };
      },
    };
    const wrapped = withRetry(inner, { baseDelayMs: 1 });

    const ctx = makeCtx();
    const events: PipelineEvent[] = [];
    for await (const ev of wrapped.run(ctx)) events.push(ev);

    expect(ctx.attempts).toBe(1);
    const attempts = events.filter(
      (e) => e.type === 'data' && e.key === 'inner.attempt',
    );
    expect(attempts).toHaveLength(1);
  });

  it('retries on thrown error and eventually succeeds', async () => {
    let n = 0;
    const inner: Phase<Ctx> = {
      name: 'flaky',
      async *run(ctx) {
        ctx.attempts = (ctx.attempts ?? 0) + 1;
        n++;
        if (n < 3) throw new Error(`fail ${n}`);
        yield { type: 'phase', phase: 'flaky' };
      },
    };
    const wrapped = withRetry(inner, { maxAttempts: 5, baseDelayMs: 1 });

    const ctx = makeCtx();
    for await (const _ of wrapped.run(ctx)) {
      // drain
    }

    expect(ctx.attempts).toBe(3);
    expect(ctx.stop).toBeUndefined();
  });

  it('retries on ctx.stop and eventually succeeds', async () => {
    let n = 0;
    const inner: Phase<Ctx> = {
      name: 'flaky',
      async *run(ctx) {
        ctx.attempts = (ctx.attempts ?? 0) + 1;
        n++;
        if (n < 2) {
          ctx.stop = { reason: `attempt ${n} failed` };
          yield { type: 'phase', phase: 'flaky', detail: 'failed' };
          return;
        }
        yield { type: 'phase', phase: 'flaky', detail: 'ok' };
      },
    };
    const wrapped = withRetry(inner, { maxAttempts: 3, baseDelayMs: 1 });

    const ctx = makeCtx();
    for await (const _ of wrapped.run(ctx)) {
      // drain
    }

    expect(ctx.attempts).toBe(2);
    expect(ctx.stop).toBeUndefined();
  });

  it('exhausts attempts and rethrows the last error', async () => {
    const inner: Phase<Ctx> = {
      name: 'doomed',
      async *run(ctx) {
        ctx.attempts = (ctx.attempts ?? 0) + 1;
        throw new Error(`fail ${ctx.attempts}`);
        yield { type: 'phase', phase: 'doomed' };
      },
    };
    const wrapped = withRetry(inner, { maxAttempts: 3, baseDelayMs: 1 });

    const ctx = makeCtx();
    const consume = async () => {
      for await (const _ of wrapped.run(ctx)) {
        // drain
      }
    };

    await expect(consume()).rejects.toThrow('fail 3');
    expect(ctx.attempts).toBe(3);
  });

  it('exhausts attempts and leaves ctx.stop set when the inner used ctx.stop', async () => {
    const inner: Phase<Ctx> = {
      name: 'doomed',
      async *run(ctx) {
        ctx.attempts = (ctx.attempts ?? 0) + 1;
        ctx.stop = { reason: `attempt ${ctx.attempts} failed` };
        yield { type: 'phase', phase: 'doomed' };
      },
    };
    const wrapped = withRetry(inner, { maxAttempts: 3, baseDelayMs: 1 });

    const ctx = makeCtx();
    for await (const _ of wrapped.run(ctx)) {
      // drain
    }

    expect(ctx.attempts).toBe(3);
    expect(ctx.stop).toEqual({ reason: 'attempt 3 failed' });
  });

  it('invokes onRetry between attempts but not before the first', async () => {
    const onRetry = vi.fn();
    let n = 0;
    const inner: Phase<Ctx> = {
      name: 'flaky',
      async *run(ctx) {
        n++;
        if (n < 3) throw new Error('boom');
        yield { type: 'phase', phase: 'flaky' };
      },
    };
    const wrapped = withRetry(inner, { maxAttempts: 5, baseDelayMs: 1, onRetry });

    const ctx = makeCtx();
    for await (const _ of wrapped.run(ctx)) {
      // drain
    }

    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenNthCalledWith(1, ctx, 1, expect.any(Error));
    expect(onRetry).toHaveBeenNthCalledWith(2, ctx, 2, expect.any(Error));
  });

  it('invokes resetState between attempts', async () => {
    const resetState = vi.fn((ctx: Ctx) => {
      ctx.log = [];
    });

    let n = 0;
    const inner: Phase<Ctx> = {
      name: 'flaky',
      async *run(ctx) {
        ctx.log?.push(`attempt-${++n}`);
        if (n < 2) throw new Error('boom');
        yield { type: 'phase', phase: 'flaky' };
      },
    };
    const wrapped = withRetry(inner, { maxAttempts: 3, baseDelayMs: 1, resetState });

    const ctx = makeCtx();
    for await (const _ of wrapped.run(ctx)) {
      // drain
    }

    expect(resetState).toHaveBeenCalledTimes(1);
    expect(ctx.log).toEqual(['attempt-2']);
  });

  it('fails on predicate-only exhaustion without writing a success checkpoint', async () => {
    let attempts = 0;
    const events: unknown[] = [];
    const wrapped = withRetry<Ctx>({
      name: 'unverified', checkpointKey: 'verified',
      async *run() { attempts++; },
    }, { maxAttempts: 2, baseDelayMs: 0, isFailure: () => true });
    await expect(async () => {
      for await (const event of runPipeline([wrapped], makeCtx())) events.push(event);
    }).rejects.toThrow('max attempts (2) reached');
    expect(attempts).toBe(2);
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'phase_complete' }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'done' }));
  });

  it('isFailure can mark ctx.stop as success', async () => {
    const inner: Phase<Ctx> = {
      name: 'cancel-aware',
      async *run(ctx) {
        ctx.stop = { reason: 'user-cancelled' };
        yield { type: 'phase', phase: 'cancel-aware' };
      },
    };
    const wrapped = withRetry(inner, {
      maxAttempts: 3,
      baseDelayMs: 1,
      isFailure: (ctx) => ctx.stop?.reason !== 'user-cancelled',
    });

    const ctx = makeCtx();
    for await (const _ of wrapped.run(ctx)) {
      // drain
    }

    expect(ctx.stop).toEqual({ reason: 'user-cancelled' });
  });

  it('preserves phase name on the wrapper', () => {
    const inner: Phase<Ctx> = {
      name: 'original',
      async *run() {
        yield { type: 'phase', phase: 'original' };
      },
    };
    const wrapped = withRetry(inner);
    expect(wrapped.name).toBe('original');
  });

  it('applies exponential backoff between attempts', async () => {
    let n = 0;
    const inner: Phase<Ctx> = {
      name: 'flaky',
      async *run() {
        n++;
        if (n < 3) throw new Error('boom');
        yield { type: 'phase', phase: 'flaky' };
      },
    };
    const wrapped = withRetry(inner, { maxAttempts: 5, baseDelayMs: 20 });

    const ctx = makeCtx();
    const start = Date.now();
    for await (const _ of wrapped.run(ctx)) {
      // drain
    }
    const elapsed = Date.now() - start;

    // After 2 retries: ~20ms + ~40ms = ~60ms minimum.
    expect(elapsed).toBeGreaterThanOrEqual(50);
    expect(n).toBe(3);
  });

  it('preserves checkpoint metadata so resumed pipelines skip the wrapper', async () => {
    let runs = 0;
    const inner: Phase<Ctx> = {
      name: 'durable',
      checkpointKey: 'durable-done',
      async *run() {
        runs++;
      },
    };
    const wrapped = withRetry(inner, { baseDelayMs: 0 });

    for await (const _ of runPipeline([wrapped], makeCtx())) {
      // drain
    }
    for await (const _ of runPipeline([wrapped], makeCtx(), {
      resume: { completedKeys: new Set(['durable-done']) },
    })) {
      // drain
    }

    expect(wrapped.checkpointKey).toBe('durable-done');
    expect(runs).toBe(1);
  });

  it('tracks and rethrows undefined', async () => {
    let attempts = 0;
    const inner: Phase<Ctx> = {
      name: 'undefined-thrower',
      async *run() {
        attempts++;
        throw undefined;
      },
    };
    const wrapped = withRetry(inner, { maxAttempts: 2, baseDelayMs: 0 });

    let caught = false;
    let value: unknown = Symbol('not thrown');
    try {
      for await (const _ of wrapped.run(makeCtx())) {
        // drain
      }
    } catch (error) {
      caught = true;
      value = error;
    }

    expect(caught).toBe(true);
    expect(value).toBeUndefined();
    expect(attempts).toBe(2);
  });

  it.each([
    [{ maxAttempts: 0 }, 'maxAttempts'],
    [{ maxAttempts: 1.5 }, 'maxAttempts'],
    [{ maxAttempts: Number.MAX_SAFE_INTEGER + 1 }, 'maxAttempts'],
    [{ baseDelayMs: -1 }, 'baseDelayMs'],
    [{ baseDelayMs: Number.NaN }, 'baseDelayMs'],
    [{ baseDelayMs: Number.POSITIVE_INFINITY }, 'baseDelayMs'],
  ] as const)('rejects invalid retry options %o', (options, field) => {
    const inner: Phase<Ctx> = {
      name: 'inner',
      async *run() {},
    };
    expect(() => withRetry(inner, options)).toThrow(field);
  });

  it('checks cancellation before attempts and after retry callbacks', async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error('already cancelled'));
    let runs = 0;
    const inner: Phase<Ctx> = {
      name: 'flaky',
      async *run() {
        runs++;
        throw new Error('retry me');
      },
    };

    const preCtx = makeCtx();
    preCtx.signal = preAborted.signal;
    await expect(async () => {
      for await (const _ of withRetry(inner).run(preCtx)) {
        // drain
      }
    }).rejects.toThrow('already cancelled');
    expect(runs).toBe(0);

    const beforeAttempt = new AbortController();
    const attemptCtx = makeCtx();
    attemptCtx.signal = beforeAttempt.signal;
    const iterator = withRetry(inner).run(attemptCtx);
    expect((await iterator.next()).done).toBe(false);
    beforeAttempt.abort(new Error('cancel before attempt'));
    await expect(iterator.next()).rejects.toThrow('cancel before attempt');
    expect(runs).toBe(0);

    const duringRetry = new AbortController();
    const retryCtx = makeCtx();
    retryCtx.signal = duringRetry.signal;
    const resetState = vi.fn();
    const wrapped = withRetry(inner, {
      maxAttempts: 3,
      baseDelayMs: 0,
      onRetry: () => duringRetry.abort(new Error('callback cancelled')),
      resetState,
    });
    await expect(async () => {
      for await (const _ of wrapped.run(retryCtx)) {
        // drain
      }
    }).rejects.toThrow('callback cancelled');
    expect(runs).toBe(1);
    expect(resetState).not.toHaveBeenCalled();
  });

  it('clears prior ctx.stop before each inner run', async () => {
    let n = 0;
    const inner: Phase<Ctx> = {
      name: 'flaky',
      async *run(ctx) {
        n++;
        // First two attempts, observe stop is undefined; set it; fail.
        expect(ctx.stop).toBeUndefined();
        if (n < 3) {
          ctx.stop = { reason: `attempt ${n}` };
          yield { type: 'phase', phase: 'flaky' };
          return;
        }
        yield { type: 'phase', phase: 'flaky' };
      },
    };
    const wrapped = withRetry(inner, { maxAttempts: 5, baseDelayMs: 1 });

    const ctx = makeCtx();
    for await (const _ of wrapped.run(ctx)) {
      // drain
    }

    expect(n).toBe(3);
    expect(ctx.stop).toBeUndefined();
  });
});
