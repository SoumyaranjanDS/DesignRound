import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { BrandLogo, BrandMark } from '../components/BrandLogo.jsx';
import { InteractiveDotGrid } from '../components/InteractiveDotGrid.jsx';
import { ThemeToggle } from '../components/ThemeToggle.jsx';
import { useTheme } from '../util/themeContext.js';

const TURN_MOMENTS = [
  {
    id: 'clarify',
    time: '00:18',
    label: 'Clarify Scope',
    phase: 'requirements',
    canvasEvent: 'No shapes yet · Meet call active',
    speech: '"Before drawing, are custom aliases and click analytics in scope?"',
    directive: 'answer_question',
    aiReply: '"Yes—both custom aliases and click counts are in scope. Start sketching when ready."',
    actionTag: 'Opens Excalidraw workspace',
  },
  {
    id: 'draw',
    time: '01:42',
    label: 'Graph Parsed',
    phase: 'high_level',
    canvasEvent: '+ Client → API Gateway → PostgreSQL',
    speech: '"Writes go straight through the API to a primary SQL table."',
    directive: 'backchannel',
    aiReply: '"Got it. Keep tracing the read path for redirect lookups."',
    actionTag: '3 nodes · 2 edges extracted',
  },
  {
    id: 'swap',
    time: '02:15',
    label: 'Silent Swap',
    phase: 'high_level',
    canvasEvent: '− PostgreSQL (11s old) → + DynamoDB',
    speech: '(silent for 4.2s while redrawing storage)',
    directive: 'ask_pending_probe',
    aiReply: '"You swapped PostgreSQL for DynamoDB—what trade-off pushed you there?"',
    actionTag: 'Revision probe queued & asked',
  },
  {
    id: 'point',
    time: '03:04',
    label: 'Deixis + Dwell',
    phase: 'deep_dive',
    canvasEvent: 'Pointer dwell 8.4s on [Redis Cache]',
    speech: '"This [pointing at: Redis Cache] handles the viral spikes."',
    directive: 'probe_deep_dive',
    aiReply:
      '"If one viral short code hits Redis hard, how do you avoid a single-shard bottleneck?"',
    actionTag: 'Resolved "This" → Redis Cache',
  },
];

const PROBLEM_INDEX = [
  {
    num: '01',
    id: 'url-shortener',
    title: 'URL Shortener',
    level: 'Beginner',
    duration: '30 min',
    prompt: 'Design a service like bit.ly.',
    expectation: 'Collision-free short codes, 100:1 read caching, viral hot-key mitigation.',
  },
  {
    num: '02',
    id: 'news-feed',
    title: 'News Feed',
    level: 'Intermediate',
    duration: '45 min',
    prompt: 'Design a social media home feed.',
    expectation: 'Push vs. pull fan-out, celebrity hybrid model, timeline cache invalidation.',
  },
  {
    num: '03',
    id: 'chat-system',
    title: 'Real-Time Chat',
    level: 'Intermediate',
    duration: '45 min',
    prompt: 'Design a real-time 1:1 and group chat.',
    expectation: 'WebSocket gateway routing, message ordering, offline delivery & read receipts.',
  },
  {
    num: '04',
    id: 'rate-limiter',
    title: 'Distributed Rate Limiter',
    level: 'Intermediate',
    duration: '45 min',
    prompt: 'Design an API rate limiter at the edge.',
    expectation: 'Token bucket vs. sliding window, Redis Lua atomicity, multi-region sync.',
  },
];

