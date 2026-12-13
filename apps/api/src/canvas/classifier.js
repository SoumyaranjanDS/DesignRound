import { SCRATCH_MS, REVISION_WINDOW_MS } from '@designround/shared';

function getLabelOrId(item) {
  const label = (item.label || '').trim();
  return label || `${item.kind}:${item.elementId}`;
}

/**
 * Creates a fresh per-session server classification state.
 * Keeps thresholds configurable via options so rules can be tuned without client changes.
 */
export function createClassifierState(options = {}) {
  return {
    config: {
      scratchMs: options.scratchMs ?? SCRATCH_MS,
      revisionWindowMs: options.revisionWindowMs ?? REVISION_WINDOW_MS,
    },
    graph: { nodes: [], edges: [], notes: [] },
    elements: new Map(), // elementId -> { elementId, kind, label, addedAt, updatedAt }
    recentRemovals: [], // Array<{ elementId, kind, label, removedAt, lifetimeMs, speechNearby, resolved }>
    revisions: [], // Array<{ replaced, with, afterMs, t }>
    pendingProbes: [], // Array<{ text, source, seenByInterviewer, t }>
    abandonedNotes: [], // Array<{ elementId, label, t }>
    archivedAttempts: [], // Array<{ graph, t }>
    replacementPairs: new Map(), // "A->B" -> count for back-and-forth detection
    scratchDiscardedCount: 0,
    lastDiagramCommitT: null,
  };
}

function addPendingProbe(state, text, source, t) {
  const alreadyExists = state.pendingProbes.some((p) => p.text === text && p.source === source);
  if (!alreadyExists) {
    state.pendingProbes.push({
      text,
      source,
      seenByInterviewer: false,
      t,
    });
  }
}

function expireOldRemovals(state, nowT) {
  const { revisionWindowMs } = state.config;
  for (const rem of state.recentRemovals) {
    if (!rem.resolved && nowT - rem.removedAt > revisionWindowMs) {
      rem.resolved = true;
      state.abandonedNotes.push({
        elementId: rem.elementId,
        label: rem.label || rem.kind,
        t: rem.removedAt,
      });
    }
  }
  state.recentRemovals = state.recentRemovals.filter(
    (rem) => !rem.resolved || nowT - rem.removedAt <= revisionWindowMs * 2
  );
}

/**
 * Classifies a batch of raw ChangeOps from the client according to Section 7 rules.
 */
