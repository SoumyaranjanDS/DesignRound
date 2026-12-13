import {
  DWELL_HESITATION_MS,
  HESITATION_PROBE_COOLDOWN_MS,
  REVISION_WINDOW_MS,
  SCRATCH_MS,
} from '@designround/shared';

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
    lastHesitationProbeT: null,
  };
}

function addPendingProbe(state, text, source, t, { elements = [], topic = null } = {}) {
  const alreadyExists = state.pendingProbes.some((p) => p.text === text && p.source === source);
  if (!alreadyExists) {
    state.pendingProbes.push({
      text,
      source,
      elements: elements.filter(Boolean),
      topic,
      seenByInterviewer: false,
      t,
    });
  }
}

function normProbeToken(str = '') {
  return String(str)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const EXPLANATION_CUES =
  /\b(because|since|so that|for fast|faster|scale|latency|throughput|read|write|tradeoff|trade-off|evict|shard|replica|instead|switched|replaced|handles)\b/i;

/**
 * Expires or resolves pending probes when:
 * 1) older than ~3 minutes (`maxAgeMs = 180_000`)
 * 2) topic/phase moved away from where the probe originated
 * 3) candidate already explained the referenced components out loud in recent speech
 */
export function pruneAndResolvePendingProbes(
  sessionState,
  { candidateText = '', activeThread = null, nowMs = Date.now(), maxAgeMs = 180_000 } = {}
) {
  const probes = sessionState?.pendingProbes;
  if (!Array.isArray(probes) || probes.length === 0) return [];

  const normSpeech = normProbeToken(candidateText);
  const resolved = [];

  for (const probe of probes) {
    if (probe.seenByInterviewer) continue;

    if (typeof probe.t === 'number' && nowMs - probe.t > maxAgeMs) {
      probe.seenByInterviewer = true;
      probe.resolvedReason = 'expired';
      resolved.push(probe);
      continue;
    }

    if (
      (probe.topic && activeThread && probe.topic !== activeThread) ||
      (probe.phase && sessionState.phase && probe.phase !== sessionState.phase)
    ) {
      probe.seenByInterviewer = true;
      probe.resolvedReason = 'topic_moved';
      resolved.push(probe);
      continue;
    }

    if (normSpeech && Array.isArray(probe.elements) && probe.elements.length > 0) {
      const normalizedEls = probe.elements.map((e) => normProbeToken(e)).filter(Boolean);
      const allMentioned =
        normalizedEls.length > 0 && normalizedEls.every((el) => normSpeech.includes(el));
      const oneMentionedWithReason =
        normalizedEls.some((el) => normSpeech.includes(el)) && EXPLANATION_CUES.test(candidateText);

      if (allMentioned || oneMentionedWithReason) {
        probe.seenByInterviewer = true;
        probe.resolvedReason = 'explained_aloud';
        resolved.push(probe);
      }
    }
  }

  return resolved;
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
          addPendingProbe(state, probeText, 'hesitation', op.t, {
            elements: [replacedName, withName],
          });
          events.push({ kind: 'hesitation', text: probeText });
        } else {
          const probeText = `Earlier you replaced ${replacedName} with ${withName}. What drove that change?`;
          addPendingProbe(state, probeText, 'revision', op.t, {
            elements: [replacedName, withName],
          });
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
 * Evaluates a CursorDwell segment for hesitation signals:
 * - Only queues a probe after >= 20s (`DWELL_HESITATION_MS`) of total inactivity
 *   (no active speech, recent speech, or recent canvas activity).
 * - Never interrupts directly (only pushes into `pendingProbes`).
 * - Capped at once per `HESITATION_PROBE_COOLDOWN_MS` (several minutes).
 */
export function processCursorDwell(
  state,
  dwell,
  lastSpeechTOrBool = false,
  {
    hesitationMs = DWELL_HESITATION_MS,
    speechCooldownMs = DWELL_HESITATION_MS,
    probeCooldownMs = HESITATION_PROBE_COOLDOWN_MS,
    lastActivityT = null,
    userSpeaking = false,
  } = {}
) {
  const durationMs = dwell.endT - dwell.startT;
  const recentSpeech =
    lastSpeechTOrBool === true ||
    (typeof lastSpeechTOrBool === 'number' &&
      dwell.endT - lastSpeechTOrBool >= 0 &&
      dwell.endT - lastSpeechTOrBool < speechCooldownMs);

  const effectiveCanvasActivityT = lastActivityT ?? state.lastDiagramCommitT;
  const recentCanvasActivity =
    typeof effectiveCanvasActivityT === 'number' &&
    dwell.endT - effectiveCanvasActivityT >= 0 &&
    dwell.endT - effectiveCanvasActivityT < hesitationMs;

  const probeOnCooldown =
    typeof state.lastHesitationProbeT === 'number' &&
    dwell.endT - state.lastHesitationProbeT < probeCooldownMs;

  if (
    durationMs >= hesitationMs &&
    !userSpeaking &&
    !recentSpeech &&
    !recentCanvasActivity &&
    !probeOnCooldown
  ) {
    const targetNode = dwell.elementId
      ? state.graph.nodes.find((n) => n.id === dwell.elementId)
      : null;
    const targetName = targetNode?.label || dwell.elementId || 'this part of the design';
    addPendingProbe(
      state,
      `You paused over ${targetName} for a bit. What trade-off or question is on your mind there?`,
      'cursor_hesitation',
      dwell.endT,
      { elements: targetNode?.label ? [targetNode.label] : [] }
    );
    state.lastHesitationProbeT = dwell.endT;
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
    lastHesitationProbeT: state.lastHesitationProbeT,
  };
}
