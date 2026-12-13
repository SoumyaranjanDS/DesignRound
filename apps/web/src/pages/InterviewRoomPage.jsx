import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { io } from 'socket.io-client';
import { api, API_BASE_URL } from '../util/api.js';
import { useCanvasStore } from '../store/useCanvasStore.js';
import { MeetIntroView } from '../components/MeetIntroView.jsx';
import { WhiteboardWorkspace } from '../components/WhiteboardWorkspace.jsx';
import { BrandLogo } from '../components/BrandLogo.jsx';

const STORAGE_KEY = 'designround_active_session';

function formatRemaining(ms) {
  const safe = Math.max(0, Math.floor(ms / 1000));
  const mins = String(Math.floor(safe / 60)).padStart(2, '0');
  const secs = String(safe % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

export function InterviewRoomPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const socketRef = useRef(null);

  const [sessionCreds, setSessionCreds] = useState(null);
  const [sessionView, setSessionView] = useState(null);
  const [stage, setStage] = useState('intro'); // 'intro' | 'workspace' | 'summary'
  const [openingWorkspace, setOpeningWorkspace] = useState(false);
  const [aiStatus, setAiStatus] = useState('speaking');
  const [streamingText, setStreamingText] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [socket, setSocket] = useState(null);

  // Live countdown ticker
  useEffect(() => {
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // Create or resume session on mount
  useEffect(() => {
    let active = true;

    async function initSession() {
      const requestedProblemId = location.state?.problemId;
      const forceNew = Boolean(location.state?.forceNew);

      if (!forceNew) {
        try {
          const savedRaw = sessionStorage.getItem(STORAGE_KEY);
          if (savedRaw) {
            const saved = JSON.parse(savedRaw);
            if (saved?.sessionId && saved?.sessionToken) {
              const res = await api.get(`/api/sessions/${saved.sessionId}`, {
                headers: { 'x-session-token': saved.sessionToken },
              });
              if (!active) return;
              const s = res.data.session;
              if (!s.ended) {
                setSessionCreds(saved);
                setSessionView(s);
                setStage(s.workspaceOpened ? 'workspace' : 'intro');
                setAiStatus('listening');
                return;
              }
            }
          }
        } catch {
          sessionStorage.removeItem(STORAGE_KEY);
        }
      }

      try {
        const res = await api.post('/api/sessions', {
          problemId: requestedProblemId || 'url-shortener',
          durationMin: 45,
        });
        if (!active) return;
        const creds = {
          sessionId: res.data.sessionId,
          sessionToken: res.data.sessionToken,
        };
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(creds));
        setSessionCreds(creds);
        setSessionView(res.data.session);
        setStage(res.data.session.workspaceOpened ? 'workspace' : 'intro');
        setAiStatus('speaking');
      } catch (err) {
        if (!active) return;
        setErrorMsg(
          err?.response?.data?.error ||
            'Could not reach DesignRound API (make sure npm run dev:api is running).'
        );
      }
    }

    initSession();
    return () => {
      active = false;
    };
  }, [location.state?.forceNew, location.state?.problemId]);

  // Connect Socket.IO once session credentials are ready
  useEffect(() => {
    if (!sessionCreds) return undefined;

    const newSocket = io(API_BASE_URL, { withCredentials: true });
    socketRef.current = newSocket;

    newSocket.on('connect', () => {
      setSocket(newSocket);
      useCanvasStore.getState().setSocketConnected(true);
      newSocket.emit('session:join', {
        sessionId: sessionCreds.sessionId,
        sessionToken: sessionCreds.sessionToken,
      });
    });

    newSocket.on('disconnect', () => {
      useCanvasStore.getState().setSocketConnected(false);
    });

    newSocket.on('session:state', (state) => {
      setSessionView(state);
      if (state.ended) {
        setStage('summary');
      } else if (state.workspaceOpened) {
        setStage('workspace');
      }
    });

    newSocket.on('canvas:state', (serverState) => {
      useCanvasStore.getState().setServerState(serverState);
    });

    newSocket.on('phase:changed', (payload) => {
      setSessionView((prev) =>
        prev
          ? {
              ...prev,
              phase: payload.phase,
              phaseStartedAt: payload.phaseStartedAt,
              phaseBudgetMs: payload.budgetMs,
            }
          : prev
      );
    });

    newSocket.on('workspace:open', () => {
      setOpeningWorkspace(true);
      setTimeout(() => {
        setOpeningWorkspace(false);
        setStage('workspace');
      }, 650);
    });

    newSocket.on('interviewer:token', ({ token }) => {
      setAiStatus('speaking');
      setStreamingText((prev) => prev + token);
    });

    newSocket.on('interviewer:done', (payload) => {
      setStreamingText('');
      setAiStatus('listening');
      setSessionView((prev) =>
        prev
          ? {
              ...prev,
              phase: payload.phase,
              phaseStartedAt: payload.phaseStartedAt,
              phaseBudgetMs: payload.phaseBudgetMs,
              workspaceOpened: payload.workspaceOpened,
              tokenUsage: payload.tokenUsage,
              transcript: [
                ...prev.transcript,
                { role: 'interviewer', text: payload.text, t: payload.t },
              ],
            }
          : prev
      );
    });

    newSocket.on('session:ended', (payload) => {
      sessionStorage.removeItem(STORAGE_KEY);
      setSessionView((prev) => ({
        ...(prev || {}),
        ...(payload.session || {}),
        ended: true,
        coverageSummary: payload.coverage,
      }));
      setStage('summary');
    });

    newSocket.on('error', (err) => {
      if (err?.message) setErrorMsg(err.message);
    });

    return () => {
      newSocket.disconnect();
      socketRef.current = null;
    };
  }, [sessionCreds]);

  function handleSendMessage(text) {
    if (!socketRef.current || !sessionCreds) return;
    const now = Date.now();
    setSessionView((prev) =>
      prev
        ? {
            ...prev,
            transcript: [...prev.transcript, { role: 'candidate', text, t: now }],
          }
        : prev
    );
    setAiStatus('thinking');
    setStreamingText('');
    socketRef.current.emit('user:text', { type: 'user_text', text, t: now });
  }

  function handleTogglePause() {
    if (!socketRef.current || !sessionCreds || !sessionView) return;
    const event = sessionView.paused ? 'session:resume' : 'session:pause';
    socketRef.current.emit(event, { sessionId: sessionCreds.sessionId });
  }

  async function handleEndInterview() {
    if (socketRef.current && sessionCreds) {
      socketRef.current.emit('session:end', { sessionId: sessionCreds.sessionId });
    } else if (sessionCreds) {
      await api.post(`/api/sessions/${sessionCreds.sessionId}/end`, null, {
        headers: { 'x-session-token': sessionCreds.sessionToken },
      });
      sessionStorage.removeItem(STORAGE_KEY);
      navigate('/');
    } else {
      navigate('/');
    }
  }

  if (errorMsg && !sessionView) {
    return (
      <div className="min-h-screen bg-[#FBFBF9] text-[#0F1115] flex flex-col items-center justify-center p-6 text-center space-y-4">
        <BrandLogo size="md" />
        <p className="text-sm text-[#FF5A1F] max-w-md">{errorMsg}</p>
        <button
          type="button"
          onClick={() => navigate('/')}
          className="px-5 py-2.5 rounded-xl bg-[#0F1115] text-white text-xs font-medium cursor-pointer"
        >
          Back to Home
        </button>
      </div>
    );
  }

  if (!sessionView) {
    return (
      <div className="min-h-screen bg-[#FBFBF9] text-[#5A606D] flex items-center justify-center font-mono text-xs">
        Joining DesignRound session...
      </div>
    );
  }

  const totalBudgetMs = (sessionView.durationMin || 45) * 60_000;
  const effectiveNow = sessionView.paused && sessionView.pausedAt ? sessionView.pausedAt : nowTick;
  const elapsedMs = Math.max(
    0,
    effectiveNow - sessionView.startedAt - (sessionView.pausedTotalMs || 0)
  );
  const timerLabel = formatRemaining(totalBudgetMs - elapsedMs);

  const lastInterviewerLine =
    [...(sessionView.transcript || [])].reverse().find((m) => m.role === 'interviewer')?.text || '';

  if (stage === 'summary') {
    const cov = sessionView.coverageSummary;
    return (
      <div className="min-h-screen bg-drafting-grid text-[#0F1115] p-6 flex flex-col items-center">
        <div className="w-full max-w-3xl rounded-2xl bg-white border border-[#E4E3DC] p-8 shadow-xl space-y-6 my-8">
          <div className="flex items-center justify-between gap-4">
            <BrandLogo size="sm" cutout="#FFFFFF" />
            <button
              type="button"
              onClick={() => navigate('/')}
              className="px-4 py-2 rounded-xl bg-[#0F1115] text-white text-xs font-medium hover:bg-[#FF5A1F] transition cursor-pointer"
            >
              Back Home
            </button>
          </div>

          <div>
            <div className="font-mono text-xs uppercase tracking-wider text-[#FF5A1F]">
              Round Summary
            </div>
            <h1 className="font-display text-2xl font-bold mt-1">{sessionView.problem?.title}</h1>
            <p className="text-sm text-[#5A606D] mt-1">
              Deterministic rubric coverage: {cov?.totalCovered ?? 0} / {cov?.totalItems ?? 0} items
            </p>
          </div>

          {cov?.phaseScores && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {Object.entries(cov.phaseScores).map(([phaseName, data]) => (
                <div
                  key={phaseName}
                  className="rounded-xl bg-[#FBFBF9] border border-[#E4E3DC] p-3 space-y-1"
                >
                  <div className="font-mono text-[10px] uppercase text-[#5A606D]">{phaseName}</div>
                  <div className="font-display text-lg font-bold">{data.score} / 4</div>
                  <div className="font-mono text-[11px] text-[#5A606D]">
                    {data.covered}/{data.total} covered
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="space-y-2 max-h-64 overflow-y-auto border-t border-[#E4E3DC] pt-4">
            <div className="font-mono text-xs uppercase text-[#5A606D]">Transcript</div>
            {(sessionView.transcript || []).map((m, idx) => (
              <div key={idx} className="text-xs leading-relaxed">
                <span className="font-mono font-bold mr-2 uppercase text-[#FF5A1F]">{m.role}:</span>
                <span>{m.text}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (stage === 'intro') {
    return (
      <MeetIntroView
        problemTitle={sessionView.problem?.title}
        messages={sessionView.transcript}
        streamingText={streamingText}
        aiStatus={aiStatus}
        openingWorkspace={openingWorkspace}
        timerLabel={timerLabel}
        paused={sessionView.paused}
        onTogglePause={handleTogglePause}
        onSendIntroReply={handleSendMessage}
        onOpenBoardManually={() => setStage('workspace')}
        onEndInterview={handleEndInterview}
      />
    );
  }

  return (
    <WhiteboardWorkspace
      socket={socket}
      problemPrompt={sessionView.problem?.prompt}
      phase={sessionView.phase}
      aiStatus={aiStatus}
      lastUtterance={lastInterviewerLine}
      streamingText={streamingText}
      transcript={sessionView.transcript}
      timerLabel={timerLabel}
      paused={sessionView.paused}
      tokenUsage={sessionView.tokenUsage}
      onTogglePause={handleTogglePause}
      onSendMessage={handleSendMessage}
      onEndInterview={handleEndInterview}
    />
  );
}
