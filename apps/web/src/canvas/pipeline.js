import { DEBOUNCE_COMMIT_MS } from '@designround/shared';
import { createChangeTracker } from './changeTracker.js';
import { createDwellTracker } from './dwellTracker.js';
import { createSyncedClock } from './clock.js';

function isExcalidrawTextEditing() {
  if (typeof document === 'undefined') return false;
  if (document.querySelector('.excalidraw-wysiwyg')) return true;
  const el = document.activeElement;
  if (!el) return false;
  if (el.closest?.('.excalidraw-wysiwyg')) return true;
  return el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || Boolean(el.isContentEditable);
}

/**
 * Coordinates Excalidraw onChange & onPointerUpdate with debounced commits,
 * ChangeOp batching, CursorDwell tracking, and Socket.IO transport.
 */
export function createCanvasPipeline({
  socket = null,
  debounceMs = DEBOUNCE_COMMIT_MS,
  onUpdate = () => {},
} = {}) {
  const clock = createSyncedClock();
  const changeTracker = createChangeTracker();
  const dwellTracker = createDwellTracker({ isTextEditing: isExcalidrawTextEditing });

  let pendingOpsBatch = [];
  let debounceTimer = null;
  let detachClock = () => {};
  let lastCommit = null;
  let currentElements = [];
  let lastDrawT = null;
  let lastTypingEmitT = 0;

  if (socket) {
    detachClock = clock.attachSocket(socket);
  }

  function flushOpsBatch() {
    if (pendingOpsBatch.length === 0) return;
    const ops = pendingOpsBatch;
    pendingOpsBatch = [];
    if (socket?.connected) {
      socket.emit('change:batch', { ops });
    }
    onUpdate({ type: 'ops_flushed', ops });
  }

  function commitNow() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }

    flushOpsBatch();

    const t = clock.now();
    const commit = changeTracker.buildCommit(t);
    if (!commit) {
      onUpdate({ type: 'commit_skipped_empty', graph: changeTracker.getLatestGraph() });
      return null;
    }

    lastCommit = commit;
    if (socket?.connected) {
      socket.emit('diagram:commit', commit);
    }
    onUpdate({ type: 'diagram_commit', commit });
    return commit;
  }

  function scheduleDebouncedCommit() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      commitNow();
    }, debounceMs);
  }

  function notifyTyping() {
    const t = clock.now();
    lastDrawT = t;
    dwellTracker.notifyActivity(t);
    if (socket?.connected && t - lastTypingEmitT >= 400) {
      lastTypingEmitT = t;
      socket.emit('typing:status', { t });
    }
    onUpdate({ type: 'typing_activity', t });
  }

  function handleElementsChange(elements = []) {
    currentElements = elements;
    const t = clock.now();
    const { newOps, graph, skipped } = changeTracker.processElements(elements, t, false);
    if (skipped) return;

    dwellTracker.notifyActivity(t);

    if (newOps.length > 0) {
      lastDrawT = t;
      pendingOpsBatch.push(...newOps);
      scheduleDebouncedCommit();
      onUpdate({
        type: 'elements_changed',
        newOps,
        graph,
        allOps: changeTracker.getLog(),
      });
    } else {
      onUpdate({
        type: 'graph_refreshed',
        graph,
      });
    }
  }

  function handlePointerUpdate(pointerPayload) {
    const pointer = pointerPayload?.pointer;
    if (!pointer || typeof pointer.x !== 'number' || typeof pointer.y !== 'number') return;

    const t = clock.now();
    const result = dwellTracker.onPointerUpdate({
      x: pointer.x,
      y: pointer.y,
      elements: currentElements,
      t,
    });

    if (!result.sampled) return;

    if (result.emitted) {
      if (socket?.connected) {
        socket.emit('cursor:dwell', result.emitted);
      }
      onUpdate({
        type: 'cursor_dwell',
        dwell: result.emitted,
        activeDwell: result.active,
      });
    } else {
      onUpdate({
        type: 'pointer_sampled',
        activeDwell: result.active,
      });
    }
  }

  function flushNow() {
    const t = clock.now();
    const dwell = dwellTracker.flush(t);
    if (dwell && socket?.connected) {
      socket.emit('cursor:dwell', dwell);
    }
    return commitNow();
  }

  function destroy() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    detachClock();
  }

  return {
    handleElementsChange,
    handlePointerUpdate,
    notifyTyping,
    flushNow,
    destroy,
    getClockNow: () => clock.now(),
    getLastDrawT: () => lastDrawT,
    getClockOffset: () => clock.getOffset(),
    getLastCommit: () => lastCommit,
    getLatestGraph: () => changeTracker.getLatestGraph(),
    getChangeLog: () => changeTracker.getLog(),
  };
}
