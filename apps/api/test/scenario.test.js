import { describe, expect, it } from 'vitest';
import { createChangeTracker } from '../../web/src/canvas/changeTracker.js';
import {
  createClassifierState,
  getClassifierSnapshot,
  processChangeBatch,
  processDiagramCommit,
} from '../src/canvas/classifier.js';

describe('M1 scripted draw/erase/redraw scenario', () => {
  it('produces expected diffs, scratch discard, revision, and bulk clear across client tracker + server classifier', () => {
    const tracker = createChangeTracker();
    const server = createClassifierState();

    // 1. Draw API + PostgreSQL
    const s1 = tracker.processElements(
      [
        { id: 'api', type: 'rectangle', version: 1, isDeleted: false },
        {
          id: 'api-t',
          type: 'text',
          containerId: 'api',
          text: 'API',
          version: 1,
          isDeleted: false,
        },
        { id: 'pg', type: 'rectangle', version: 1, isDeleted: false },
        {
          id: 'pg-t',
          type: 'text',
          containerId: 'pg',
          text: 'PostgreSQL',
          version: 1,
          isDeleted: false,
        },
      ],
      1000
    );
    processChangeBatch(server, s1.newOps);
    const c1 = tracker.buildCommit(3000);
    processDiagramCommit(server, c1);
    expect(c1.netDiff).toEqual({ added: ['api', 'pg'], removed: [], updated: [] });

    // 2. Quick scratch box added & erased in 2s -> discarded on server
    const s2a = tracker.processElements(
      [
        { id: 'api', type: 'rectangle', version: 1, isDeleted: false },
        {
          id: 'api-t',
          type: 'text',
          containerId: 'api',
          text: 'API',
          version: 1,
          isDeleted: false,
        },
        { id: 'pg', type: 'rectangle', version: 1, isDeleted: false },
        {
          id: 'pg-t',
          type: 'text',
          containerId: 'pg',
          text: 'PostgreSQL',
          version: 1,
          isDeleted: false,
        },
        { id: 'tmp', type: 'diamond', version: 1, isDeleted: false },
      ],
      4000
    );
    processChangeBatch(server, s2a.newOps);

    const s2b = tracker.processElements(
      [
        { id: 'api', type: 'rectangle', version: 1, isDeleted: false },
        {
          id: 'api-t',
          type: 'text',
          containerId: 'api',
          text: 'API',
          version: 1,
          isDeleted: false,
        },
        { id: 'pg', type: 'rectangle', version: 1, isDeleted: false },
        {
          id: 'pg-t',
          type: 'text',
          containerId: 'pg',
          text: 'PostgreSQL',
          version: 1,
          isDeleted: false,
        },
        { id: 'tmp', type: 'diamond', version: 2, isDeleted: true },
      ],
      6000
    );
    processChangeBatch(server, s2b.newOps);

    // 3. Erase PostgreSQL after 10s and redraw DynamoDB -> revision!
    const s3a = tracker.processElements(
      [
        { id: 'api', type: 'rectangle', version: 1, isDeleted: false },
        {
          id: 'api-t',
          type: 'text',
          containerId: 'api',
          text: 'API',
          version: 1,
          isDeleted: false,
        },
        { id: 'pg', type: 'rectangle', version: 2, isDeleted: true },
      ],
      11000
    );
    processChangeBatch(server, s3a.newOps);

    const s3b = tracker.processElements(
      [
        { id: 'api', type: 'rectangle', version: 1, isDeleted: false },
        {
          id: 'api-t',
          type: 'text',
          containerId: 'api',
          text: 'API',
          version: 1,
          isDeleted: false,
        },
        { id: 'ddb', type: 'rectangle', version: 1, isDeleted: false },
        {
          id: 'ddb-t',
          type: 'text',
          containerId: 'ddb',
          text: 'DynamoDB',
          version: 1,
          isDeleted: false,
        },
      ],
      14000
    );
    processChangeBatch(server, s3b.newOps);

    const c2 = tracker.buildCommit(16000);
    processDiagramCommit(server, c2);

    expect(c2.netDiff).toEqual({ added: ['ddb'], removed: ['pg'], updated: [] });

    const snap = getClassifierSnapshot(server, 17000);
    expect(snap.scratchDiscardedCount).toBe(1);
    expect(snap.revisions).toHaveLength(1);
    expect(snap.revisions[0]).toMatchObject({
      replaced: 'PostgreSQL',
      with: 'DynamoDB',
      afterMs: 3000,
    });
    expect(snap.pendingProbes[0].seenByInterviewer).toBe(false);
  });
});
