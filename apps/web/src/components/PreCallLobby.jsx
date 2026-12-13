import { BrandLogo, BrandMark } from './BrandLogo.jsx';
import { ThemeToggle } from './ThemeToggle.jsx';
import { useTheme } from '../util/themeContext.js';

/**
 * Meet-style pre-call green room:
 * - Shows "DesignRound AI is already in the call"
 * - Runs a live microphone check with an audio-level meter before enabling Join Call
 * - Supports Speaker (echo-safe) vs Headset mode selection
 */
export function PreCallLobby({
  problemTitle = 'Design a URL Shortener',
  micChecked = false,
  micChecking = false,
  micLevel = 0,
  liveTranscript = '',
  micError = '',
  headsetMode = false,
  onRunMicCheck,
  onToggleHeadset,
  onJoinWithVoice,
  onJoinTextOnly,
  onLeave,
}) {
  const { isDark } = useTheme();
  const cutout = isDark ? '#141923' : '#FFFFFF';
  const meterPct = Math.min(100, Math.round(micLevel * 1800));
  const soundDetected = micChecked && micLevel >= 0.008;

  return (
    <div className="min-h-screen w-full bg-drafting-grid text-[var(--dr-ink)] flex flex-col">
      <header className="h-16 px-6 border-b border-[var(--dr-border)] bg-[var(--dr-surface)]/85 backdrop-blur-md flex items-center justify-between">
        <BrandLogo
          size="sm"
          showTagline={false}
          theme={isDark ? 'dark' : 'light'}
          cutout={cutout}
        />
        <div className="flex items-center gap-3">
          <ThemeToggle />
          <button
            type="button"
            onClick={onLeave}
            className="text-xs text-[var(--dr-muted)] hover:text-[var(--dr-ink)] transition cursor-pointer"
          >
            ← Back
          </button>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center px-6 py-10">
        <div className="w-full max-w-4xl grid grid-cols-1 lg:grid-cols-12 gap-8 items-center">
          {/* Left: Candidate Audio Check Preview Tile */}
          <div className="lg:col-span-7 rounded-2xl border border-[#283042] bg-[#0F1115] text-white p-8 flex flex-col justify-between min-h-[340px] shadow-2xl">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white/10 text-[11px] font-mono text-[#E4E3DC]">
                <span
                  className={`h-2 w-2 rounded-full ${
                    soundDetected
                      ? 'bg-emerald-400 animate-pulse'
                      : micChecked
                        ? 'bg-emerald-400'
                        : 'bg-[#FF5A1F]'
                  }`}
                />
                {soundDetected
                  ? 'Voice picked up'
                  : micChecked
                    ? 'Microphone connected'
                    : 'Microphone check required'}
              </span>
              <span className="font-mono text-[11px] text-[#8FB5B2]">{problemTitle}</span>
            </div>

            <div className="my-auto flex flex-col items-center text-center space-y-5 py-6">
              <div
                className={`h-24 w-24 rounded-full border-2 flex items-center justify-center transition ${
                  soundDetected
                    ? 'border-emerald-400 bg-emerald-500/20 scale-105'
                    : micChecked
                      ? 'border-emerald-400/70 bg-emerald-500/10'
                      : 'border-white/20 bg-white/5'
                }`}
              >
                <span className="font-display text-2xl font-bold text-white">You</span>
              </div>

              {/* Live audio level bar */}
              <div className="w-full max-w-xs space-y-2">
                <div className="h-2.5 w-full rounded-full bg-white/10 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-[#FF5A1F] to-[#FFD23F] transition-all duration-75"
                    style={{ width: `${Math.max(micChecked ? 4 : 0, meterPct)}%` }}
                  />
                </div>
                <p className="text-xs text-[#A1A7B3]">
                  {micChecked
                    ? 'Say "hello"—your live words & sound bar will react right here.'
                    : 'Click Test Microphone below so the browser grants audio input access.'}
                </p>
                {liveTranscript && (
                  <div className="px-3 py-2 rounded-xl bg-emerald-500/15 border border-emerald-400/40 text-xs text-emerald-200 font-medium">
                    <span className="font-mono text-[10px] uppercase text-emerald-400 mr-1.5">
                      Heard live:
                    </span>
                    &ldquo;{liveTranscript}&rdquo;
                  </div>
                )}
                {micError && <p className="text-xs text-[#FF5A1F]">{micError}</p>}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-white/10">
              <button
                type="button"
                disabled={micChecking}
                onClick={onRunMicCheck}
                className="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-medium transition cursor-pointer"
              >
                {micChecking
                  ? 'Checking mic...'
                  : micChecked
                    ? 'Mic Connected ✓'
                    : 'Test Microphone'}
              </button>

              <button
                type="button"
                onClick={onToggleHeadset}
                className="px-3 py-1.5 rounded-lg border border-white/15 text-[11px] font-mono text-[#E4E3DC] hover:border-white/40 transition cursor-pointer"
              >
                Audio: {headsetMode ? 'Headphones (auto interrupt)' : 'Laptop Speakers (echo-safe)'}
              </button>
            </div>
          </div>

          {/* Right: Ready to Join + Interviewer Already Waiting */}
          <div className="lg:col-span-5 space-y-6">
            <div className="rounded-2xl border border-[var(--dr-border)] bg-[var(--dr-surface)] p-6 space-y-5 shadow-xs">
              <div className="flex items-center gap-3.5">
                <div className="relative h-12 w-12 rounded-full border-2 border-emerald-500 bg-[var(--dr-canvas)] flex items-center justify-center shrink-0">
                  <BrandMark className="h-6 w-6" cutout={cutout} />
                  <span className="absolute -bottom-0.5 -right-0.5 h-3.5 w-3.5 rounded-full bg-emerald-500 border-2 border-[var(--dr-surface)]" />
                </div>
                <div>
                  <div className="font-display text-sm font-bold text-[var(--dr-ink)]">
                    Ready to join?
                  </div>
                  <div className="text-xs text-emerald-500 font-medium">
                    DesignRound AI (Staff Engineer) is in the call
                  </div>
                </div>
              </div>

              <p className="text-xs text-[var(--dr-muted)] leading-relaxed">
                We&apos;ll start with a quick introduction and 1–2 short engineering questions, then
                open the DesignRound studio whiteboard so you can design at your own pace.
              </p>

              <div className="space-y-2.5 pt-1">
                <button
                  type="button"
                  disabled={!micChecked}
                  onClick={onJoinWithVoice}
                  className="w-full py-3.5 rounded-xl bg-[#FF5A1F] text-white font-display font-bold text-xs tracking-wide hover:bg-[#e84b12] disabled:opacity-40 disabled:cursor-not-allowed transition shadow-lg shadow-[#FF5A1F]/20 cursor-pointer"
                >
                  {micChecked ? 'Join Call with Mic →' : 'Test Mic First to Join'}
                </button>

                <button
                  type="button"
                  onClick={onJoinTextOnly}
                  className="w-full py-2.5 rounded-xl border border-[var(--dr-border)] text-[var(--dr-muted)] hover:text-[var(--dr-ink)] text-xs font-medium transition cursor-pointer"
                >
                  Join without mic (text mode)
                </button>
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
