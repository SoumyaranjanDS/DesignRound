import { useState } from 'react';
import { BrandLogo } from './BrandLogo.jsx';
import { InterviewerAvatar } from './InterviewerAvatar.jsx';

export function MeetIntroView({
  problemTitle = 'Design a URL Shortener',
  messages = [],
  streamingText = '',
  aiStatus = 'speaking',
  openingWorkspace = false,
  timerLabel = '45:00',
  paused = false,
  onTogglePause,
  onSendIntroReply,
  onOpenBoardManually,
  onEndInterview,
}) {
  const [reply, setReply] = useState('');

  function handleSubmit(e) {
    e.preventDefault();
    const text = reply.trim();
    if (!text || openingWorkspace || aiStatus === 'thinking') return;
    setReply('');
    onSendIntroReply?.(text);
  }

  return (
    <div className="min-h-screen w-full bg-drafting-grid text-[#0F1115] flex flex-col">
      <header className="h-16 px-6 border-b border-[#E4E3DC] bg-white/85 backdrop-blur-md flex items-center justify-between gap-4">
        <div className="flex items-center gap-4 min-w-0">
          <BrandLogo size="sm" showTagline={false} cutout="#FFFFFF" />
          <span className="hidden sm:inline-block truncate text-xs font-mono text-[#5A606D]">
            {problemTitle}
          </span>
        </div>

        <div className="flex items-center gap-2.5 text-xs">
          <span className="px-2.5 py-1 rounded-full bg-[#F3F2EE] border border-[#E4E3DC] font-mono text-[#0F1115]">
            {paused ? `PAUSED · ${timerLabel}` : timerLabel}
          </span>
          <button
            type="button"
            onClick={onTogglePause}
            className="px-3 py-1 rounded-lg border border-[#E4E3DC] bg-white text-[#5A606D] hover:text-[#0F1115] transition cursor-pointer"
          >
            {paused ? 'Resume' : 'Pause'}
          </button>
        </div>
      </header>

      <main className="flex-1 flex flex-col items-center justify-center px-6 py-8">
        <div className="w-full max-w-4xl grid grid-cols-1 lg:grid-cols-5 gap-6 items-stretch">
          <div className="lg:col-span-3 rounded-2xl border border-[#E4E3DC] bg-white p-8 flex flex-col items-center justify-center relative min-h-[340px] shadow-[0_20px_50px_-15px_rgba(15,17,21,0.08)]">
            <span className="absolute top-4 left-4 px-2.5 py-1 rounded-md bg-[#F3F2EE] border border-[#E4E3DC] text-[11px] font-mono text-[#5A606D]">
              {openingWorkspace
                ? 'AI opening whiteboard...'
                : aiStatus === 'speaking'
                  ? 'Interviewer speaking'
                  : aiStatus === 'thinking'
                    ? 'Thinking...'
                    : 'Listening'}
            </span>

            <InterviewerAvatar
              status={openingWorkspace ? 'thinking' : aiStatus}
              size="lg"
              cutout="#FFFFFF"
            />

            <div className="mt-6 text-center space-y-1">
              <h2 className="font-display text-lg font-bold text-[#0F1115]">
                Design<span className="text-[#FF5A1F]">Round</span> AI
              </h2>
              <p className="text-xs text-[#5A606D] uppercase tracking-[0.18em]">
                Staff Systems Interviewer
              </p>
            </div>

            {openingWorkspace && (
              <div className="mt-6 inline-flex items-center gap-2 px-4 py-2 rounded-full bg-[#FFF7ED] border border-[#FF5A1F]/40 text-xs font-medium text-[#FF5A1F]">
                <span className="h-2 w-2 rounded-full bg-[#FF5A1F] animate-pulse" />
                Opening Excalidraw Design Workspace...
              </div>
            )}
          </div>

          <div className="lg:col-span-2 rounded-2xl border border-[#E4E3DC] bg-white p-5 flex flex-col justify-between gap-4 shadow-xs">
            <div className="space-y-3 overflow-y-auto max-h-72 pr-1">
              <div className="font-mono text-[10px] uppercase tracking-[0.2em] text-[#5A606D]">
                Live Captions
              </div>
              {messages.map((m, idx) => (
                <div
                  key={idx}
                  className={`rounded-xl px-3.5 py-2.5 text-sm leading-relaxed ${
                    m.role === 'interviewer'
                      ? 'bg-[#F3F2EE] text-[#0F1115]'
                      : 'bg-[#0F1115] text-white ml-4'
                  }`}
                >
                  <div
                    className={`text-[10px] font-mono uppercase mb-1 ${
                      m.role === 'interviewer' ? 'text-[#FF5A1F]' : 'text-[#FFD23F]'
                    }`}
                  >
                    {m.role === 'interviewer' ? 'Interviewer' : 'You'}
                  </div>
                  {m.text}
                </div>
              ))}
              {streamingText && (
                <div className="rounded-xl px-3.5 py-2.5 text-sm leading-relaxed bg-[#F3F2EE] text-[#0F1115]">
                  <div className="text-[10px] font-mono uppercase mb-1 text-[#FF5A1F]">
                    Interviewer
                  </div>
                  {streamingText}
                </div>
              )}
            </div>

            <form onSubmit={handleSubmit} className="space-y-2.5">
              <input
                type="text"
                value={reply}
                onChange={(e) => setReply(e.target.value)}
                disabled={openingWorkspace || aiStatus === 'thinking'}
                placeholder="Restate the problem in your own words..."
                className="w-full rounded-xl bg-[#FBFBF9] border border-[#E4E3DC] px-3.5 py-2.5 text-sm text-[#0F1115] placeholder:text-[#5A606D]/60 focus:outline-none focus:border-[#FF5A1F]"
              />
              <button
                type="submit"
                disabled={openingWorkspace || aiStatus === 'thinking' || !reply.trim()}
                className="w-full py-2.5 rounded-xl bg-[#FF5A1F] text-white font-semibold text-xs hover:bg-[#e84b12] disabled:opacity-40 transition cursor-pointer"
              >
                {aiStatus === 'thinking' ? 'Thinking...' : 'Send Reply'}
              </button>
            </form>
          </div>
        </div>
      </main>

      <footer className="pb-6 px-6 flex justify-center">
        <div className="inline-flex items-center gap-3 rounded-2xl border border-[#E4E3DC] bg-white px-4 py-2.5 shadow-xl text-xs">
          <button
            type="button"
            onClick={onOpenBoardManually}
            className="px-4 py-2 rounded-xl border border-[#E4E3DC] text-[#0F1115] font-medium hover:border-[#0F1115]/40 transition cursor-pointer"
          >
            Open Board Manually →
          </button>

          <button
            type="button"
            onClick={onEndInterview}
            className="px-4 py-2 rounded-xl bg-rose-50 border border-rose-200 text-rose-600 hover:bg-rose-100 transition cursor-pointer"
          >
            End Interview
          </button>
        </div>
      </footer>
    </div>
  );
}
