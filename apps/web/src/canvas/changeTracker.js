import { BULK_CLEAR_THRESHOLD } from '@designround/shared';
import { toGraph } from './toGraph.js';

function getElementLabel(el, boundTextByContainer) {
  if (el.type === 'text') {
    return (el.text ?? el.rawText ?? '').trim();
  }
  return boundTextByContainer.get(el.id) ?? '';
}

function buildBoundTextMap(elements) {
  const map = new Map();
  for (const el of elements) {
    if (el && !el.isDeleted && el.type === 'text' && el.containerId) {
      const text = (el.text ?? el.rawText ?? '').trim();
      if (text) {
        const prev = map.get(el.containerId);
        map.set(el.containerId, prev ? `${prev} ${text}` : text);
      }
    }
  }
  return map;
}

/**
 * Computes net diff between two Graph objects.
 */
export function computeGraphDiff(prevGraph, nextGraph) {
  const prevNodes = new Map(prevGraph.nodes.map((n) => [n.id, n]));
  const nextNodes = new Map(nextGraph.nodes.map((n) => [n.id, n]));
  const prevEdges = new Map(prevGraph.edges.map((e) => [e.id, e]));
  const nextEdges = new Map(nextGraph.edges.map((e) => [e.id, e]));

  const added = [];
  const removed = [];
  const updated = [];

  for (const [id, node] of nextNodes) {
    const prev = prevNodes.get(id);
    if (!prev) {
      added.push(id);
    } else if (prev.label !== node.label || prev.kind !== node.kind) {
      updated.push(id);
    }
  }
  for (const id of prevNodes.keys()) {
    if (!nextNodes.has(id)) removed.push(id);
  }

  for (const [id, edge] of nextEdges) {
    const prev = prevEdges.get(id);
    if (!prev) {
      added.push(id);
    } else if (prev.from !== edge.from || prev.to !== edge.to || prev.label !== edge.label) {
      updated.push(id);
    }
  }
  for (const id of prevEdges.keys()) {
    if (!nextEdges.has(id)) removed.push(id);
  }

  const prevNotes = new Set(prevGraph.notes);
  const nextNotes = new Set(nextGraph.notes);
  for (const note of nextNotes) {
    if (!prevNotes.has(note)) added.push(`note:${note}`);
  }
  for (const note of prevNotes) {
    if (!nextNotes.has(note)) removed.push(`note:${note}`);
  }

  return { added, removed, updated };
}

export function isNetDiffEmpty(netDiff) {
  return netDiff.added.length === 0 && netDiff.removed.length === 0 && netDiff.updated.length === 0;
}

/**
 * Tracks Excalidraw element changes without classifying them on the client,
 * detects Undo (Ctrl+Z) via version regression or isDeleted flipping,
 * and builds debounced DiagramCommit payloads with bulk-clear detection.
 */
