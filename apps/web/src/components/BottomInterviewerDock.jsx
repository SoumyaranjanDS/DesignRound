import { useState } from 'react';
import { InterviewerAvatar } from './InterviewerAvatar.jsx';
import { useTheme } from '../util/themeContext.js';

export function BottomInterviewerDock({
  aiStatus = 'listening',
  lastUtterance = '',
  streamingText = '',
  transcript = [],
  phase = 'requirements',
  timerLabel = '45:00',
  paused = false,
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
  onToggleDebug,
  debugOpen,
  onFlush,
  onEndInterview,
}) {
  const [chatOpen, setChatOpen] = useState(true);
  const [draft, setDraft] = useState('');
  const { isDark } = useTheme();

  const liveLine = streamingText || lastUtterance;
  const cutout = isDark ? '#141923' : '#FFFFFF';

  function handleSubmit(e) {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || aiStatus === 'thinking') return;
    onSendMessage?.(trimmed);
    setDraft('');
  }

  return (
    <div className="pointer-events-none fixed bottom-4 inset-x-0 z-30 flex flex-col items-center px-4 gap-2.5">
      {chatOpen && (
        <div className="pointer-events-auto w-full max-w-2xl rounded-2xl border border-[var(--dr-border)] bg-[var(--dr-surface)]/95 backdrop-blur-md p-4 shadow-2xl space-y-3">
          {voiceNotice && (
            <div className="px-3 py-1.5 rounded-lg bg-amber-500/15 border border-amber-500/35 text-[11px] font-mono text-amber-500">
              {voiceNotice}
            </div>
          )}
          <div className="max-h-44 overflow-y-auto space-y-2 pr-1">
            {transcript.slice(-6).map((m, idx) => (
              <div
                key={idx}
                className={`text-xs leading-relaxed rounded-lg px-3 py-2 ${
                  m.role === 'interviewer'
                    ? 'bg-[var(--dr-surface-muted)] text-[var(--dr-ink)]'
                    : 'bg-[#0F1115] text-white ml-8 border border-white/10'
                }`}
              >
                <span
                  className={`font-mono text-[10px] uppercase mr-2 ${
                    m.role === 'interviewer' ? 'text-[#FF5A1F]' : 'text-[#FFD23F]'
                  }`}
                >
                  {m.role === 'interviewer' ? 'AI' : 'You'}
                </span>
                {m.text}
              </div>
            ))}
            {userSpeaking && (
              <div className="text-xs leading-relaxed rounded-lg px-3 py-2 bg-emerald-500/15 border border-emerald-500/40 text-[var(--dr-ink)] ml-8">
                <span className="font-mono text-[10px] uppercase mr-2 text-emerald-500">
                  You (listening)
                </span>
                Capturing speech for Whisper...
              </div>
            )}
            {streamingText && (
              <div className="text-xs leading-relaxed rounded-lg px-3 py-2 bg-[var(--dr-surface-muted)] text-[var(--dr-ink)]">
                <span className="font-mono text-[10px] uppercase mr-2 text-[#FF5A1F]">AI</span>
                {streamingText}
              </div>
            )}
          </div>

          <form onSubmit={handleSubmit} className="flex items-center gap-2">
            <input
              type="text"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              disabled={aiStatus === 'thinking' || paused}
              placeholder={
                paused
                  ? 'Interview paused — resume to continue...'
                  : 'Explain your diagram or ask a clarifying question...'
              }
              className="flex-1 rounded-xl bg-[var(--dr-canvas)] border border-[var(--dr-border)] px-3.5 py-2 text-sm text-[var(--dr-ink)] placeholder:text-[var(--dr-muted)]/60 focus:outline-none focus:border-[#FF5A1F]"
            />
            <button
              type="submit"
              disabled={aiStatus === 'thinking' || paused || !draft.trim()}
              className="px-4 py-2 rounded-xl bg-[#FF5A1F] text-white font-semibold text-xs hover:bg-[#e84b12] disabled:opacity-40 transition cursor-pointer"
            >
              {aiStatus === 'thinking' ? '...' : 'Send'}
            </button>
          </form>
        </div>
      )}

      <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2.5 rounded-2xl border border-[var(--dr-border)] bg-[var(--dr-surface)]/95 backdrop-blur-md px-3.5 py-2 shadow-[0_14px_35px_-10px_rgba(15,17,21,0.28)] max-w-5xl">
        <button
          type="button"
          onClick={() => setChatOpen((o) => !o)}
          className="flex items-center gap-3 text-left group cursor-pointer"
          title="Toggle interview chat"
        >
          <InterviewerAvatar status={aiStatus} size="sm" cutout={cutout} />
          <div className="hidden sm:flex flex-col min-w-0 max-w-[230px]">
            <div className="flex items-center gap-2">
              <span className="font-display text-xs font-bold text-[var(--dr-ink)] group-hover:text-[#FF5A1F] transition">
                DesignRound AI
              </span>
              <span className="px-1.5 py-0.5 rounded bg-[var(--dr-surface-muted)] border border-[var(--dr-border)] font-mono text-[10px] text-[var(--dr-muted)]">
                {phase}
              </span>
            </div>
            <span className="text-[11px] text-[var(--dr-muted)] truncate">
              {liveLine || 'Observing your whiteboard...'}
            </span>
          </div>
        </button>

        <div className="h-7 w-px bg-[var(--dr-border)] hidden sm:block" />

        <span className="font-mono text-xs text-[var(--dr-ink)] px-1">
          {paused ? `PAUSED ${timerLabel}` : timerLabel}
        </span>

        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <button
            type="button"
            onClick={onToggleMic}
            className={`px-3 py-1.5 rounded-xl font-semibold transition cursor-pointer ${
              micEnabled
                ? userSpeaking
                  ? 'bg-emerald-600 text-white animate-pulse'
                  : 'bg-[#FF5A1F] text-white'
                : 'bg-[var(--dr-surface-muted)] text-[var(--dr-ink)] hover:opacity-80'
            }`}
          >
            {micEnabled ? (userSpeaking ? 'Speaking' : 'Mic On') : 'Mic Off'}
          </button>

          {micEnabled && pttMode && (
            <button
              type="button"
              onPointerDown={onStartPtt}
              onPointerUp={onStopPtt}
              onPointerLeave={onStopPtt}
              className="px-2.5 py-1.5 rounded-xl bg-emerald-600 text-white font-semibold hover:bg-emerald-500 transition cursor-pointer select-none"
            >
              Hold Speak
            </button>
          )}

          {micEnabled && userSpeaking && !pttMode && (
            <button
              type="button"
              onClick={onFlushSpeech}
              className="px-2.5 py-1.5 rounded-xl bg-emerald-600 text-white font-semibold hover:bg-emerald-500 transition cursor-pointer"
              title="Send your spoken words now"
            >
              Send Speech
            </button>
          )}

          {micEnabled && (
            <button
              type="button"
              onClick={onTogglePttMode}
              className={`hidden sm:inline-flex px-2.5 py-1.5 rounded-xl border text-[11px] font-mono transition cursor-pointer ${
                pttMode
                  ? 'bg-[#FF5A1F]/15 text-[#FF5A1F] border-[#FF5A1F]/50'
                  : 'bg-[var(--dr-canvas)] text-[var(--dr-muted)] border-[var(--dr-border)]'
              }`}
              title="Toggle optional Push-to-Talk (hands-free VAD is default)"
            >
              {pttMode ? 'PTT' : 'Auto'}
            </button>
          )}

          {micEnabled && (
            <button
              type="button"
              onClick={onToggleHeadset}
              className={`hidden sm:inline-flex px-2.5 py-1.5 rounded-xl border text-[11px] font-mono transition cursor-pointer ${
                headsetMode
                  ? 'bg-[#0F1115] text-white border-[#0F1115]'
                  : 'bg-[var(--dr-canvas)] text-[var(--dr-muted)] border-[var(--dr-border)]'
              }`}
              title="Whisper STT · Toggle headset barge-in"
            >
              {headsetMode ? 'Headset' : 'Speaker'}
            </button>
          )}

          {aiStatus === 'speaking' && (
            <button
              type="button"
              onClick={onStopSpeaking}
              className="px-2.5 py-1.5 rounded-xl border border-[#FF5A1F]/40 text-[#FF5A1F] font-medium hover:bg-[#FF5A1F]/10 transition cursor-pointer"
              title="Stop AI audio (barge-in)"
            >
              Stop
            </button>
          )}

          <button
            type="button"
            onClick={() => setChatOpen((o) => !o)}
            className={`px-3 py-1.5 rounded-xl font-medium transition cursor-pointer ${
              chatOpen
                ? 'bg-[#0F1115] text-white border border-white/10'
                : 'bg-[var(--dr-surface-muted)] text-[var(--dr-ink)] hover:opacity-80'
            }`}
          >
            {chatOpen ? 'Hide Chat' : 'Chat'}
          </button>

          <button
            type="button"
            onClick={onTogglePause}
            className="px-3 py-1.5 rounded-xl border border-[var(--dr-border)] text-[var(--dr-muted)] hover:text-[var(--dr-ink)] transition cursor-pointer"
          >
            {paused ? 'Resume' : 'Pause'}
          </button>

          <button
            type="button"
            onClick={onFlush}
            className="hidden md:inline-flex px-3 py-1.5 rounded-xl border border-[var(--dr-border)] text-[var(--dr-muted)] hover:text-[var(--dr-ink)] transition cursor-pointer"
          >
            Sync
          </button>

          <button
            type="button"
            onClick={onToggleDebug}
            className={`px-3 py-1.5 rounded-xl font-medium transition cursor-pointer ${
              debugOpen
                ? 'bg-[#FF5A1F] text-white'
                : 'border border-[var(--dr-border)] text-[var(--dr-muted)] hover:text-[var(--dr-ink)]'
            }`}
          >
            Debug
          </button>

          <button
            type="button"
            onClick={onEndInterview}
            className="px-3 py-1.5 rounded-xl bg-rose-500/15 border border-rose-500/35 text-rose-500 hover:bg-rose-500/25 transition cursor-pointer"
          >
            End
          </button>
        </div>
      </div>
    </div>
  );
}
