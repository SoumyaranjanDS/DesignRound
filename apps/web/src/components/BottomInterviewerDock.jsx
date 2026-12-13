import { useState } from 'react';
import { InterviewerAvatar } from './InterviewerAvatar.jsx';

export function BottomInterviewerDock({
  aiStatus = 'listening',
  lastUtterance = '',
  streamingText = '',
  transcript = [],
  phase = 'requirements',
  timerLabel = '45:00',
  paused = false,
  onTogglePause,
  onSendMessage,
  onToggleDebug,
  debugOpen,
  onFlush,
  onEndInterview,
}) {
  const [chatOpen, setChatOpen] = useState(true);
  const [draft, setDraft] = useState('');

  const liveLine = streamingText || lastUtterance;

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
        <div className="pointer-events-auto w-full max-w-2xl rounded-2xl border border-[#E4E3DC] bg-white/95 backdrop-blur-md p-4 shadow-2xl space-y-3">
          <div className="max-h-44 overflow-y-auto space-y-2 pr-1">
            {transcript.slice(-6).map((m, idx) => (
              <div
                key={idx}
                className={`text-xs leading-relaxed rounded-lg px-3 py-2 ${
                  m.role === 'interviewer'
                    ? 'bg-[#F3F2EE] text-[#0F1115]'
                    : 'bg-[#0F1115] text-white ml-8'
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
            {streamingText && (
              <div className="text-xs leading-relaxed rounded-lg px-3 py-2 bg-[#F3F2EE] text-[#0F1115]">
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
              className="flex-1 rounded-xl bg-[#FBFBF9] border border-[#E4E3DC] px-3.5 py-2 text-sm text-[#0F1115] placeholder:text-[#5A606D]/60 focus:outline-none focus:border-[#FF5A1F]"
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

      <div className="pointer-events-auto flex items-center gap-3 rounded-2xl border border-[#E4E3DC] bg-white/95 backdrop-blur-md px-3.5 py-2 shadow-[0_14px_35px_-10px_rgba(15,17,21,0.18)] max-w-4xl">
        <button
          type="button"
          onClick={() => setChatOpen((o) => !o)}
          className="flex items-center gap-3 text-left group cursor-pointer"
          title="Toggle interview chat"
        >
          <InterviewerAvatar status={aiStatus} size="sm" cutout="#FFFFFF" />
          <div className="hidden sm:flex flex-col min-w-0 max-w-[240px]">
            <div className="flex items-center gap-2">
              <span className="font-display text-xs font-bold text-[#0F1115] group-hover:text-[#FF5A1F] transition">
                DesignRound AI
              </span>
              <span className="px-1.5 py-0.5 rounded bg-[#F3F2EE] border border-[#E4E3DC] font-mono text-[10px] text-[#5A606D]">
                {phase}
              </span>
            </div>
            <span className="text-[11px] text-[#5A606D] truncate">
              {liveLine || 'Observing your whiteboard...'}
            </span>
          </div>
        </button>

        <div className="h-7 w-px bg-[#E4E3DC]" />

        <span className="font-mono text-xs text-[#0F1115] px-1">
          {paused ? `PAUSED ${timerLabel}` : timerLabel}
        </span>

        <div className="flex items-center gap-1.5 text-xs">
          <button
            type="button"
            onClick={() => setChatOpen((o) => !o)}
            className={`px-3 py-1.5 rounded-xl font-medium transition cursor-pointer ${
              chatOpen
                ? 'bg-[#0F1115] text-white'
                : 'bg-[#F3F2EE] text-[#0F1115] hover:bg-[#E4E3DC]'
            }`}
          >
            {chatOpen ? 'Hide Chat' : 'Chat'}
          </button>

          <button
            type="button"
            onClick={onTogglePause}
            className="px-3 py-1.5 rounded-xl border border-[#E4E3DC] text-[#5A606D] hover:text-[#0F1115] transition cursor-pointer"
          >
            {paused ? 'Resume' : 'Pause'}
          </button>

          <button
            type="button"
            onClick={onFlush}
            className="hidden md:inline-flex px-3 py-1.5 rounded-xl border border-[#E4E3DC] text-[#5A606D] hover:text-[#0F1115] transition cursor-pointer"
          >
            Sync
          </button>

          <button
            type="button"
            onClick={onToggleDebug}
            className={`px-3 py-1.5 rounded-xl font-medium transition cursor-pointer ${
              debugOpen
                ? 'bg-[#FF5A1F] text-white'
                : 'border border-[#E4E3DC] text-[#5A606D] hover:text-[#0F1115]'
            }`}
          >
            Debug
          </button>

          <button
            type="button"
            onClick={onEndInterview}
            className="px-3 py-1.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-600 hover:bg-rose-100 transition cursor-pointer"
          >
            End
          </button>
        </div>
      </div>
    </div>
  );
}