export function createChangeTracker() {
  const elementMap = new Map(); // elementId -> { version, firstSeenAt, label, kind, isDeleted }
  const appendOnlyLog = [];
  let committedGraph = { nodes: [], edges: [], notes: [] };
  let latestGraph = { nodes: [], edges: [], notes: [] };
  let pendingArchivedAttempt = undefined;
  let lastVersionSignature = '';

  function computeVersionSignature(elements) {
    let sig = `${elements.length}:`;
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i];
      if (!el || !el.id) continue;
      sig += `${el.id}@${el.version ?? 1}:${el.isDeleted ? 1 : 0};`;
    }
    return sig;
  }

  function processElements(elements = [], t = Date.now(), speechNearby = false) {
    const signature = computeVersionSignature(elements);
    if (signature === lastVersionSignature) {
      return { newOps: [], graph: latestGraph, skipped: true };
    }
    lastVersionSignature = signature;

    const boundTextMap = buildBoundTextMap(elements);
    const seenIds = new Set();
    const newOps = [];

    const activeBeforeCount = [...elementMap.values()].filter((e) => !e.isDeleted).length;
    let removedInStep = 0;

    for (const el of elements) {
      if (!el || !el.id) continue;
      // Bound text elements are reflected as labels on their container shapes/arrows
      if (el.type === 'text' && el.containerId) continue;

      seenIds.add(el.id);
      const version = el.version ?? 1;
      const label = getElementLabel(el, boundTextMap);
      const prev = elementMap.get(el.id);

      if (!prev) {
        if (el.isDeleted) continue;
        elementMap.set(el.id, {
          version,
          firstSeenAt: t,
          label,
          kind: el.type,
          isDeleted: false,
        });
        newOps.push({
          op: 'add',
          elementId: el.id,
          kind: el.type,
          label,
          t,
          speechNearby,
        });
        continue;
      }

      // Detect removal via isDeleted flipping true
      if (!prev.isDeleted && el.isDeleted) {
        removedInStep += 1;
        const lifetimeMs = Math.max(0, t - prev.firstSeenAt);
        prev.isDeleted = true;
        prev.version = version;
        newOps.push({
          op: 'remove',
          elementId: el.id,
          kind: el.type,
          label: prev.label || label,
          t,
          lifetimeMs,
          speechNearby,
        });
        continue;
      }

      // Detect Redo (isDeleted flipping back to false)
      if (prev.isDeleted && !el.isDeleted) {
        prev.isDeleted = false;
        prev.firstSeenAt = t;
        prev.version = version;
        prev.label = label;
        newOps.push({
          op: 'add',
          elementId: el.id,
          kind: el.type,
          label,
          t,
          speechNearby,
        });
        continue;
      }

      // Ignore already-deleted elements
      if (prev.isDeleted && el.isDeleted) continue;

      // Detect Undo (Ctrl+Z) via version regression
      if (version < prev.version) {
        removedInStep += 1;
        const lifetimeMs = Math.max(0, t - prev.firstSeenAt);
        prev.version = version;
        prev.label = label;
        newOps.push({
          op: 'remove',
          elementId: el.id,
          kind: el.type,
          label: prev.label || label,
          t,
          lifetimeMs,
          speechNearby,
        });
        continue;
      }

      // Regular update (version bump or label change from bound text edit)
      if (version > prev.version || label !== prev.label) {
        prev.version = version;
        prev.label = label;
        prev.kind = el.type;
        newOps.push({
          op: 'update',
          elementId: el.id,
          kind: el.type,
          label,
          t,
          speechNearby,
        });
      }
    }

    // Detect elements omitted from the array completely
    for (const [id, prev] of elementMap.entries()) {
      if (!seenIds.has(id) && !prev.isDeleted) {
        removedInStep += 1;
        const lifetimeMs = Math.max(0, t - prev.firstSeenAt);
        prev.isDeleted = true;
        newOps.push({
          op: 'remove',
          elementId: id,
          kind: prev.kind,
          label: prev.label,
          t,
          lifetimeMs,
          speechNearby,
        });
      }
    }

    latestGraph = toGraph(elements);

    // Bulk clear detection (> 60% of previously active elements removed at once)
    if (
      activeBeforeCount > 0 &&
      removedInStep / activeBeforeCount > BULK_CLEAR_THRESHOLD &&
      !pendingArchivedAttempt
    ) {
      pendingArchivedAttempt = structuredClone(committedGraph);
    }

    appendOnlyLog.push(...newOps);
    return { newOps, graph: latestGraph };
  }

  /**
   * Builds a DiagramCommit if netDiff is non-empty, otherwise returns null.
   */
  function buildCommit(t = Date.now()) {
    const netDiff = computeGraphDiff(committedGraph, latestGraph);
    if (isNetDiffEmpty(netDiff)) {
      return null;
    }

    const prevCount =
      committedGraph.nodes.length + committedGraph.edges.length + committedGraph.notes.length;
    if (
      !pendingArchivedAttempt &&
      prevCount > 0 &&
      netDiff.removed.length / prevCount > BULK_CLEAR_THRESHOLD
    ) {
      pendingArchivedAttempt = structuredClone(committedGraph);
    }

    const commit = {
      type: 'diagram_commit',
      t,
      graph: structuredClone(latestGraph),
      netDiff,
      revisions: [],
      ...(pendingArchivedAttempt ? { archivedAttempt: pendingArchivedAttempt } : {}),
    };

    committedGraph = structuredClone(latestGraph);
    pendingArchivedAttempt = undefined;
    return commit;
  }

  return {
    processElements,
    buildCommit,
    getLog: () => appendOnlyLog,
    getCommittedGraph: () => committedGraph,
    getLatestGraph: () => latestGraph,
    getElementMap: () => elementMap,
  };
}
