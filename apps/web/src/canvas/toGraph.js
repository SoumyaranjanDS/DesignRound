const NODE_SHAPES = new Set(['rectangle', 'ellipse', 'diamond']);

function readText(el) {
  return (el?.text ?? el?.rawText ?? '').trim();
}

/**
 * Converts an array of Excalidraw elements into a compact Graph:
 * { nodes, edges, notes } — stripping coordinates, seeds, groups, and versions.
 * Handles frames (ignored unless explicitly named), freedraw scribbles (ignored unless
 * bound text), unlabeled shapes, and arrows bound to other arrows.
 */
export function toGraph(elements = []) {
  const active = elements.filter((el) => el && !el.isDeleted);

  const boundTextByContainer = new Map();
  for (const el of active) {
    if (el.type === 'text' && el.containerId) {
      const content = readText(el);
      if (content) {
        const prev = boundTextByContainer.get(el.containerId);
        boundTextByContainer.set(el.containerId, prev ? `${prev} ${content}` : content);
      }
    }
  }

  const nodes = [];
  const edges = [];
  const notes = [];

  for (const el of active) {
    if (el.type === 'arrow') {
      const edge = {
        id: el.id,
        from: el.startBinding?.elementId ?? null,
        to: el.endBinding?.elementId ?? null,
      };
      const label = boundTextByContainer.get(el.id);
      if (label) {
        edge.label = label;
      }
      edges.push(edge);
      continue;
    }

    if (el.type === 'text') {
      if (!el.containerId) {
        const content = readText(el);
        if (content) {
          notes.push(content);
        }
      }
      continue;
    }

    // Ignore frames and plain lines unless they carry bound text; ignore freedraw scribbles
    if (el.type === 'frame' || el.type === 'freedraw') {
      if (el.type === 'frame' && el.name?.trim()) {
        notes.push(`Frame: ${el.name.trim()}`);
      }
      continue;
    }

    const boundLabel = boundTextByContainer.get(el.id) ?? '';
    if (NODE_SHAPES.has(el.type) || boundLabel) {
      nodes.push({
        id: el.id,
        kind: el.type,
        label: boundLabel,
      });
    }
  }

  return { nodes, edges, notes };
}
