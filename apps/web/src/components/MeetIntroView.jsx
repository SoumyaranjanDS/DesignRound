import { useState } from 'react';
import { BrandLogo } from './BrandLogo.jsx';
import { InterviewerAvatar } from './InterviewerAvatar.jsx';
import { ThemeToggle } from './ThemeToggle.jsx';
import { useTheme } from '../util/themeContext.js';

/**
 * Split-screen Zoom/Meet call stage (Interviewer tile + Candidate "You" tile)
 * with live captions, collapsible chat drawer, mic meter, manual send trigger, and controls.
 */
export function MeetIntroView({
  problemTitle = 'Design a URL Shortener',
  flowStage = 'warmup_intro',
  messages = [],
  streamingText = '',
  aiStatus = 'speaking',
  openingWorkspace = false,
  timerLabel = '45:00',
  paused = false,
  micEnabled = false,
  userSpeaking = false,
  micLevel = 0,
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
  onSendIntroReply,
  onOpenBoardManually,
  onEndInterview,
}) {
  const [reply, setReply] = useState('');
  const [captionsOpen, setCaptionsOpen] = useState(true);
  const { isDark } = useTheme();

  const stageLabel =
    flowStage === 'warmup_intro'
      ? 'Intro & Greeting'
      : flowStage === 'theory_warmup'
        ? 'Quick Engineering Warm-up'
        : 'Transitioning to Whiteboard';

  const meterPct = Math.min(100, Math.round(micLevel * 1800));
  const cutout = isDark ? '#141923' : '#FFFFFF';

  function handleSubmit(e) {
    e.preventDefault();
    const text = reply.trim();
    if (!text || openingWorkspace || aiStatus === 'thinking') return;
    setReply('');
    onSendIntroReply?.(text);
  }

  return (
    <div className="h-screen w-screen bg-[var(--dr-canvas)] text-[var(--dr-ink)] flex flex-col overflow-hidden">
      {/* Top Call Bar */}
      <header className="h-14 shrink-0 px-6 border-b border-[var(--dr-border)] bg-[var(--dr-surface)] flex items-center justify-between gap-4">
        <div className="flex items-center gap-4 min-w-0">
          <BrandLogo
            size="sm"
            showTagline={false}
            theme={isDark ? 'dark' : 'light'}
            cutout={cutout}
          />
          <span className="hidden sm:inline-block truncate text-xs font-mono text-[var(--dr-muted)]">
            {stageLabel} · {problemTitle}
          </span>
        </div>

        <div className="flex items-center gap-2.5 text-xs">
          <span className="px-2.5 py-1 rounded-full bg-[var(--dr-surface-muted)] border border-[var(--dr-border)] font-mono text-[var(--dr-ink)]">
            {paused ? `PAUSED · ${timerLabel}` : timerLabel}
          </span>
          <button
            type="button"
            onClick={onTogglePause}
            className="px-3 py-1 rounded-lg border border-[var(--dr-border)] text-[var(--dr-muted)] hover:text-[var(--dr-ink)] transition cursor-pointer"
          >
            {paused ? 'Resume' : 'Pause'}
          </button>
          <ThemeToggle />
        </div>
      </header>

      {/* Main Split-Screen Call + Optional Captions Sidebar */}
      <main className="flex-1 min-h-0 flex p-4 gap-4">
        {/* Split-Screen 2-Tile Video Stage (intentionally dark studio tiles for video-call ergonomics) */}
        <div className="flex-1 min-w-0 grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Left Tile: AI Interviewer */}
          <div
            className={`rounded-2xl border bg-[#141821] text-white p-8 flex flex-col items-center justify-center relative transition ${
              aiStatus === 'speaking'
                ? 'border-[#FF5A1F] shadow-[0_0_0_1px_rgba(255,90,31,0.45)]'
                : 'border-[#283042]'
            }`}
          >
            <span className="absolute top-4 left-4 px-2.5 py-1 rounded-md bg-black/40 border border-white/10 text-[11px] font-mono text-[#E4E3DC]">
              {openingWorkspace
                ? 'Opening whiteboard...'
                : aiStatus === 'speaking'
                  ? 'Speaking'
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
              <h2 className="font-display text-lg font-bold text-white">
                Design<span className="text-[#FF5A1F]">Round</span> AI
              </h2>
              <p className="text-xs text-[#A1A7B3] uppercase tracking-[0.18em]">
                Staff Systems Interviewer
              </p>
            </div>

            {voiceNotice && (
              <div className="mt-4 px-3.5 py-1.5 rounded-full bg-amber-500/15 border border-amber-400/40 text-[11px] font-mono text-amber-200">
                {voiceNotice}
              </div>
            )}

            {openingWorkspace && (
              <div className="mt-6 inline-flex items-center gap-2 px-4 py-2 rounded-full bg-[#FF5A1F]/20 border border-[#FF5A1F]/50 text-xs font-medium text-[#FFD23F]">
                <span className="h-2 w-2 rounded-full bg-[#FFD23F] animate-pulse" />
                Opening DesignRound Studio Whiteboard...
              </div>
            )}
          </div>

          {/* Right Tile: Candidate ("You") */}
          <div
            className={`rounded-2xl border bg-[#141821] text-white p-8 flex flex-col items-center justify-center relative transition ${
              userSpeaking
                ? 'border-emerald-400 shadow-[0_0_0_1px_rgba(52,211,153,0.45)]'
                : 'border-[#283042]'
            }`}
          >
            <span className="absolute top-4 left-4 px-2.5 py-1 rounded-md bg-black/40 border border-white/10 text-[11px] font-mono text-[#E4E3DC]">
              {micEnabled
                ? userSpeaking
                  ? 'Capturing speech...'
                  : pttMode
                    ? 'Push-to-Talk (Whisper)'
                    : 'Mic Listening (Whisper)'
                : 'Mic Muted'}
            </span>

            <div
              className={`h-28 w-28 rounded-full border-2 flex items-center justify-center transition ${
                userSpeaking
                  ? 'border-emerald-400 bg-emerald-500/20 scale-105'
                  : 'border-white/20 bg-white/5'
              }`}
            >
              <span className="font-display text-2xl font-bold text-white">You</span>
            </div>

            <div className="mt-6 w-full max-w-sm space-y-2 text-center">
              <div className="text-sm font-medium text-white">Candidate</div>
              {micEnabled ? (
                <>
                  <div className="mx-auto w-52 h-2 rounded-full bg-white/10 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-emerald-400 transition-all duration-75"
                      style={{ width: `${Math.max(4, meterPct)}%` }}
                    />
                  </div>
                  {pttMode && (
                    <div className="text-[11px] text-[#A1A7B3]">
                      Hold Spacebar (or Hold to Speak) while talking
                    </div>
                  )}
                  {!headsetMode && aiStatus === 'speaking' && (
                    <div className="text-[11px] text-[#FFD23F]/90">
                      Echo-safe: wait for AI pause or click Interrupt AI
                    </div>
                  )}
                </>
              ) : (
                <div className="text-xs text-[#A1A7B3]">Typing or turn on mic below</div>
              )}
            </div>
          </div>
        </div>

        {/* Collapsible Live Captions & Text Fallback Panel */}
        {captionsOpen && (
          <aside className="hidden lg:flex w-96 shrink-0 rounded-2xl border border-[var(--dr-border)] bg-[var(--dr-surface)] p-4 flex-col justify-between gap-3">
            <div className="flex-1 overflow-y-auto space-y-2.5 pr-1">
              <div className="font-mono text-[10px] uppercase tracking-[0.2em] text-[var(--dr-muted)]">
                Live Transcript
              </div>
              {messages.map((m, idx) => (
                <div
                  key={idx}
                  className={`rounded-xl px-3.5 py-2.5 text-xs leading-relaxed ${
                    m.role === 'interviewer'
                      ? 'bg-[var(--dr-surface-muted)] text-[var(--dr-ink)]'
                      : 'bg-[#0F1115] text-white ml-4 border border-white/10'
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
              {userSpeaking && (
                <div className="rounded-xl px-3.5 py-2.5 text-xs leading-relaxed bg-emerald-500/15 border border-emerald-400/40 text-[var(--dr-ink)] ml-4">
                  <div className="text-[10px] font-mono uppercase mb-1 text-emerald-500">
                    You (listening...)
                  </div>
                  Recording audio for Whisper...
                </div>
              )}
              {streamingText && (
                <div className="rounded-xl px-3.5 py-2.5 text-xs leading-relaxed bg-[var(--dr-surface-muted)] text-[var(--dr-ink)]">
                  <div className="text-[10px] font-mono uppercase mb-1 text-[#FF5A1F]">
                    Interviewer
                  </div>
                  {streamingText}
                </div>
              )}
            </div>

            <form
              onSubmit={handleSubmit}
              className="flex items-center gap-2 pt-2 border-t border-[var(--dr-border)]"
            >
              <input
                type="text"
                value={reply}
                onChange={(e) => setReply(e.target.value)}
                disabled={openingWorkspace || aiStatus === 'thinking'}
                placeholder="Type a response (or speak with mic)..."
                className="flex-1 rounded-xl bg-[var(--dr-canvas)] border border-[var(--dr-border)] px-3 py-2 text-xs text-[var(--dr-ink)] placeholder:text-[var(--dr-muted)]/60 focus:outline-none focus:border-[#FF5A1F]"
              />
              <button
                type="submit"
                disabled={openingWorkspace || aiStatus === 'thinking' || !reply.trim()}
                className="px-3.5 py-2 rounded-xl bg-[#FF5A1F] text-white font-semibold text-xs hover:bg-[#e84b12] disabled:opacity-40 transition cursor-pointer"
              >
                Send
              </button>
            </form>
          </aside>
        )}
      </main>

      {/* Bottom Meet Control Bar */}
      <footer className="pb-5 px-6 flex justify-center shrink-0">
        <div className="inline-flex flex-wrap items-center gap-2.5 rounded-2xl border border-[var(--dr-border)] bg-[var(--dr-surface)] px-4 py-2.5 shadow-2xl text-xs">
          <button
            type="button"
            onClick={onToggleMic}
            className={`px-4 py-2 rounded-xl font-semibold transition cursor-pointer ${
              micEnabled
                ? userSpeaking
                  ? 'bg-emerald-500 text-[#0F1115]'
                  : 'bg-[#FF5A1F] text-white'
                : 'bg-[var(--dr-surface-muted)] text-[var(--dr-ink)] hover:opacity-80'
            }`}
          >
            {micEnabled ? (userSpeaking ? 'Speaking...' : 'Mic On') : 'Enable Mic'}
          </button>

          {micEnabled && pttMode && (
            <button
              type="button"
              onPointerDown={onStartPtt}
              onPointerUp={onStopPtt}
              onPointerLeave={onStopPtt}
              className="px-3.5 py-2 rounded-xl bg-emerald-600 text-white font-semibold hover:bg-emerald-500 transition cursor-pointer select-none"
            >
              Hold to Speak
            </button>
          )}

          {micEnabled && userSpeaking && !pttMode && (
            <button
              type="button"
              onClick={onFlushSpeech}
              className="px-3 py-2 rounded-xl bg-emerald-600 text-white font-semibold hover:bg-emerald-500 transition cursor-pointer"
              title="Send what you just said immediately"
            >
              Send Speech →
            </button>
          )}

          {micEnabled && (
            <button
              type="button"
              onClick={onTogglePttMode}
              className={`px-3 py-2 rounded-xl border text-[11px] font-mono transition cursor-pointer ${
                pttMode
                  ? 'bg-[#FF5A1F]/15 border-[#FF5A1F]/50 text-[#FF5A1F]'
                  : 'border-[var(--dr-border)] text-[var(--dr-muted)] hover:text-[var(--dr-ink)]'
              }`}
              title="Toggle optional Push-to-Talk (hands-free VAD is default)"
            >
              {pttMode ? 'PTT: On' : 'PTT: Off'}
            </button>
          )}

          {micEnabled && (
            <button
              type="button"
              onClick={onToggleHeadset}
              className="px-3 py-2 rounded-xl border border-[var(--dr-border)] text-[11px] font-mono text-[var(--dr-muted)] hover:text-[var(--dr-ink)] transition cursor-pointer"
            >
              {headsetMode ? 'Headset' : 'Speaker'}
            </button>
          )}

          {aiStatus === 'speaking' && (
            <button
              type="button"
              onClick={onStopSpeaking}
              className="px-3.5 py-2 rounded-xl border border-[#FF5A1F]/60 text-[#FF5A1F] font-medium hover:bg-[#FF5A1F]/10 transition cursor-pointer"
            >
              Interrupt AI
            </button>
          )}

          <button
            type="button"
            onClick={() => setCaptionsOpen((c) => !c)}
            className="hidden lg:inline-flex px-3.5 py-2 rounded-xl border border-[var(--dr-border)] text-[var(--dr-muted)] hover:text-[var(--dr-ink)] transition cursor-pointer"
          >
            {captionsOpen ? 'Hide Captions' : 'Show Captions'}
          </button>

          <button
            type="button"
            onClick={onOpenBoardManually}
            className="px-3.5 py-2 rounded-xl border border-[var(--dr-border)] text-[var(--dr-muted)] hover:text-[var(--dr-ink)] transition cursor-pointer"
          >
            Open Board →
          </button>

          <button
            type="button"
            onClick={onEndInterview}
            className="px-4 py-2 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-500 hover:bg-rose-500/25 transition cursor-pointer"
          >
            Leave Call
          </button>
        </div>
      </footer>
    </div>
  );
}
