import { describe, expect, it } from 'vitest';
import {
  ChangeOpSchema,
  CursorDwellSchema,
  DiagramCommitSchema,
  GraphSchema,
  PHASES,
  PHASE_BUDGET_PCT,
  ProblemSchema,
  UserTextSchema,
} from '../src/index.js';

describe('@designround/shared schemas', () => {
  it('validates a graph with nodes, edges (including unbound), and notes', () => {
    const parsed = GraphSchema.parse({
      nodes: [{ id: 'n1', kind: 'rectangle', label: 'API Gateway' }],
      edges: [{ id: 'e1', from: 'n1', to: null, label: 'HTTP' }],
      notes: ['100M DAU'],
    });
    expect(parsed.nodes).toHaveLength(1);
    expect(parsed.edges[0].to).toBeNull();
  });

  it('validates change ops, diagram commits, dwells, and user text', () => {
    const op = ChangeOpSchema.parse({
      op: 'add',
      elementId: 'n1',
      kind: 'rectangle',
      label: 'Cache',
      t: 1200,
    });
    expect(op.op).toBe('add');

    const commit = DiagramCommitSchema.parse({
      type: 'diagram_commit',
      t: 3200,
      graph: { nodes: [], edges: [], notes: [] },
      netDiff: { added: ['n1'], removed: [], updated: [] },
      revisions: [],
    });
    expect(commit.type).toBe('diagram_commit');

    const dwell = CursorDwellSchema.parse({
      type: 'cursor_dwell',
      elementId: null,
      x: 100,
      y: 200,
      startT: 500,
      endT: 1400,
    });
    expect(dwell.elementId).toBeNull();

    const text = UserTextSchema.parse({ type: 'user_text', text: 'Let us start', t: 2000 });
    expect(text.text).toBe('Let us start');
  });

  it('has phase budgets summing to 1.0', () => {
    const total = PHASES.reduce((acc, phase) => acc + PHASE_BUDGET_PCT[phase], 0);
    expect(total).toBeCloseTo(1.0, 5);
  });

  it('validates problem schema', () => {
    const problem = ProblemSchema.parse({
      id: 'url-shortener',
      title: 'URL Shortener',
      level: 'beginner',
      prompt: 'Design a service like bit.ly.',
      coreConcepts: ['hashing', 'caching'],
      hiddenRequirements: ['custom aliases'],
      expectedScale: { writes: '100M/day' },
      expectedComponents: ['API servers', 'Cache'],
      deepDiveOptions: ['collision handling'],
      probes: ['same URL twice'],
      curveballs: ['multi-region'],
      commonMistakes: ['auto-increment IDs'],
    });
    expect(problem.id).toBe('url-shortener');
  });
});
