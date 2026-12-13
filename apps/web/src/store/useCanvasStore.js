import { create } from 'zustand';

export const useCanvasStore = create((set) => ({
  socketConnected: false,
  apiHealth: { status: 'checking', data: null },
  debugOpen: false,
  lastDrawT: null,
  flushCanvasFn: null,

  graph: { nodes: [], edges: [], notes: [] },
  lastCommit: null,
  changeOps: [],
  dwells: [],
  activeDwell: null,

  serverState: {
    revisions: [],
    pendingProbes: [],
    abandonedNotes: [],
    archivedAttempts: [],
    scratchDiscardedCount: 0,
  },

  setSocketConnected: (connected) => set({ socketConnected: connected }),
  setApiHealth: (apiHealth) => set({ apiHealth }),
  toggleDebug: () => set((s) => ({ debugOpen: !s.debugOpen })),
  setLastDrawT: (lastDrawT) => set({ lastDrawT }),
  setFlushCanvasFn: (flushCanvasFn) => set({ flushCanvasFn }),

  setGraph: (graph) => set({ graph }),
  appendOps: (ops) =>
    set((s) => ({
      changeOps: [...s.changeOps, ...ops].slice(-100),
    })),
  setLastCommit: (lastCommit) => set({ lastCommit, graph: lastCommit.graph }),
  appendDwell: (dwell) =>
    set((s) => ({
      dwells: [...s.dwells, dwell].slice(-50),
    })),
  setActiveDwell: (activeDwell) => set({ activeDwell }),
  setServerState: (serverState) => set({ serverState }),

  resetDebug: () =>
    set({
      changeOps: [],
      dwells: [],
      lastCommit: null,
      serverState: {
        revisions: [],
        pendingProbes: [],
        abandonedNotes: [],
        archivedAttempts: [],
        scratchDiscardedCount: 0,
      },
    }),
}));
