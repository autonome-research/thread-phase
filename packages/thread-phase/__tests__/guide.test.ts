import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('consumer guidance', () => {
  it('keeps the guide example identical to its typechecked fixture', () => {
    const guide = read('../../../AGENTS.md');
    const example = /```ts\n([\s\S]*?)```/.exec(guide)?.[1];
    expect(example).toBe(read('../test-d/guide-example.ts'));
  });

  it('keeps package-local guidance identical to the canonical source', () => {
    for (const file of ['AGENTS.md', 'SKILL.md']) {
      expect(read(`../${file}`)).toBe(read(`../../../${file}`));
    }
  });
});
