import { describe, expect, it } from 'vitest';
import {
  createClassifierState,
  getClassifierSnapshot,
  processChangeBatch,
  processCursorDwell,
  processDiagramCommit,
} from '../src/canvas/classifier.js';

describe('server change classifier', () => {
  it('discards scratch edits added and removed under SCRATCH_MS without speech', () => {
    const state = createClassifierState();
    const events = processChangeBatch(state, [
      { op: 'add', elementId: 'e1', kind: 'rectangle', label: 'Temp Box', t: 1000 },
      {
        op: 'remove',
        elementId: 'e1',
        kind: 'rectangle',
        label: 'Temp Box',
        t: 3500,
        lifetimeMs: 2500,
        speechNearby: false,
      },
    ]);

    const snap = getClassifierSnapshot(state, 40000);
    expect(events.some((e) => e.kind === 'scratch')).toBe(true);
    expect(snap.scratchDiscardedCount).toBe(1);
    expect(snap.revisions).toHaveLength(0);
    expect(snap.abandonedNotes).toHaveLength(0);
  });

  it('records a design revision and unseen pendingProbe when removed after SCRATCH_MS and replaced', () => {
    const state = createClassifierState();
    processChangeBatch(state, [
      { op: 'add', elementId: 'db1', kind: 'rectangle', label: 'PostgreSQL', t: 1000 },
      {
        op: 'remove',
        elementId: 'db1',
        kind: 'rectangle',
        label: 'PostgreSQL',
        t: 12000,
        lifetimeMs: 11000,
      },
      { op: 'add', elementId: 'db2', kind: 'rectangle', label: 'DynamoDB', t: 16500 },
    ]);

    const snap = getClassifierSnapshot(state, 17000);
    expect(snap.revisions).toHaveLength(1);
    expect(snap.revisions[0]).toMatchObject({
      replaced: 'PostgreSQL',
      with: 'DynamoDB',
      afterMs: 4500,
    });
    expect(snap.pendingProbes).toHaveLength(1);
    expect(snap.pendingProbes[0].seenByInterviewer).toBe(false);
    expect(snap.pendingProbes[0].source).toBe('revision');
  });

  it('treats removal with nearby speech under SCRATCH_MS as non-scratch', () => {
    const state = createClassifierState();
    processChangeBatch(state, [
      { op: 'add', elementId: 'c1', kind: 'rectangle', label: 'Memcached', t: 1000 },
      {
        op: 'remove',
        elementId: 'c1',
        kind: 'rectangle',
        label: 'Memcached',
        t: 3000,
        lifetimeMs: 2000,
        speechNearby: true,
      },
      { op: 'add', elementId: 'c2', kind: 'rectangle', label: 'Redis', t: 5000 },
    ]);

    const snap = getClassifierSnapshot(state, 6000);
    expect(snap.scratchDiscardedCount).toBe(0);
    expect(snap.revisions[0]).toMatchObject({ replaced: 'Memcached', with: 'Redis' });
  });

  it('marks removed items as abandoned when nothing replaces them within REVISION_WINDOW_MS', () => {
    const state = createClassifierState();
    processChangeBatch(state, [
      { op: 'add', elementId: 'q1', kind: 'rectangle', label: 'RabbitMQ', t: 1000 },
      {
        op: 'remove',
        elementId: 'q1',
        kind: 'rectangle',
        label: 'RabbitMQ',
        t: 10000,
        lifetimeMs: 9000,
      },
    ]);

    const snap = getClassifierSnapshot(state, 45000);
    expect(snap.revisions).toHaveLength(0);
    expect(snap.abandonedNotes).toHaveLength(1);
    expect(snap.abandonedNotes[0].label).toBe('RabbitMQ');
  });

  it('merges relabel updates as refinements without creating revisions or probes', () => {
    const state = createClassifierState();
    processChangeBatch(state, [
      { op: 'add', elementId: 'n1', kind: 'rectangle', label: 'API', t: 1000 },
      { op: 'update', elementId: 'n1', kind: 'rectangle', label: 'API Gateway', t: 2500 },
    ]);

    const snap = getClassifierSnapshot(state, 5000);
    expect(snap.revisions).toHaveLength(0);
    expect(snap.pendingProbes).toHaveLength(0);
    expect(state.elements.get('n1').label).toBe('API Gateway');
  });

  it('detects A -> B -> A back-and-forth hesitation and raises a trade-off probe', () => {
    const state = createClassifierState();
    processChangeBatch(state, [
      { op: 'add', elementId: 'a1', kind: 'rectangle', label: 'SQL', t: 1000 },
      { op: 'remove', elementId: 'a1', kind: 'rectangle', label: 'SQL', t: 8000, lifetimeMs: 7000 },
      { op: 'add', elementId: 'b1', kind: 'rectangle', label: 'NoSQL', t: 10000 },
      {
        op: 'remove',
        elementId: 'b1',
        kind: 'rectangle',
        label: 'NoSQL',
        t: 17000,
        lifetimeMs: 7000,
      },
      { op: 'add', elementId: 'a2', kind: 'rectangle', label: 'SQL', t: 19000 },
    ]);

    const snap = getClassifierSnapshot(state, 20000);
    expect(snap.revisions).toHaveLength(2);
    expect(snap.pendingProbes.some((p) => p.source === 'hesitation')).toBe(true);
  });

  it('archives bulk clears and resets pending removals', () => {
    const state = createClassifierState();
    const prevGraph = {
      nodes: [
        { id: 'n1', kind: 'rectangle', label: 'API' },
        { id: 'n2', kind: 'rectangle', label: 'DB' },
      ],
      edges: [{ id: 'e1', from: 'n1', to: 'n2' }],
      notes: [],
    };

    processDiagramCommit(state, {
      type: 'diagram_commit',
      t: 25000,
      graph: { nodes: [], edges: [], notes: [] },
      netDiff: { added: [], removed: ['n1', 'n2', 'e1'], updated: [] },
      revisions: [],
      archivedAttempt: prevGraph,
    });

    const snap = getClassifierSnapshot(state, 26000);
    expect(snap.archivedAttempts).toHaveLength(1);
    expect(snap.archivedAttempts[0].graph.nodes).toHaveLength(2);
    expect(snap.pendingProbes.some((p) => p.source === 'bulk_clear')).toBe(true);
  });

  it('raises a hesitation probe on cursor dwell >= 8s without speech', () => {
    const state = createClassifierState();
    processDiagramCommit(state, {
      type: 'diagram_commit',
      t: 1000,
      graph: {
        nodes: [{ id: 'cache1', kind: 'rectangle', label: 'Redis Cache' }],
        edges: [],
        notes: [],
      },
      netDiff: { added: ['cache1'], removed: [], updated: [] },
      revisions: [],
    });

    const res = processCursorDwell(
      state,
      { type: 'cursor_dwell', elementId: 'cache1', x: 120, y: 80, startT: 2000, endT: 10500 },
      false
    );
    expect(res.hesitation).toBe(true);
    expect(state.pendingProbes.some((p) => p.source === 'cursor_hesitation')).toBe(true);
  });
});
