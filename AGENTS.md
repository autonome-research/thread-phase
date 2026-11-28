# thread-phase guide for coding agents

For work **on this library**, read `CONTRIBUTING.md`. For code **using it**, use this guide and the public declarations. Core, agents and CLI have locked 6.x versions; v6.2.0 adds optional TypeSafe support. Release availability is recorded in `ROADMAP.md`, not inferred from a source version number.

## Choose the smallest boundary

- A single ordinary operation: plain TypeScript or the service SDK.
- One-shot, scheduled or HTTP-triggered code: `oneShot`, `schedule`, `hook`.
- Multiple steps with typed handoff: `Phase<TCtx>[]` + `runPipeline`.
- Persistent single-node jobs: explicitly use `JobRunner` and a `JobStore`.
- An existing outer workflow runtime: use phases/agent calls inside it; do not add another durability owner.
- Distributed graphs: use an external orchestrator. This library is not a distributed scheduler or sandbox.

CLI `run`/`serve` do not automatically enable `JobRunner` persistence. Phase bodies and extensions execute trusted application code with the process's permissions.

## Imports

| Need | Package/subpath |
|---|---|
| Phase, context, cache, orchestrator, JobRunner, SqliteJobStore, tools, raw inference, helpers | `@autonome-research/thread-phase` |
| Branching, loops, retry, fanout, nested pipelines | `@autonome-research/thread-phase/patterns` |
| Triggers and runTrigger | `@autonome-research/thread-phase/triggers` |
| SSE streaming | `@autonome-research/thread-phase/session` |
| Agent protocol, event bus, Thread, memory and thread decorators | `@autonome-research/thread-phase/agents` |
| TurnAccumulator, composeAbort, event queues, structured-output parsing, subprocess supervision | `@autonome-research/thread-phase/agents/authoring` (unstable) |
| Ready agents and adapter-specific injectors/renderers | `@autonome-research/thread-phase-agents` |
| Registry, loader and runCli | `@autonome-research/thread-phase-cli` |
| systemOne evaluation phase | `@autonome-research/thread-phase/typesafe` (optional `@typesafe-ai/sdk` peer) |

Use scoped package names. Do not import removed patterns (`parallelFanout`, `streamingBoundedFanout`, `preflightConfidence`, `spotCheck`, `synthesizeWithFollowup`). Use their composition recipes instead.

## Runnable phase template

```ts
import {
  PipelineCache, JobRunner, SqliteJobStore, requireCtx,
  type BasePipelineContext, type Phase,
} from '@autonome-research/thread-phase';

interface Ctx extends BasePipelineContext {
  input?: string;
  output?: string;
}
const work: Phase<Ctx> = {
  name: 'work',
  checkpointKey: 'work-v1',
  async *run(ctx) {
    const input = requireCtx(ctx, 'input', 'work');
    ctx.signal?.throwIfAborted();
    ctx.output = input.toUpperCase();
    yield { type: 'data', key: 'output', value: ctx.output };
  },
};
const store = new SqliteJobStore(':memory:');
const runner = new JobRunner(store);
const jobId = await runner.create('example', null);
const cancel = () => { void runner.cancel(jobId, 'shutdown'); };
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
try {
  await runner.run(jobId, [work], { cache: new PipelineCache(), input: 'hello' });
} finally {
  process.removeListener('SIGINT', cancel);
  process.removeListener('SIGTERM', cancel);
  store.close();
}
```

`Phase.run` receives **one argument**, `ctx`. It mutates context for results and yields events for progress. It does not return a result object. Pass `ctx.signal` into every owned HTTP/model/tool call. Use a context factory for repeated pipeline invocations; literal context objects share mutable state.

## Execution and correctness rules

