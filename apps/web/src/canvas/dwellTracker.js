import { DWELL_CHANGE_COOLDOWN_MS, DWELL_HESITATION_MS, DWELL_MIN_MS } from '@designround/shared';

function pointToSegmentDistance(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function hitTestLinearElement(px, py, el, paddingPx) {
  const baseX = el.x ?? 0;
  const baseY = el.y ?? 0;
  const pts =
    Array.isArray(el.points) && el.points.length >= 2
      ? el.points
      : [
          [0, 0],
          [el.width ?? 0, el.height ?? 0],
        ];

  let minDist = Infinity;
  let totalLength = 0;

  for (let i = 0; i < pts.length - 1; i += 1) {
    const x1 = baseX + pts[i][0];
    const y1 = baseY + pts[i][1];
    const x2 = baseX + pts[i + 1][0];
    const y2 = baseY + pts[i + 1][1];
    totalLength += Math.hypot(x2 - x1, y2 - y1);
    const d = pointToSegmentDistance(px, py, x1, y1, x2, y2);
    if (d < minDist) minDist = d;
  }

  if (minDist > paddingPx) return null;
  // Approximate effective hit area for tie-breaking against shapes
  return Math.max(1, totalLength * paddingPx * 2);
}

function getBoundingBox(el, paddingPx = 8) {
  const rawX = el.x ?? 0;
  const rawY = el.y ?? 0;
  const rawW = el.width ?? 0;
  const rawH = el.height ?? 0;

  const minX = Math.min(rawX, rawX + rawW) - paddingPx;
  const maxX = Math.max(rawX, rawX + rawW) + paddingPx;
  const minY = Math.min(rawY, rawY + rawH) - paddingPx;
  const maxY = Math.max(rawY, rawY + rawH) + paddingPx;

  return {
    minX,
    minY,
    maxX,
    maxY,
    area: (maxX - minX) * (maxY - minY),
  };
}

/**
 * Hit-tests (x, y) against active elements:
 * - Arrows & lines use point-to-segment distance padded by 8 px.
 * - Shapes use bounding boxes padded by 8 px.
 * If multiple elements match, picks the smallest effective area (or topmost on tie).
 */
export function hitTestElements(x, y, elements = [], paddingPx = 8) {
  let winner = null;
  let winnerArea = Infinity;
  let winnerIndex = -1;

  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i];
    if (!el || el.isDeleted) continue;
    // Skip bound text and decorative frames/freedraw
    if (el.type === 'text' && el.containerId) continue;
    if (el.type === 'frame') continue;

    let hitArea = null;
    if (el.type === 'arrow' || el.type === 'line') {
      hitArea = hitTestLinearElement(x, y, el, paddingPx);
    } else {
      const box = getBoundingBox(el, paddingPx);
      if (x >= box.minX && x <= box.maxX && y >= box.minY && y <= box.maxY) {
        hitArea = box.area;
      }
    }

    if (hitArea !== null) {
      const isSmaller = hitArea < winnerArea - 0.5;
      const isTieAndTopmost = Math.abs(hitArea - winnerArea) <= 0.5 && i > winnerIndex;
      if (isSmaller || isTieAndTopmost) {
        winner = el.id;
        winnerArea = hitArea;
        winnerIndex = i;
      }
    }
  }

  return winner;
}

/**
 * Tracks cursor dwell segments sampled at ~15 Hz (66 ms).
 * Emits a CursorDwell when cursor stays on one element (or empty canvas) >= 500 ms.
 */
export function createDwellTracker(options = {}) {
  const sampleIntervalMs = options.sampleIntervalMs ?? 66;
  const minDwellMs = options.minDwellMs ?? DWELL_MIN_MS;
  const hesitationMs = options.hesitationMs ?? DWELL_HESITATION_MS;
  const activityCooldownMs = options.activityCooldownMs ?? DWELL_CHANGE_COOLDOWN_MS;
  const paddingPx = options.paddingPx ?? 8;
  const isTextEditing = options.isTextEditing ?? (() => false);

  let lastSampleT = -Infinity;
  let activeTarget = undefined; // undefined before first pointer update; null = empty canvas
  let activeStartT = 0;
  let activeX = 0;
  let activeY = 0;
  let hesitationEmittedForCurrent = false;
  let suppressedUntilT = -Infinity;

  function notifyActivity(t = Date.now()) {
    suppressedUntilT = Math.max(suppressedUntilT, t + activityCooldownMs);
    activeStartT = t;
    hesitationEmittedForCurrent = false;
  }

  function makeDwell(elementId, x, y, startT, endT) {
    return {
      type: 'cursor_dwell',
      elementId,
      x: Math.round(x),
      y: Math.round(y),
      startT,
      endT,
    };
  }

  function onPointerUpdate({ x, y, elements = [], t, force = false }) {
    if (!force && t - lastSampleT < sampleIntervalMs) {
      return { sampled: false, emitted: null, active: getActive(t) };
    }
    lastSampleT = t;

    if (isTextEditing() || t < suppressedUntilT) {
      activeTarget = hitTestElements(x, y, elements, paddingPx);
      activeStartT = t;
      activeX = x;
      activeY = y;
      hesitationEmittedForCurrent = false;
      return { sampled: true, emitted: null, active: null, suppressed: true };
    }

    const targetId = hitTestElements(x, y, elements, paddingPx);
    let emitted = null;

    if (activeTarget === undefined) {
      activeTarget = targetId;
      activeStartT = t;
      activeX = x;
      activeY = y;
      hesitationEmittedForCurrent = false;
    } else if (targetId !== activeTarget) {
      const duration = t - activeStartT;
      if (duration >= minDwellMs) {
        emitted = makeDwell(activeTarget, activeX, activeY, activeStartT, t);
      }
      activeTarget = targetId;
      activeStartT = t;
      activeX = x;
      activeY = y;
      hesitationEmittedForCurrent = false;
    } else {
      activeX = x;
      activeY = y;
      const duration = t - activeStartT;
      if (!hesitationEmittedForCurrent && duration >= hesitationMs) {
        hesitationEmittedForCurrent = true;
        emitted = makeDwell(activeTarget, activeX, activeY, activeStartT, t);
      }
    }

    return { sampled: true, emitted, active: getActive(t) };
  }

  function flush(t) {
    if (activeTarget === undefined) return null;
    const duration = t - activeStartT;
    if (duration >= minDwellMs) {
      const dwell = makeDwell(activeTarget, activeX, activeY, activeStartT, t);
      activeStartT = t;
      return dwell;
    }
    return null;
  }

  function getActive(t) {
    if (activeTarget === undefined) return null;
    const durationMs = Math.max(0, t - activeStartT);
    return {
      elementId: activeTarget,
      x: Math.round(activeX),
      y: Math.round(activeY),
      startT: activeStartT,
      durationMs,
      isDwell: durationMs >= minDwellMs,
      isHesitation: durationMs >= hesitationMs,
    };
  }

  return {
    onPointerUpdate,
    notifyActivity,
    flush,
    getActive,
  };
}
