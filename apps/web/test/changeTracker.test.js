import { describe, expect, it, vi } from 'vitest';
import { createChangeTracker } from '../src/canvas/changeTracker.js';
import { createCanvasPipeline } from '../src/canvas/pipeline.js';

describe('changeTracker & debounced pipeline', () => {
  it('logs add, update, undo version regression, isDeleted flip, and netDiff', () => {
    const tracker = createChangeTracker();

    const step1 = tracker.processElements(
      [
        { id: 'n1', type: 'rectangle', version: 1, isDeleted: false },
        { id: 't1', type: 'text', containerId: 'n1', text: 'API', version: 1, isDeleted: false },
      ],
      1000
    );
    expect(step1.newOps).toEqual([
      { op: 'add', elementId: 'n1', kind: 'rectangle', label: 'API', t: 1000, speechNearby: false },
    ]);

    const step2 = tracker.processElements(
      [
        { id: 'n1', type: 'rectangle', version: 2, isDeleted: false },
        {
          id: 't1',
          type: 'text',
          containerId: 'n1',
          text: 'API Gateway',
          version: 2,
          isDeleted: false,
        },
      ],
      2500
    );
    expect(step2.newOps[0].op).toBe('update');
    expect(step2.newOps[0].label).toBe('API Gateway');

    // Undo (version regression from 2 -> 1)
    const step3 = tracker.processElements(
      [
        { id: 'n1', type: 'rectangle', version: 1, isDeleted: false },
        { id: 't1', type: 'text', containerId: 'n1', text: 'API', version: 1, isDeleted: false },
      ],
      4000
    );
    expect(step3.newOps[0].op).toBe('remove');

    // Removal via isDeleted flipping true
    const step4 = tracker.processElements(
      [{ id: 'n1', type: 'rectangle', version: 2, isDeleted: true }],
      7000
    );
    expect(step4.newOps[0]).toMatchObject({
      op: 'remove',
      elementId: 'n1',
      lifetimeMs: 6000,
    });
  });

  it('includes archivedAttempt when > 60% of elements are removed at once', () => {
    const tracker = createChangeTracker();

    tracker.processElements(
      [
        { id: 'n1', type: 'rectangle', version: 1, isDeleted: false },
        { id: 'n2', type: 'rectangle', version: 1, isDeleted: false },
        { id: 'n3', type: 'rectangle', version: 1, isDeleted: false },
      ],
      1000
    );
    const firstCommit = tracker.buildCommit(3000);
    expect(firstCommit.netDiff.added).toEqual(['n1', 'n2', 'n3']);
    expect(firstCommit.archivedAttempt).toBeUndefined();

    // Remove all 3 (> 60%)
    tracker.processElements(
      [
        { id: 'n1', type: 'rectangle', version: 2, isDeleted: true },
        { id: 'n2', type: 'rectangle', version: 2, isDeleted: true },
        { id: 'n3', type: 'rectangle', version: 2, isDeleted: true },
      ],
      6000
    );
    const secondCommit = tracker.buildCommit(8000);
    expect(secondCommit.netDiff.removed).toEqual(['n1', 'n2', 'n3']);
    expect(secondCommit.archivedAttempt.nodes).toHaveLength(3);
  });

  it('debounces commits for 2000ms, skips empty net diffs, and supports immediate flushNow()', () => {
    vi.useFakeTimers();
    const emitted = [];
    const mockSocket = {
      connected: true,
      on: vi.fn(),
      off: vi.fn(),
      emit: (event, payload) => emitted.push({ event, payload }),
    };

    const pipeline = createCanvasPipeline({ socket: mockSocket, debounceMs: 2000 });

    // Add box, wait 1999ms -> no commit yet
    pipeline.handleElementsChange([{ id: 'b1', type: 'rectangle', version: 1, isDeleted: false }]);
    vi.advanceTimersByTime(1999);
    expect(emitted.filter((e) => e.event === 'diagram:commit')).toHaveLength(0);

    // At 2000ms -> change:batch + diagram:commit emitted
    vi.advanceTimersByTime(1);
    expect(emitted.filter((e) => e.event === 'change:batch')).toHaveLength(1);
    expect(emitted.filter((e) => e.event === 'diagram:commit')).toHaveLength(1);

    // Calling flushNow with no new diff skips commit
    const skipped = pipeline.flushNow();
    expect(skipped).toBeNull();

    // Adding another box and calling flushNow commits immediately
    pipeline.handleElementsChange([
      { id: 'b1', type: 'rectangle', version: 1, isDeleted: false },
      { id: 'b2', type: 'ellipse', version: 1, isDeleted: false },
    ]);
    const immediate = pipeline.flushNow();
    expect(immediate.netDiff.added).toEqual(['b2']);
    expect(emitted.filter((e) => e.event === 'diagram:commit')).toHaveLength(2);

    pipeline.destroy();
    vi.useRealTimers();
  });

  it('skips work on unchanged element versions', () => {
    const tracker = createChangeTracker();
    const els = [{ id: 'n1', type: 'rectangle', version: 1, isDeleted: false }];
    const first = tracker.processElements(els, 1000);
    const second = tracker.processElements(els, 1020);

    expect(first.skipped).toBeUndefined();
    expect(second.skipped).toBe(true);
    expect(second.newOps).toEqual([]);
  });
});