export function LandingPage() {
  const navigate = useNavigate();
  const { isDark } = useTheme();
  const [previewTab, setPreviewTab] = useState('board');
  const [activeMomentIdx, setActiveMomentIdx] = useState(2);
  const [selectedProblemIdx, setSelectedProblemIdx] = useState(0);

  const activeMoment = TURN_MOMENTS[activeMomentIdx];
  const activeProblem = PROBLEM_INDEX[selectedProblemIdx];
  const cutout = isDark ? '#141923' : '#FFFFFF';

  function startSession(
    problemId = 'url-shortener',
    problemPrompt = 'Design a service like bit.ly.'
  ) {
    navigate('/room', { state: { problemId, problemPrompt, forceNew: true } });
  }

  return (
    <div className="min-h-screen w-full bg-[var(--dr-canvas)] text-[var(--dr-ink)] flex flex-col relative">
      <InteractiveDotGrid />

      {/* Top Navbar */}
      <header className="relative z-10 w-full max-w-6xl mx-auto px-6 h-20 flex items-center justify-between">
        <BrandLogo size="sm" showTagline={false} cutout={cutout} />

        <nav className="flex items-center gap-5 text-sm text-[var(--dr-muted)]">
          <a
            href="#how-it-works"
            className="hidden sm:inline hover:text-[var(--dr-ink)] transition"
          >
            Inside a round
          </a>
          <a href="#problems" className="hidden sm:inline hover:text-[var(--dr-ink)] transition">
            Prompts
          </a>
          <ThemeToggle />
          <button
            type="button"
            onClick={() => startSession()}
            className="px-4 py-2 rounded-xl bg-[#FF5A1F] text-white font-medium text-xs hover:bg-[#e84b12] transition cursor-pointer"
          >
            Enter Room →
          </button>
        </nav>
      </header>

      <main className="relative z-10 flex-1 w-full max-w-6xl mx-auto px-6 pt-8 pb-24 space-y-28">
        {/* SECTION 1: Asymmetric Hero */}
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-center">
          <div className="lg:col-span-5 space-y-7">
            <div className="flex items-center gap-2.5 text-xs font-mono uppercase tracking-[0.18em] text-[var(--dr-muted)]">
              <span className="h-2 w-2 rounded-full bg-[#FF5A1F]" />
              AI System Design Interviewer
            </div>

            <h1 className="font-display text-4xl sm:text-5xl font-bold tracking-[-0.03em] leading-[1.08] text-[var(--dr-ink)]">
              A whiteboard that <span className="text-[#FF5A1F]">talks back.</span>
            </h1>

            <p className="text-base text-[var(--dr-muted)] leading-relaxed">
              Start on a quick Meet-style call, open your Excalidraw canvas when ready, and defend
              your architecture while an AI staff engineer tracks every box, arrow, and silent
              revision.
            </p>

            <div className="flex flex-wrap items-center gap-3.5 pt-1">
              <button
                type="button"
                onClick={() => startSession()}
                className="px-6 py-3.5 rounded-xl bg-[#FF5A1F] text-white font-display font-bold text-xs tracking-wide hover:bg-[#e84b12] active:scale-[0.99] transition shadow-lg shadow-[#FF5A1F]/25 cursor-pointer"
              >
                Start Interview Round →
              </button>
              <a
                href="#how-it-works"
                className="px-5 py-3.5 rounded-xl bg-[var(--dr-surface)] border border-[var(--dr-border)] text-[var(--dr-ink)] font-medium text-xs hover:border-[#FF5A1F]/50 transition"
              >
                See how it reads boards
              </a>
            </div>

            <div className="pt-2 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs font-mono text-[var(--dr-muted)]">
              <span>• Graph JSON, not screenshots</span>
              <span>• Cursor + speech timeline</span>
            </div>
          </div>

          <div className="lg:col-span-7">
            <div className="rounded-2xl bg-[var(--dr-surface)] border border-[var(--dr-border)] shadow-[0_24px_60px_-15px_rgba(15,17,21,0.18)] overflow-hidden">
              <div className="px-4 py-3 border-b border-[var(--dr-border)] bg-[var(--dr-surface-alt)] flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-[var(--dr-border)]" />
                  <span className="h-2.5 w-2.5 rounded-full bg-[var(--dr-border)]" />
                  <span className="h-2.5 w-2.5 rounded-full bg-[var(--dr-border)]" />
                </div>

                <div className="inline-flex rounded-lg bg-[var(--dr-surface-muted)] p-0.5 text-[11px] font-medium">
                  {[
                    { id: 'intro', label: '1. Meet Intro' },
                    { id: 'board', label: '2. Live Board' },
                    { id: 'score', label: '3. Scorecard' },
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setPreviewTab(tab.id)}
                      className={`px-3 py-1 rounded-md transition cursor-pointer ${
                        previewTab === tab.id
                          ? 'bg-[var(--dr-surface)] text-[var(--dr-ink)] shadow-xs'
                          : 'text-[var(--dr-muted)] hover:text-[var(--dr-ink)]'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="p-6 min-h-[340px] flex flex-col justify-between bg-drafting-grid relative">
                {previewTab === 'intro' && (
                  <div className="my-auto grid grid-cols-1 sm:grid-cols-5 gap-4 items-center">
                    <div className="sm:col-span-2 rounded-xl bg-[var(--dr-surface)] border border-[var(--dr-border)] p-6 flex flex-col items-center justify-center text-center space-y-3 shadow-xs">
                      <div className="relative h-16 w-16 rounded-full border-2 border-[#FF5A1F] bg-[var(--dr-canvas)] flex items-center justify-center">
                        <BrandMark className="h-8 w-8" cutout={cutout} />
                      </div>
                      <div>
                        <div className="font-display text-xs font-bold">DesignRound AI</div>
                        <div className="text-[11px] text-[var(--dr-muted)]">Speaking · Intro</div>
                      </div>
                    </div>
                    <div className="sm:col-span-3 space-y-2.5">
                      <div className="rounded-xl bg-[var(--dr-surface)] border border-[var(--dr-border)] p-3.5 text-xs leading-relaxed shadow-xs">
                        <span className="block font-mono text-[10px] text-[#FF5A1F] mb-1">
                          INTERVIEWER
                        </span>
                        &ldquo;Design a service like bit.ly. Before we draw, how would you frame the
                        requirements?&rdquo;
                      </div>
                      <div className="rounded-xl bg-[#0F1115] text-white p-3.5 text-xs leading-relaxed ml-4 border border-white/10">
                        <span className="block font-mono text-[10px] text-[#FFD23F] mb-1">YOU</span>
                        &ldquo;100M new links/day, 100:1 read-heavy. Opening the board now.&rdquo;
                      </div>
                    </div>
                  </div>
                )}

                {previewTab === 'board' && (
                  <>
                    <div className="my-auto py-4 flex items-center justify-center">
                      <div className="flex flex-wrap items-center justify-center gap-3 sm:gap-4">
                        <div className="px-4 py-2.5 rounded-lg bg-[var(--dr-surface)] border-2 border-[var(--dr-ink)] font-mono text-xs font-medium shadow-[3px_3px_0_var(--dr-ink)]">
                          Client
                        </div>
                        <span className="text-[var(--dr-muted)] font-mono text-sm">→</span>
                        <div className="px-4 py-2.5 rounded-lg bg-[var(--dr-surface)] border-2 border-[var(--dr-ink)] font-mono text-xs font-medium shadow-[3px_3px_0_var(--dr-ink)]">
                          API Gateway
                        </div>
                        <span className="text-[var(--dr-muted)] font-mono text-sm">→</span>
                        <div className="relative px-4 py-2.5 rounded-lg bg-[#FF5A1F]/15 border-2 border-[#FF5A1F] font-mono text-xs font-semibold text-[var(--dr-ink)] shadow-[3px_3px_0_#FF5A1F]">
                          Redis Cache
                          <span className="absolute -bottom-6 -right-3 px-2 py-0.5 rounded bg-[#0F1115] text-[#FFD23F] text-[10px] font-mono whitespace-nowrap">
                            hovering 8.4s
                          </span>
                        </div>
                        <span className="text-[var(--dr-muted)] font-mono text-sm">→</span>
                        <div className="px-4 py-2.5 rounded-lg bg-[var(--dr-surface)] border-2 border-[var(--dr-ink)] font-mono text-xs font-medium shadow-[3px_3px_0_var(--dr-ink)]">
                          DynamoDB
                        </div>
                      </div>
                    </div>

                    <div className="mt-6 mx-auto max-w-lg w-full rounded-xl bg-[#0F1115] text-white px-4 py-2.5 flex items-center gap-3 shadow-lg border border-white/10">
                      <BrandMark className="h-7 w-7 shrink-0" cutout="#0F1115" />
                      <p className="text-xs text-[#E4E3DC] leading-snug">
                        &ldquo;You hovered on <span className="text-[#FFD23F]">Redis Cache</span>{' '}
                        after swapping PostgreSQL—how do you handle a viral hot key?&rdquo;
                      </p>
                    </div>
                  </>
                )}

                {previewTab === 'score' && (
                  <div className="my-auto space-y-3">
                    <div className="grid grid-cols-3 gap-3">
                      {[
                        { label: 'Requirements', score: '4 / 4' },
                        { label: 'High-Level', score: '3 / 4' },
                        { label: 'Deep Dive', score: '3 / 4' },
                      ].map((item) => (
                        <div
                          key={item.label}
                          className="rounded-xl bg-[var(--dr-surface)] border border-[var(--dr-border)] p-3.5 shadow-xs"
                        >
                          <div className="text-[11px] text-[var(--dr-muted)]">{item.label}</div>
                          <div className="mt-1 font-display text-lg font-bold text-[var(--dr-ink)]">
                            {item.score}
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="rounded-xl bg-[var(--dr-surface)] border border-[var(--dr-border)] p-3.5 text-xs space-y-1">
                      <div className="font-mono text-[10px] text-[#FF5A1F]">
                        EVIDENCE QUOTE · 14:22
                      </div>
                      <p className="text-[var(--dr-ink)]">
                        &ldquo;We can shard the key-value store by short-code prefix and add a local
                        in-memory L1 cache for viral links.&rdquo;
                      </p>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* SECTION 2: Interactive Unified Timeline Inspector */}
        <section id="how-it-works" className="space-y-8">
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-[var(--dr-border)] pb-6">
            <div className="space-y-1.5">
              <div className="font-mono text-[11px] uppercase tracking-[0.2em] text-[#FF5A1F]">
                One synchronized timeline
              </div>
              <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight">
                Scrub through a real turn.
              </h2>
            </div>
            <p className="text-sm text-[var(--dr-muted)] max-w-md">
              Speech, Excalidraw mutations, and cursor dwell share one clock. Click a moment to see
              how raw signals become an interviewer decision.
            </p>
          </div>

          <div className="relative">
            <div className="hidden md:block absolute top-5 inset-x-0 h-px bg-[var(--dr-border)]" />
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 relative">
              {TURN_MOMENTS.map((m, idx) => {
                const isActive = idx === activeMomentIdx;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setActiveMomentIdx(idx)}
                    className={`text-left pt-0 md:pt-8 pb-3 px-3 rounded-xl md:rounded-none transition cursor-pointer relative group ${
                      isActive
                        ? 'text-[var(--dr-ink)]'
                        : 'text-[var(--dr-muted)] hover:text-[var(--dr-ink)]'
                    }`}
                  >
                    <span
                      className={`hidden md:block absolute top-[15px] left-3 h-2.5 w-2.5 rounded-full border-2 transition ${
                        isActive
                          ? 'bg-[#FF5A1F] border-[#FF5A1F] scale-125'
                          : 'bg-[var(--dr-canvas)] border-[var(--dr-muted)]/40 group-hover:border-[var(--dr-ink)]'
                      }`}
                    />
                    <div className="flex items-center gap-2 font-mono text-[11px]">
                      <span className={isActive ? 'text-[#FF5A1F] font-semibold' : ''}>
                        {m.time}
                      </span>
                      <span className="text-[var(--dr-muted)]/50">·</span>
                      <span>{m.phase}</span>
                    </div>
                    <div className="mt-1 font-display text-sm font-bold">{m.label}</div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="rounded-2xl border border-[#283042] bg-[#0F1115] text-[#F6F1E7] grid grid-cols-1 lg:grid-cols-3 divide-y lg:divide-y-0 lg:divide-x divide-white/10 overflow-hidden shadow-xl">
            <div className="p-6 space-y-2.5">
              <div className="font-mono text-[10px] uppercase tracking-[0.2em] text-[#8FB5B2]">
                01 · Canvas &amp; Cursor Signal
              </div>
              <div className="font-mono text-sm text-[#FFD23F]">{activeMoment.canvasEvent}</div>
              <div className="text-xs text-white/60 pt-1">{activeMoment.actionTag}</div>
            </div>

            <div className="p-6 space-y-2.5">
              <div className="font-mono text-[10px] uppercase tracking-[0.2em] text-[#8FB5B2]">
                02 · Fused Candidate Turn
              </div>
              <p className="text-sm text-white leading-relaxed">{activeMoment.speech}</p>
            </div>

            <div className="p-6 space-y-2.5 bg-white/[0.03]">
              <div className="flex items-center justify-between">
                <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-[#FF5A1F]">
                  03 · Director → Reply
                </span>
                <span className="font-mono text-[10px] px-2 py-0.5 rounded bg-white/10 text-white/80">
                  {activeMoment.directive}
                </span>
              </div>
              <p className="text-sm text-[#F6F1E7] leading-relaxed">{activeMoment.aiReply}</p>
            </div>
          </div>
        </section>

        {/* SECTION 3: Architectural Prompt Index */}
        <section id="problems" className="grid grid-cols-1 lg:grid-cols-12 gap-10 items-start">
          <div className="lg:col-span-7 divide-y divide-[var(--dr-border)] border-y border-[var(--dr-border)]">
            {PROBLEM_INDEX.map((p, idx) => {
              const selected = idx === selectedProblemIdx;
              return (
                <button
                  key={p.id}
                  type="button"
                  onMouseEnter={() => setSelectedProblemIdx(idx)}
                  onClick={() => startSession(p.id, p.prompt)}
                  className={`w-full py-5 px-3 flex items-center justify-between gap-4 text-left transition cursor-pointer ${
                    selected ? 'bg-[var(--dr-surface)]/80' : 'hover:bg-[var(--dr-surface)]/40'
                  }`}
                >
                  <div className="flex items-baseline gap-5 min-w-0">
                    <span
                      className={`font-mono text-xs ${
                        selected ? 'text-[#FF5A1F] font-semibold' : 'text-[var(--dr-muted)]'
                      }`}
                    >
                      {p.num}
                    </span>
                    <span className="font-display text-lg sm:text-xl font-bold tracking-tight truncate">
                      {p.title}
                    </span>
                  </div>

                  <div className="flex items-center gap-4 shrink-0">
                    <span className="hidden sm:inline font-mono text-xs text-[var(--dr-muted)]">
                      {p.level} · {p.duration}
                    </span>
                    <span
                      className={`font-mono text-xs transition ${
                        selected ? 'text-[#FF5A1F] translate-x-0.5' : 'text-[var(--dr-muted)]'
                      }`}
                    >
                      Launch →
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="lg:col-span-5 lg:sticky lg:top-8 space-y-5 pl-0 lg:pl-4">
            <div className="font-mono text-[11px] uppercase tracking-[0.2em] text-[var(--dr-muted)]">
              Prompt {activeProblem.num} · {activeProblem.level}
            </div>
            <blockquote className="font-display text-2xl font-bold leading-snug text-[var(--dr-ink)]">
              &ldquo;{activeProblem.prompt}&rdquo;
            </blockquote>
            <p className="text-sm text-[var(--dr-muted)] leading-relaxed">
              <span className="font-medium text-[var(--dr-ink)]">What gets probed:</span>{' '}
              {activeProblem.expectation} Hidden requirements stay on the server until you ask.
            </p>
            <button
              type="button"
              onClick={() => startSession(activeProblem.id, activeProblem.prompt)}
              className="inline-flex items-center gap-2 px-5 py-3 rounded-xl bg-[#FF5A1F] text-white font-display font-bold text-xs hover:bg-[#e84b12] transition cursor-pointer"
            >
              Practice {activeProblem.title} →
            </button>
          </div>
        </section>
      </main>

      <footer className="relative z-10 w-full max-w-6xl mx-auto px-6 py-8 border-t border-[var(--dr-border)] flex flex-wrap items-center justify-between gap-4 text-xs text-[var(--dr-muted)]">
        <span>DesignRound · Practice the round before the round.</span>
        <span className="font-mono">Excalidraw Studio + Groq Qwen</span>
      </footer>
    </div>
  );
}
