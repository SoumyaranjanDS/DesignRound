import { DEICTIC_WORDS } from '@designround/shared';

const SINGLE_DEICTICS = new Set(DEICTIC_WORDS.filter((w) => !w.includes(' ')));

function normalizeWord(w = '') {
  return w.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
}

function overlapMs(aStart, aEnd, bStart, bEnd) {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

function resolveLabel(elementId, graph) {
  if (!elementId) return null;
  const node = graph?.nodes?.find((n) => n.id === elementId);
  if (node) return node.label || `${node.kind}:${node.id}`;
  const edge = graph?.edges?.find((e) => e.id === elementId);
  if (edge) return edge.label || `arrow:${edge.id}`;
  return elementId;
}

/**
 * M5 Deixis Alignment:
 * Aligns deictic words ("this", "that", "here", "there", "it", etc.) using Whisper
 * word timestamps against CursorDwell and ChangeOp events within +-windowMs (1000 ms),
 * inserting `[pointing at: X]` or `[drew: Y]` inline after the word.
 */
export function alignDeixis({
  speechSegment,
  dwells = [],
  changeOps = [],
  graph = { nodes: [], edges: [], notes: [] },
  windowMs = 1000,
}) {
  const words = speechSegment?.words || [];
  if (words.length === 0) {
    return speechSegment?.text || '';
  }

  const outTokens = [];

  for (let i = 0; i < words.length; i += 1) {
    const token = words[i];
    const clean = normalizeWord(token.w);
    const nextClean = i + 1 < words.length ? normalizeWord(words[i + 1].w) : '';
    const isOverHere = clean === 'over' && nextClean === 'here';

    if (isOverHere) {
      outTokens.push(token.w);
      outTokens.push(words[i + 1].w);
      const spanStart = token.start - windowMs;
      const spanEnd = words[i + 1].end + windowMs;
      const annotation = findBestTarget({ spanStart, spanEnd, dwells, changeOps, graph });
      if (annotation) outTokens.push(annotation);
      i += 1;
      continue;
    }

    outTokens.push(token.w);

    if (SINGLE_DEICTICS.has(clean)) {
      const spanStart = token.start - windowMs;
      const spanEnd = token.end + windowMs;
      const annotation = findBestTarget({ spanStart, spanEnd, dwells, changeOps, graph });
      if (annotation) outTokens.push(annotation);
    }
  }

  return outTokens.join(' ');
}

function findBestTarget({ spanStart, spanEnd, dwells, changeOps, graph }) {
  let bestDwell = null;
  let bestOverlap = 0;

  for (const d of dwells) {
    if (!d.elementId) continue;
    const ov = overlapMs(spanStart, spanEnd, d.startT, d.endT);
    if (ov > bestOverlap) {
      bestOverlap = ov;
      bestDwell = d;
    }
  }

  if (bestDwell) {
    const label = resolveLabel(bestDwell.elementId, graph);
    if (label) return `[pointing at: ${label}]`;
  }

  let bestOp = null;
  let bestDist = Infinity;
  const mid = (spanStart + spanEnd) / 2;

  for (const op of changeOps) {
    if (op.op === 'remove') continue;
    if (op.t >= spanStart && op.t <= spanEnd) {
      const dist = Math.abs(op.t - mid);
      if (dist < bestDist) {
        bestDist = dist;
        bestOp = op;
      }
    }
  }

  if (bestOp) {
    const label = bestOp.label || resolveLabel(bestOp.elementId, graph);
    if (label) return `[drew: ${label}]`;
  }

  return null;
}
