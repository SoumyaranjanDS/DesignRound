import { describe, expect, it } from 'vitest';
import { PHASES, GraphSchema } from '@designround/shared';

describe('web workspace smoke test', () => {
  it('imports shared phases and graph schema', () => {
    expect(PHASES).toContain('high_level');
    const graph = GraphSchema.parse({ nodes: [], edges: [], notes: [] });
    expect(graph.nodes).toEqual([]);
  });
});
