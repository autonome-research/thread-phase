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