export function processChangeBatch(state, ops = []) {
  const { scratchMs, revisionWindowMs } = state.config;
  const events = [];

  for (const op of ops) {
    expireOldRemovals(state, op.t);

    if (op.op === 'add') {
      state.elements.set(op.elementId, {
        elementId: op.elementId,
        kind: op.kind,
        label: op.label,
        addedAt: op.t,
        updatedAt: op.t,
      });

      // Check if this add replaces a recently removed non-scratch element
      const candidate = [...state.recentRemovals]
        .reverse()
        .find(
          (rem) =>
            !rem.resolved &&
            rem.elementId !== op.elementId &&
            op.t - rem.removedAt <= revisionWindowMs
        );

      if (candidate) {
        candidate.resolved = true;
        const replacedName = getLabelOrId(candidate);
        const withName = getLabelOrId(op);
        const afterMs = Math.max(0, Math.round(op.t - candidate.removedAt));

        const revision = {
          replaced: replacedName,
          with: withName,
          afterMs,
          t: op.t,
        };
        state.revisions.push(revision);
        events.push({ kind: 'revision', revision });

        // Track A -> B -> A back-and-forth hesitation
        const reverseKey = `${withName}->${replacedName}`;
        const forwardKey = `${replacedName}->${withName}`;
        state.replacementPairs.set(forwardKey, (state.replacementPairs.get(forwardKey) || 0) + 1);

        if (state.replacementPairs.get(reverseKey) > 0) {
          const probeText = `You switched back and forth between ${withName} and ${replacedName}. What trade-off are you weighing?`;
          addPendingProbe(state, probeText, 'hesitation', op.t);
          events.push({ kind: 'hesitation', text: probeText });
        } else {
          const probeText = `Earlier you replaced ${replacedName} with ${withName}. What drove that change?`;
          addPendingProbe(state, probeText, 'revision', op.t);
        }
      }
    } else if (op.op === 'update') {
      // Refinement: merge into current state, no event
      const existing = state.elements.get(op.elementId);
      if (existing) {
        existing.label = op.label;
        existing.kind = op.kind;
        existing.updatedAt = op.t;
      } else {
        state.elements.set(op.elementId, {
          elementId: op.elementId,
          kind: op.kind,
          label: op.label,
          addedAt: op.t,
          updatedAt: op.t,
        });
      }
    } else if (op.op === 'remove') {
      const existing = state.elements.get(op.elementId);
      const lifetimeMs =
        op.lifetimeMs ?? (existing ? Math.max(0, op.t - existing.addedAt) : scratchMs);
      const removedLabel = (op.label || existing?.label || '').trim();
      state.elements.delete(op.elementId);

      // Scratch: added then removed under SCRATCH_MS with no speech nearby -> discard
      if (lifetimeMs < scratchMs && !op.speechNearby) {
        state.scratchDiscardedCount += 1;
        events.push({ kind: 'scratch', elementId: op.elementId });
        continue;
      }

      state.recentRemovals.push({
        elementId: op.elementId,
        kind: op.kind,
        label: removedLabel,
        removedAt: op.t,
        lifetimeMs,
        speechNearby: Boolean(op.speechNearby),
        resolved: false,
      });
    }
  }

  return events;
}

/**
 * Applies a debounced DiagramCommit (including bulk clear archive).
 */
export function processDiagramCommit(state, commit) {
  expireOldRemovals(state, commit.t);

  if (commit.archivedAttempt) {
    state.archivedAttempts.push({
      graph: commit.archivedAttempt,
      t: commit.t,
    });
    // Bulk clear: reset unresolved removals for the previous attempt
    for (const rem of state.recentRemovals) {
      rem.resolved = true;
    }
    addPendingProbe(
      state,
      'You cleared most of the board and started fresh. What was missing in the earlier attempt?',
      'bulk_clear',
      commit.t
    );
  }

  state.graph = commit.graph;
  state.lastDiagramCommitT = commit.t;
}

/**
 * Evaluates a CursorDwell segment for hesitation signals (>= 8 s dwell without speech).
 */
export function processCursorDwell(state, dwell, hasRecentSpeech = false) {
  const durationMs = dwell.endT - dwell.startT;
  if (durationMs >= 8000 && !hasRecentSpeech) {
    const targetNode = dwell.elementId
      ? state.graph.nodes.find((n) => n.id === dwell.elementId)
      : null;
    const targetName = targetNode?.label || dwell.elementId || 'this part of the design';
    addPendingProbe(
      state,
      `You paused over ${targetName} for a bit. What trade-off or question is on your mind there?`,
      'cursor_hesitation',
      dwell.endT
    );
    return { hesitation: true, durationMs };
  }
  return { hesitation: false, durationMs };
}

/**
 * Finalizes any pending removals whose revision window has elapsed (or at turn/session flush)
 * and returns a serializable snapshot for the debug panel / session state.
 */
export function getClassifierSnapshot(state, nowT = null) {
  if (typeof nowT === 'number') {
    expireOldRemovals(state, nowT);
  }
  return {
    graph: state.graph,
    revisions: state.revisions,
    pendingProbes: state.pendingProbes,
    abandonedNotes: state.abandonedNotes,
    archivedAttempts: state.archivedAttempts,
    scratchDiscardedCount: state.scratchDiscardedCount,
    lastDiagramCommitT: state.lastDiagramCommitT,
  };
}
