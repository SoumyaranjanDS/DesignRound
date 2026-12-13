import { useCanvasStore } from '../store/useCanvasStore.js';

export function DebugPanel() {
  const graph = useCanvasStore((s) => s.graph);
  const lastCommit = useCanvasStore((s) => s.lastCommit);
  const changeOps = useCanvasStore((s) => s.changeOps);
  const dwells = useCanvasStore((s) => s.dwells);
  const activeDwell = useCanvasStore((s) => s.activeDwell);
  const serverState = useCanvasStore((s) => s.serverState);

  return (
    <aside className="w-96 shrink-0 border-l border-[var(--dr-border)] bg-[var(--dr-surface)] text-[var(--dr-ink)] flex flex-col h-full overflow-hidden">
      <div className="px-4 py-3 border-b border-[var(--dr-border)] bg-[var(--dr-surface-alt)] flex items-center justify-between">
        <span className="font-display text-xs font-bold uppercase tracking-[0.14em] text-[#FF5A1F]">
          Canvas Debug
        </span>
        <span className="text-[11px] font-mono text-[var(--dr-muted)]">
          scratch discarded: {serverState.scratchDiscardedCount ?? 0}
        </span>
      </div>

      <div className="flex-1 overflow-y-auto p-4 pb-24 space-y-5 text-xs">
        <section className="space-y-2">
          <div className="flex items-center justify-between text-[var(--dr-muted)] font-semibold uppercase tracking-wider text-[11px]">
            <span>Live Graph</span>
            <span className="font-mono">
              {graph.nodes.length}N · {graph.edges.length}E · {graph.notes.length}T
            </span>
          </div>
          <pre className="rounded-lg bg-[#0F1115] text-[#F6F1E7] border border-[var(--dr-border)] p-3 font-mono text-[11px] overflow-x-auto max-h-48">
            {JSON.stringify(graph, null, 2)}
          </pre>
        </section>

        <section className="space-y-2">
          <div className="flex items-center justify-between text-[var(--dr-muted)] font-semibold uppercase tracking-wider text-[11px]">
            <span>Last Net Diff</span>
            {lastCommit?.archivedAttempt && (
              <span className="px-2 py-0.5 rounded bg-[#FF5A1F]/15 border border-[#FF5A1F]/40 text-[#FF5A1F] font-mono text-[10px]">
                bulk clear archived
              </span>
            )}
          </div>
          {lastCommit ? (
            <div className="rounded-lg bg-[var(--dr-canvas)] border border-[var(--dr-border)] p-3 font-mono text-[11px] space-y-1">
              <div className="text-emerald-700">
                + added: {lastCommit.netDiff.added.join(', ') || 'none'}
              </div>
              <div className="text-amber-700">
                ~ updated: {lastCommit.netDiff.updated.join(', ') || 'none'}
              </div>
              <div className="text-[#FF5A1F]">
                - removed: {lastCommit.netDiff.removed.join(', ') || 'none'}
              </div>
            </div>
          ) : (
            <div className="text-[#5A606D] italic">No debounced commit yet.</div>
          )}
        </section>

        <section className="space-y-2">
          <div className="text-[#5A606D] font-semibold uppercase tracking-wider text-[11px]">
            Revisions &amp; Probes ({serverState.revisions?.length ?? 0} rev /{' '}
            {serverState.pendingProbes?.length ?? 0} probes)
          </div>
          <div className="space-y-1.5">
            {(serverState.revisions || []).map((rev, idx) => (
              <div
                key={`${rev.replaced}-${rev.with}-${idx}`}
                className="rounded-md bg-[#FFF7ED] border border-[#FF5A1F]/30 px-2.5 py-1.5 font-mono text-[11px]"
              >
                <span className="text-[#FF5A1F]">{rev.replaced}</span> →{' '}
                <span className="font-semibold text-[#0F1115]">{rev.with}</span>{' '}
                <span className="text-[#5A606D]">({rev.afterMs}ms)</span>
              </div>
            ))}
            {(serverState.pendingProbes || []).map((probe, idx) => (
              <div
                key={`${probe.source}-${idx}`}
                className="rounded-md bg-[var(--dr-surface-muted)] border border-[var(--dr-border)] px-2.5 py-1.5 text-[11px]"
              >
                <span className="font-mono uppercase text-[10px] text-[#FF5A1F] mr-1.5">
                  [{probe.source}]
                </span>
                {probe.text}
              </div>
            ))}
            {serverState.revisions?.length === 0 && serverState.pendingProbes?.length === 0 && (
              <div className="text-[var(--dr-muted)] italic">No revisions or probes detected.</div>
            )}
          </div>
        </section>

        <section className="space-y-2">
          <div className="text-[#5A606D] font-semibold uppercase tracking-wider text-[11px]">
            Cursor Dwell
          </div>
          <div className="rounded-lg bg-[#FBFBF9] border border-[#E4E3DC] p-2.5 font-mono text-[11px]">
            {activeDwell ? (
              <div className="flex items-center justify-between">
                <span>
                  target:{' '}
                  <span className="font-semibold text-[#0F1115]">
                    {activeDwell.elementId ?? 'empty-canvas'}
                  </span>
                </span>
                <span className={activeDwell.isHesitation ? 'text-[#FF5A1F] font-bold' : ''}>
                  {activeDwell.durationMs}ms{activeDwell.isHesitation ? ' (HESITATION)' : ''}
                </span>
              </div>
            ) : (
              <span className="text-[#5A606D]">Move pointer over canvas...</span>
            )}
          </div>
          {dwells.length > 0 && (
            <div className="space-y-1 max-h-28 overflow-y-auto">
              {[...dwells]
                .reverse()
                .slice(0, 6)
                .map((d, i) => (
                  <div
                    key={`${d.startT}-${i}`}
                    className="flex justify-between font-mono text-[10px] text-[#5A606D] bg-[#F3F2EE] px-2 py-1 rounded"
                  >
                    <span>{d.elementId ?? 'empty'}</span>
                    <span>{Math.round(d.endT - d.startT)}ms</span>
                  </div>
                ))}
            </div>
          )}
        </section>

        <section className="space-y-2">
          <div className="text-[#5A606D] font-semibold uppercase tracking-wider text-[11px]">
            Change Log ({changeOps.length})
          </div>
          <div className="space-y-1 max-h-40 overflow-y-auto">
            {[...changeOps]
              .reverse()
              .slice(0, 15)
              .map((op, i) => (
                <div
                  key={`${op.elementId}-${op.t}-${i}`}
                  className="flex items-center justify-between gap-2 font-mono text-[10px] bg-[#FBFBF9] border border-[#E4E3DC] px-2 py-1 rounded"
                >
                  <span
                    className={
                      op.op === 'add'
                        ? 'text-emerald-700 font-semibold'
                        : op.op === 'remove'
                          ? 'text-[#FF5A1F] font-semibold'
                          : 'text-amber-700 font-semibold'
                    }
                  >
                    {op.op}
                  </span>
                  <span className="truncate flex-1 text-[#0F1115]">
                    {op.label || `${op.kind}:${op.elementId.slice(0, 6)}`}
                  </span>
                  {typeof op.lifetimeMs === 'number' && (
                    <span className="text-[#5A606D]">{op.lifetimeMs}ms</span>
                  )}
                </div>
              ))}
          </div>
        </section>
      </div>
    </aside>
  );
}
