import { useEffect, useRef } from 'react';
import {
  Excalidraw,
  MainMenu,
  WelcomeScreen,
  convertToExcalidrawElements,
} from '@excalidraw/excalidraw';
import '@excalidraw/excalidraw/index.css';
import { createCanvasPipeline } from '../canvas/pipeline.js';
import { useCanvasStore } from '../store/useCanvasStore.js';
import { useTheme } from '../util/themeContext.js';
import { BrandLogo } from './BrandLogo.jsx';
import { DebugPanel } from './DebugPanel.jsx';
import { BottomInterviewerDock } from './BottomInterviewerDock.jsx';
import { ThemeToggle } from './ThemeToggle.jsx';

const ARCHITECTURE_STAMPS = [
  {
    id: 'client',
    label: 'Client',
    type: 'ellipse',
    lightBg: '#eef2ff',
    darkBg: '#1e293b',
    stroke: '#6366f1',
  },
  {
    id: 'gateway',
    label: 'API Gateway',
    type: 'rectangle',
    lightBg: '#fff7ed',
    darkBg: '#431407',
    stroke: '#ff5a1f',
  },
  {
    id: 'lb',
    label: 'Load Balancer',
    type: 'diamond',
    lightBg: '#fefce8',
    darkBg: '#422006',
    stroke: '#eab308',
  },
  {
    id: 'service',
    label: 'App Service',
    type: 'rectangle',
    lightBg: '#f0fdf4',
    darkBg: '#052e16',
    stroke: '#22c55e',
  },
  {
    id: 'cache',
    label: 'Redis Cache',
    type: 'rectangle',
    lightBg: '#fef2f2',
    darkBg: '#450a0a',
    stroke: '#ef4444',
  },
  {
    id: 'db',
    label: 'Database',
    type: 'rectangle',
    lightBg: '#eff6ff',
    darkBg: '#172554',
    stroke: '#3b82f6',
  },
  {
    id: 'queue',
    label: 'Message Queue',
    type: 'rectangle',
    lightBg: '#faf5ff',
    darkBg: '#3b0764',
    stroke: '#a855f7',
  },
];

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
  micEnabled = false,
  userSpeaking = false,
  headsetMode = false,
  pttMode = false,
  voiceNotice = '',
  onToggleMic,
  onToggleHeadset,
  onTogglePttMode,
  onStartPtt,
  onStopPtt,
  onFlushSpeech,
  onStopSpeaking,
  onTogglePause,
  onSendMessage,
  onEndInterview,
}) {
  const pipelineRef = useRef(null);
  const excalidrawApiRef = useRef(null);
  const stampCountRef = useRef(0);

  const { theme, isDark } = useTheme();
  const socketConnected = useCanvasStore((s) => s.socketConnected);
  const debugOpen = useCanvasStore((s) => s.debugOpen);
  const toggleDebug = useCanvasStore((s) => s.toggleDebug);
  const graph = useCanvasStore((s) => s.graph);

  useEffect(() => {
    const pipeline = createCanvasPipeline({
      socket,
      onUpdate: (evt) => {
        const s = useCanvasStore.getState();
        if (evt.type === 'elements_changed') {
          s.appendOps(evt.newOps);
          s.setGraph(evt.graph);
          s.setLastDrawT(pipeline.getLastDrawT());
        } else if (evt.type === 'typing_activity') {
          s.setLastDrawT(pipeline.getLastDrawT());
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
    useCanvasStore.getState().setFlushCanvasFn(() => pipeline.flushNow());

    return () => {
      useCanvasStore.getState().setFlushCanvasFn(null);
      pipeline.destroy();
      pipelineRef.current = null;
    };
  }, [socket]);

  function handleSend(text) {
    pipelineRef.current?.flushNow();
    onSendMessage?.(text);
  }

  function handleAddStamp(stamp) {
    const api = excalidrawApiRef.current;
    if (!api) return;

    const appState = api.getAppState();
    const zoom = appState.zoom?.value || 1;
    const centerX = (-appState.scrollX + (appState.width || 900) / 2) / zoom;
    const centerY = (-appState.scrollY + (appState.height || 550) / 2) / zoom;

    const colOffset = ((stampCountRef.current % 4) - 1.5) * 44;
    const rowOffset = (Math.floor(stampCountRef.current / 4) % 3) * 32;
    stampCountRef.current += 1;

    const width = stamp.type === 'diamond' ? 150 : 168;
    const height = stamp.type === 'diamond' ? 88 : 68;

    const created = convertToExcalidrawElements([
      {
        type: stamp.type,
        x: Math.round(centerX - width / 2 + colOffset),
        y: Math.round(centerY - height / 2 + rowOffset),
        width,
        height,
        backgroundColor: isDark ? stamp.darkBg : stamp.lightBg,
        strokeColor: stamp.stroke,
        fillStyle: 'solid',
        roughness: 0,
        roundness: stamp.type === 'rectangle' ? { type: 3 } : undefined,
        label: {
          text: stamp.label,
          fontSize: 15,
          strokeColor: isDark ? '#F3F4F6' : '#0F1115',
        },
      },
    ]);

    const existing = api.getSceneElements();
    api.updateScene({ elements: [...existing, ...created] });
  }

  function handleClearBoard() {
    const api = excalidrawApiRef.current;
    if (!api) return;
    api.updateScene({ elements: [] });
  }

  return (
    <div className="h-screen w-screen flex flex-col bg-[var(--dr-canvas)] text-[var(--dr-ink)] overflow-hidden relative">
      {/* Custom DesignRound Studio Header */}
      <header className="h-14 shrink-0 px-5 border-b border-[var(--dr-border)] bg-[var(--dr-surface)] flex items-center justify-between gap-4">
        <div className="flex items-center gap-3.5 min-w-0">
          <BrandLogo size="sm" showTagline={false} />
          <span className="hidden lg:inline-block truncate max-w-md px-3 py-1 rounded-lg bg-[var(--dr-surface-muted)] border border-[var(--dr-border)] text-xs text-[var(--dr-muted)]">
            {problemPrompt}
          </span>
        </div>

        <div className="flex items-center gap-2.5 text-xs shrink-0">
          <span className="hidden md:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[var(--dr-surface-muted)] border border-[var(--dr-border)] font-mono text-[11px] text-[var(--dr-muted)]">
            <span className="h-1.5 w-1.5 rounded-full bg-[#FF5A1F]" />
            {graph.nodes.length} nodes · {graph.edges.length} edges
          </span>
          {tokenUsage && (
            <span className="hidden xl:inline font-mono text-[11px] text-[var(--dr-muted)]">
              tokens: {tokenUsage.totalTokens}/{tokenUsage.cap}
            </span>
          )}
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-mono ${
              socketConnected
                ? 'bg-emerald-500/10 text-emerald-500 border-emerald-500/30'
                : 'bg-[var(--dr-surface-muted)] text-[var(--dr-muted)] border-[var(--dr-border)]'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                socketConnected ? 'bg-emerald-500' : 'bg-[#FF5A1F]'
              }`}
            />
            {socketConnected ? 'Live' : 'Reconnecting...'}
          </span>
          <ThemeToggle />
        </div>
      </header>

      {/* DesignRound Studio Quick Architecture Palette */}
      <div className="h-10 shrink-0 px-5 border-b border-[var(--dr-border)] bg-[var(--dr-surface-alt)] flex items-center justify-between gap-3 overflow-x-auto">
        <div className="flex items-center gap-1.5 shrink-0">
          <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-[var(--dr-muted)] mr-1.5">
            Architecture Blocks:
          </span>
          {ARCHITECTURE_STAMPS.map((stamp) => (
            <button
              key={stamp.id}
              type="button"
              onClick={() => handleAddStamp(stamp)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[var(--dr-border)] bg-[var(--dr-surface)] text-[11px] font-medium text-[var(--dr-ink)] hover:border-[#FF5A1F] transition cursor-pointer whitespace-nowrap"
            >
              <span
                className="h-2 w-2 rounded-full shrink-0"
                style={{ backgroundColor: stamp.stroke }}
              />
              {stamp.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={handleClearBoard}
          className="text-[11px] font-mono text-[var(--dr-muted)] hover:text-[#FF5A1F] transition cursor-pointer shrink-0"
        >
          Clear Board
        </button>
      </div>

      {/* Customized Excalidraw Studio Canvas */}
      <main className="flex-1 min-h-0 flex">
        <div
          className="designround-canvas flex-1 min-w-0 h-full relative"
          onKeyDownCapture={() => pipelineRef.current?.notifyTyping()}
          onInputCapture={() => pipelineRef.current?.notifyTyping()}
        >
          <Excalidraw
            theme={theme}
            excalidrawAPI={(api) => {
              excalidrawApiRef.current = api;
            }}
            UIOptions={{
              canvasActions: {
                loadScene: false,
                saveToActiveFile: false,
                saveAsImage: true,
                export: false,
                toggleTheme: false,
                changeViewBackgroundColor: false,
              },
              tools: { image: false },
            }}
            onChange={(elements) => pipelineRef.current?.handleElementsChange(elements)}
            onPointerUpdate={(payload) => pipelineRef.current?.handlePointerUpdate(payload)}
          >
            <WelcomeScreen>
              <WelcomeScreen.Center>
                <WelcomeScreen.Center.Heading>
                  Sketch with the quick blocks above or draw freely.
                </WelcomeScreen.Center.Heading>
              </WelcomeScreen.Center>
            </WelcomeScreen>
            <MainMenu>
              <MainMenu.DefaultItems.SaveAsImage />
              <MainMenu.DefaultItems.ClearCanvas />
              <MainMenu.Item onSelect={toggleDebug}>Toggle Graph Inspector</MainMenu.Item>
            </MainMenu>
          </Excalidraw>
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
        micEnabled={micEnabled}
        userSpeaking={userSpeaking}
        headsetMode={headsetMode}
        pttMode={pttMode}
        voiceNotice={voiceNotice}
        onToggleMic={onToggleMic}
        onToggleHeadset={onToggleHeadset}
        onTogglePttMode={onTogglePttMode}
        onStartPtt={onStartPtt}
        onStopPtt={onStopPtt}
        onFlushSpeech={onFlushSpeech}
        onStopSpeaking={onStopSpeaking}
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
