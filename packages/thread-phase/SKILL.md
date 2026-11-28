---
name: thread-phase
description: Build or maintain typed agent pipelines with thread-phase: phases, bounded fanout, retries, cancellation, checkpoint resume, JobRunner persistence, agent adapters, conversation Thread and external memory. Use for multi-agent workflows and repeatable cron, webhook or CLI automations.
---

# thread-phase — current 6.x guidance

Read `AGENTS.md` beside this skill when available. In the source repository it is the canonical consumer guide; for an installed external skill use the public declarations and [current guide](https://github.com/autonome-research/thread-phase/blob/master/AGENTS.md). For library implementation work read `CONTRIBUTING.md`. Do not copy historical v1/v3 signatures.

## Choose the smallest solution

- Ordinary single operation: plain TypeScript or the model/service SDK.
- Simple automation: `oneShot`, `schedule`, `hook` from core.
- Typed multi-step composition: `Phase<TCtx>[]` and `runPipeline`.
- Durable standalone jobs: explicitly wire `JobRunner` + `JobStore`.
- An existing outer workflow runtime owns durability: embed phases, do not add another owner.
- CLI `run` and `serve` do not enable persistent job storage automatically.

## Current imports

```ts
import {
  PipelineCache, JobRunner, SqliteJobStore, runPipeline, requireCtx,
  runAgentWithTools, ToolRegistry, parseJSONStrict,
  type Phase, type BasePipelineContext,
} from '@autonome-research/thread-phase';
import { match, whileCondition, withRetry, parallelPhases, boundedFanout, boundedFanoutOf, subPipeline }
  from '@autonome-research/thread-phase/patterns';
import { createThread, withThread, withMemory, createEventBus, createAgentEventPersistenceBridge }
  from '@autonome-research/thread-phase/agents';
import { composeAbort, TurnAccumulator, parseStructuredFromText }
  from '@autonome-research/thread-phase/agents/authoring';
import { claudeCodeAgent, codexCliAgent, piAgent, injectResume }
  from '@autonome-research/thread-phase-agents';
import { streamToSSE } from '@autonome-research/thread-phase/session';
// Optional @typesafe-ai/sdk peer, only for structured evaluation:
import { systemOne } from '@autonome-research/thread-phase/typesafe';
```

## Non-negotiable contracts

- `Phase.run` is `async *run(ctx)` with **one** argument. Results are ctx mutations; events are yielded. Supply cache; use `requireCtx` for prerequisites and fresh context per invocation.
- `await runner.create(...)`; JobStore methods are asynchronous. Wire process shutdown to cancellation, await the run, remove handlers and close storage.
- `AgentRun.result` resolves on failure. Check `finishReason` and validation before accepting output. `verifyResult` failures in the raw runner return an error result, not a rejected promise.
- Pass `ctx.signal` to owned work. Cancellation is cooperative and cannot reverse effects. Retrying whole phases can repeat side effects; make idempotency explicit.
- Resume restores checkpoint positions only, not state or artifacts; nested checkpoint keys are not automatically forwarded. Restore state before skipping work.
- `parallelPhases` shares context; keep writes disjoint. Closing its iterator cancels/awaits branches; uncooperative branches can delay close.
- Agent event streams are single-consumer. Consume concurrently with result when possible. Queues/history are not globally bounded.
- For durable agent logs, use a persistence bridge with failure handling and a `JobRunOptions.drains` callback to close it. The older pipe helper is best-effort.
- Prompted JSON schemas need an explicit `validate` callback. Never confuse typed output, tool invocation, or a passing command with proven task correctness.
- Pi resumption uses session-file tokens/SessionManager. Cross-adapter Thread renderers are lossy. External memory is a host-supplied provider, not bundled storage.
- HTTP hooks are loopback helpers, not authenticated/bounded public webhook servers. Validate input and secure external exposure separately.
- Node >=22.5; use `--experimental-sqlite` on 22.5–22.12. Pi SDK requires >=22.19 and a compatible peer version. SQLite calls block synchronously internally.
- TypeSafe is structured evaluation, not an AgentAdapter. Keep credentials host-side and out of requests, ctx, events and fixtures. Do not use paid model calls without authorization.

## Validation

Run `npm run typecheck`, `npm test`, and `node scripts/package-smoke.mjs` in the monorepo. Include regression checks at composition boundaries: retries after tools, cancellation, early iterator close, checkpoint wrapping, and adapter continuation. Preserve published tags and immutable release evidence; verify actual npm availability separately.
