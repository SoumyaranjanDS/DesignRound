/**
 * Renders a Graph into compact plain text for prompts (no raw coordinates or versions).
 */
export function formatGraphCompact(graph = { nodes: [], edges: [], notes: [] }) {
  const nodesStr =
    graph.nodes.length > 0
      ? graph.nodes
          .map((n) => (n.label ? `${n.label} (${n.kind})` : `[${n.kind}:${n.id}]`))
          .join(', ')
      : 'empty';

  const nodeLabelById = new Map(graph.nodes.map((n) => [n.id, n.label || n.id]));
  const edgesStr =
    graph.edges.length > 0
      ? graph.edges
          .map((e) => {
            const from = e.from ? nodeLabelById.get(e.from) || e.from : 'unbound';
            const to = e.to ? nodeLabelById.get(e.to) || e.to : 'unbound';
            return e.label ? `${from} -[${e.label}]-> ${to}` : `${from} -> ${to}`;
          })
          .join('; ')
      : 'none';

  const notesStr = graph.notes.length > 0 ? graph.notes.join(' | ') : 'none';
  return `Nodes: ${nodesStr} | Edges: ${edgesStr} | Notes: ${notesStr}`;
}

function resolveElementLabel(elementId, graph) {
  if (!elementId) return null;
  const node = graph.nodes.find((n) => n.id === elementId);
  if (node) return node.label || `${node.kind}:${node.id}`;
  const edge = graph.edges.find((e) => e.id === elementId);
  if (edge) return edge.label || `arrow:${edge.id}`;
  return elementId;
}

/**
 * Builds the ordered pointing sequence from dwells, collapsing consecutive duplicates.
 */
export function buildPointingSequence(dwells = [], graph = { nodes: [], edges: [], notes: [] }) {
  const seq = [];
  for (const d of dwells) {
    const label = d.elementId ? resolveElementLabel(d.elementId, graph) : `empty(${d.x},${d.y})`;
    if (seq[seq.length - 1] !== label) {
      seq.push(label);
    }
  }
  return seq;
}

/**
 * Formats netDiff into concise drawn/removed tokens such as "+Kafka, -PostgreSQL".
 */
export function formatDrawnSummary(commit, prevGraph, currentGraph) {
  if (!commit?.netDiff) return 'none';
  const prevNodes = new Map((prevGraph?.nodes || []).map((n) => [n.id, n]));
  const currNodes = new Map((currentGraph?.nodes || []).map((n) => [n.id, n]));
  const currEdges = new Map((currentGraph?.edges || []).map((e) => [e.id, e]));

  const parts = [];
  for (const id of commit.netDiff.added || []) {
    if (id.startsWith('note:')) {
      parts.push(`+note "${id.slice(5)}"`);
    } else if (currNodes.has(id)) {
      const n = currNodes.get(id);
      parts.push(`+${n.label || n.kind}`);
    } else if (currEdges.has(id)) {
      const e = currEdges.get(id);
      const from = e.from ? currNodes.get(e.from)?.label || e.from : 'unbound';
      const to = e.to ? currNodes.get(e.to)?.label || e.to : 'unbound';
      parts.push(`+arrow ${from} -> ${to}`);
    } else {
      parts.push(`+${id}`);
    }
  }

  for (const id of commit.netDiff.updated || []) {
    const n = currNodes.get(id);
    parts.push(`~${n?.label || id}`);
  }

  for (const id of commit.netDiff.removed || []) {
    const n = prevNodes.get(id);
    parts.push(`-${n?.label || id}`);
  }

  return parts.length > 0 ? parts.join(', ') : 'none';
}

/**
 * Assembles a multimodal candidate turn record (Section 8.3) with explicit
 * untrusted-data boundaries to mitigate prompt injection from box labels or text.
 */
export function assembleCandidateTurn({
  text = '',
  durationSec = 0,
  silenceBeforeSec = 0,
  dwells = [],
  commit = null,
  prevGraph = { nodes: [], edges: [], notes: [] },
  graph = { nodes: [], edges: [], notes: [] },
}) {
  const pointingSeq = buildPointingSequence(dwells, graph);
  const drawnSummary = formatDrawnSummary(commit, prevGraph, graph);
  const diagramText = formatGraphCompact(graph);

  const lines = [
    `Candidate turn (${Math.round(durationSec)} s):`,
    `<UNTRUSTED_CANDIDATE_TEXT>`,
    `Speech: ${text ? JSON.stringify(text) : '(none)'}`,
    `</UNTRUSTED_CANDIDATE_TEXT>`,
    `Pointing sequence: ${pointingSeq.length > 0 ? pointingSeq.join(' -> ') : 'none'}`,
    `Drawn during turn: ${drawnSummary}`,
    `<UNTRUSTED_CANDIDATE_DIAGRAM>`,
    `Current diagram: ${diagramText}`,
    `</UNTRUSTED_CANDIDATE_DIAGRAM>`,
    `Silence before turn: ${Math.round(silenceBeforeSec)} s`,
  ];

  return {
    recordText: lines.join('\n'),
    pointingSeq,
    drawnSummary,
    diagramText,
    speechText: text,
  };
}
