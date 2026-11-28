#!/usr/bin/env node

const argv = process.argv.slice(2);
const prompt = argv.at(-1) ?? '';
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

if (prompt.includes('force-error')) {
  process.stderr.write('stub: simulated codex failure\n');
  process.exit(7);
}

if (prompt.includes('hang')) {
  process.on('SIGTERM', () => {});
  send({ type: 'thread.started', thread_id: 'thread-hang' });
  setInterval(() => {}, 1_000);
} else {
  const resumeIndex = argv.indexOf('resume');
  const threadId = resumeIndex >= 0 ? argv[resumeIndex + 1] : 'thread-new';
  send({ type: 'thread.started', thread_id: threadId });
  send({ type: 'fixture.args', argv });
  send({ type: 'turn.started' });

  if (prompt.includes('force-tool')) {
    send({
      type: 'item.started',
      item: { id: 'cmd-1', type: 'command_execution', command: 'printf hello' },
    });
    send({
      type: 'item.completed',
      item: {
        id: 'cmd-1',
        type: 'command_execution',
        command: 'printf hello',
        aggregated_output: 'hello',
        exit_code: 0,
      },
    });
  }

  if (prompt.includes('reasoning')) {
    send({ type: 'item.completed', item: { id: 'reason-1', type: 'reasoning', text: 'thinking' } });
  }

  if (prompt.includes('non-json')) {
    process.stdout.write('not json\n');
  }

  const text = prompt.includes('structured') ? '<response>{"ok":true}</response>' : 'Hello world.';
  send({ type: 'item.completed', item: { id: 'message-1', type: 'agent_message', text } });
  send({ type: 'turn.completed', usage: { input_tokens: 9, output_tokens: 3 } });
  process.exit(0);
}
