import { useEffect, useRef } from 'react';
import { Excalidraw } from '@excalidraw/excalidraw';
import '@excalidraw/excalidraw/index.css';
import { createCanvasPipeline } from '../canvas/pipeline.js';
import { useCanvasStore } from '../store/useCanvasStore.js';
import { BrandLogo } from './BrandLogo.jsx';
import { DebugPanel } from './DebugPanel.jsx';
import { BottomInterviewerDock } from './BottomInterviewerDock.jsx';

export function WhiteboardWorkspace({
  socket,
  problemPrompt = 'Design a service like bit.ly.',
  phase = 'requirements',
  aiStatus = 'listening',
  lastUtterance = '',
  streamingText = '',
  transcript = [],
  timerLabel = '45:00',
  paused = false,
  tokenUsage = null,
  onTogglePause,
  onSendMessage,
  onEndInterview,
}) {
  const pipelineRef = useRef(null);

  const socketConnected = useCanvasStore((s) => s.socketConnected);
  const debugOpen = useCanvasStore((s) => s.debugOpen);
  const toggleDebug = useCanvasStore((s) => s.toggleDebug);

  useEffect(() => {
    const pipeline = createCanvasPipeline({
      socket,
      onUpdate: (evt) => {
        const s = useCanvasStore.getState();
        if (evt.type === 'elements_changed') {
          s.appendOps(evt.newOps);
          s.setGraph(evt.graph);
        } else if (evt.type === 'graph_refreshed') {
          s.setGraph(evt.graph);
        } else if (evt.type === 'diagram_commit') {
          s.setLastCommit(evt.commit);
        } else if (evt.type === 'cursor_dwell') {
          s.appendDwell(evt.dwell);
          s.setActiveDwell(evt.activeDwell);
        } else if (evt.type === 'pointer_sampled') {
          s.setActiveDwell(evt.activeDwell);
        }
      },
    });
    pipelineRef.current = pipeline;

    return () => {
      pipeline.destroy();
      pipelineRef.current = null;
    };
  }, [socket]);

  function handleSend(text) {
    pipelineRef.current?.flushNow();
    onSendMessage?.(text);
  }

  return (
    <div className="h-screen w-screen flex flex-col bg-[#FBFBF9] text-[#0F1115] overflow-hidden relative">
      <header className="h-14 shrink-0 px-5 border-b border-[#E4E3DC] bg-white flex items-center justify-between gap-4">
        <div className="flex items-center gap-4 min-w-0">
          <BrandLogo size="sm" showTagline={false} cutout="#FFFFFF" />
          <span className="hidden md:inline-block truncate max-w-md px-3 py-1 rounded-lg bg-[#F3F2EE] border border-[#E4E3DC] text-xs text-[#5A606D]">
            {problemPrompt}
          </span>
        </div>

        <div className="flex items-center gap-3 text-xs shrink-0">
          {tokenUsage && (
            <span className="hidden sm:inline font-mono text-[11px] text-[#5A606D]">
              tokens: {tokenUsage.totalTokens}/{tokenUsage.cap}
            </span>
          )}
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-mono ${
              socketConnected
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                : 'bg-[#F3F2EE] text-[#5A606D] border-[#E4E3DC]'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                socketConnected ? 'bg-emerald-500' : 'bg-[#FF5A1F]'
              }`}
            />
            {socketConnected ? 'Live' : 'Reconnecting...'}
          </span>
        </div>
      </header>

      <main className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 h-full">
          <Excalidraw
            theme="light"
            onChange={(elements) => pipelineRef.current?.handleElementsChange(elements)}
            onPointerUpdate={(payload) => pipelineRef.current?.handlePointerUpdate(payload)}
          />
        </div>

        {debugOpen && <DebugPanel />}
      </main>

      <BottomInterviewerDock
        aiStatus={aiStatus}
        lastUtterance={lastUtterance}
        streamingText={streamingText}
        transcript={transcript}
        phase={phase}
        timerLabel={timerLabel}
        paused={paused}
        onTogglePause={onTogglePause}
        onSendMessage={handleSend}
        onToggleDebug={toggleDebug}
        debugOpen={debugOpen}
        onFlush={() => pipelineRef.current?.flushNow()}
        onEndInterview={onEndInterview}
      />
    </div>
  );
}