1. `AgentRun.result` resolves for errors and cancellation. Check `finishReason` before treating it as success. A resolved result or a tool invocation does not prove the requested postcondition.
2. `runAgentWithTools` verification failures return `finishReason: 'error'`; they do not reject the promise. Phase code must translate unsuccessful results into a thrown error or deliberate stop. Check `length`, `content_filter`, and `unknown` too.
3. Raw provider retries are per request before any stream chunk is consumed. They do not restart completed tool rounds or replay tools. Retrying a whole phase with `withRetry` still requires idempotent work and deliberate state reset.
4. Use `parseJSONStrict` or a real validator when malformed output must fail. `parseJSON` fallback is appropriate only when that fallback is an intentional application outcome. Prompted `outputSchema.schema` is instruction text, not automatic runtime validation; supply `validate`.
5. Keep execution evidence and validate actual files/tests/artifacts. Do not infer correctness from agent prose or `executedToolCalls` alone. ACP usage zeros mean unavailable accounting, not free execution.
6. Checkpoints skip whole phases only. Restore context, Thread, cache and artifacts yourself. No atomicity is promised between an external side effect and checkpoint persistence. Nested resume keys are not automatically forwarded into inner pipeline runs.
7. `parallelPhases` shares context; keep writes disjoint. Early iterator close aborts and awaits started branches; uncooperative work can delay closure. Cancellation never undoes completed effects.
8. `runTrigger.stop()` stops intake; await `handle.done` for outstanding work. Use per-event cancellation to stop active work. Push-trigger queues need their own bounds.

## Adapter selection and continuity

- `inferenceAgent` / `runAgentWithTools`: configured OpenAI-compatible model calls.
- `claudeCodeAgent`, `codexCliAgent`: external coding-agent binaries with their own authentication and tool suites.
- `anthropicAgent`, `codexAgent`: optional SDK peers.
- `acpAgent`, `hermesAgent`, `openClawAgent`: ACP subprocesses. Follow-up is supported; steering is not.
- `piAgent`: optional `@earendil-works/pi-coding-agent` SDK. Supports steering/follow-up. `resumeSessionFile` opens through `SessionManager`; `continueSession` selects a recent session. Keep session-file tokens for later resume.

Use `Thread` + `withThread` with the adapter's `injectResume` callback for same-adapter continuity. Cross-adapter renderers are lossy text projections, not native conversation transfer. `MemoryProvider` is an interface; implement the backend yourself. Do not store authenticated SDK clients in context or events.

## Events and persistence

Agent events are separate from pipeline events. For durable agent logs, connect a bus with `createAgentEventPersistenceBridge`, handle overflow/append failure, and register `() => bridge.close()` in `JobRunOptions.drains`. `pipeAgentEventsToJobStore` is explicitly best-effort.

Consume each `run.events` stream once, preferably concurrently with `run.result`. Adapter event queues and SSE buffers are not globally bounded; the bounded persistence bridge does not bound them. Subscriber callbacks are observers, not sequencing barriers. Filter sensitive/high-volume payloads before persistence.

## Operational boundaries

Core requires Node >=22.5; Node 22.5–22.12 needs `--experimental-sqlite`. The Pi SDK needs Node >=22.19 and its own supported peer version. SQLite uses synchronous I/O internally. Test custom JobStore ownership, heartbeat and terminal-transition behavior before production; timeout does not cancel backend I/O.

HTTP hooks bind loopback and accept untrusted JSON. Supply `validate`; secure and bound any external exposure separately. Do not assume authentication, body-size limits, queue bounds, secret redaction or public-network hardening.

TypeSafe returns decisions, not text generation. Use the optional SDK with server-side `TYPESAFE_API_KEY`, explicit state selection, `ctx.signal`, and a code-owned uncertainty policy. No secret belongs in chat, source, model state, logs or fixtures.

## Checks

Run `npm run typecheck`, `npm test`, and `node scripts/package-smoke.mjs` from the monorepo root. Tests use mocks/stubs; paid model smoke tests require explicit authorization. See `STABILITY.md`, `EXTENDING.md`, and package READMEs for full contracts.
