import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { io } from 'socket.io-client';
import { api, API_BASE_URL } from '../util/api.js';
import { useCanvasStore } from '../store/useCanvasStore.js';
import { createVoicePlayer } from '../voice/audioPlayer.js';
import { createVoiceController } from '../voice/voiceController.js';
import { PreCallLobby } from '../components/PreCallLobby.jsx';
import { MeetIntroView } from '../components/MeetIntroView.jsx';
import { WhiteboardWorkspace } from '../components/WhiteboardWorkspace.jsx';
import { BrandLogo } from '../components/BrandLogo.jsx';
import { ThemeToggle } from '../components/ThemeToggle.jsx';

const STORAGE_KEY = 'designround_active_session';

const OFFLINE_PREFLIGHT = {
  ok: false,
  requiredTextOk: false,
  requiredVoiceOk: false,
  checks: {
    api: { ok: false, detail: 'API unreachable' },
    llm: { ok: false, detail: 'Unknown' },
    redis: { ok: false, detail: 'Unknown' },
    mongo: { ok: false, detail: 'Unknown' },
    voiceService: { ok: false, detail: 'Unknown' },
    stt: { ok: false, detail: 'Unknown' },
    tts: { ok: false, detail: 'Unknown' },
  },
};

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
  const playerRef = useRef(null);
  const voiceRef = useRef(null);
  const clockOffsetRef = useRef(0);

  const [sessionCreds, setSessionCreds] = useState(null);
  const [sessionView, setSessionView] = useState(null);
  const [stage, setStage] = useState('lobby'); // 'lobby' | 'call' | 'workspace' | 'summary'
  const [openingWorkspace, setOpeningWorkspace] = useState(false);
  const [aiStatus, setAiStatus] = useState('listening');
  const [streamingText, setStreamingText] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [socket, setSocket] = useState(null);

  const [micEnabled, setMicEnabled] = useState(false);
  const [micChecked, setMicChecked] = useState(false);
  const [micChecking, setMicChecking] = useState(false);
  const [micError, setMicError] = useState('');
  const [micLevel, setMicLevel] = useState(0);
  const [userSpeaking, setUserSpeaking] = useState(false);
  const [headsetMode, setHeadsetMode] = useState(false);
  const [pttMode, setPttMode] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState('');
  const [preflight, setPreflight] = useState(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [reconnectBanner, setReconnectBanner] = useState('');
  const retriedTtsRef = useRef(new Set());
  const stageRef = useRef(stage);
  const wasDisconnectedRef = useRef(false);

  async function refreshPreflight() {
    setPreflightLoading(true);
    try {
      const res = await api.get('/api/preflight');
      setPreflight(res.data);
    } catch {
      setPreflight(OFFLINE_PREFLIGHT);
    } finally {
      setPreflightLoading(false);
    }
  }

  useEffect(() => {
    let active = true;
    api
      .get('/api/preflight')
      .then((res) => {
        if (active) setPreflight(res.data);
      })
      .catch(() => {
        if (active) setPreflight(OFFLINE_PREFLIGHT);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    stageRef.current = stage;
  }, [stage]);

  // Safety watchdog: never allow the input bar to stay stuck disabled in 'thinking'
  useEffect(() => {
    if (aiStatus !== 'thinking') return undefined;
    const id = setTimeout(() => {
      setAiStatus((prev) => (prev === 'thinking' ? 'listening' : prev));
      setVoiceNotice((prev) => prev || 'Response timed out — ready for your next message.');
    }, 15_000);
    return () => clearTimeout(id);
  }, [aiStatus]);

  // Live countdown ticker
  useEffect(() => {
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // Optional Spacebar push-to-talk shortcut (only active when pttMode is toggled on)
  useEffect(() => {
    if (!pttMode || !micEnabled || stage === 'lobby' || stage === 'summary') return undefined;

    function isTypingTarget(target) {
      if (!target) return false;
      const tag = target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable) return true;
      return Boolean(target.closest?.('.excalidraw-wysiwyg'));
    }

    function onKeyDown(e) {
      if (e.code === 'Space' && !e.repeat && !isTypingTarget(e.target)) {
        e.preventDefault();
        voiceRef.current?.startPushToTalk();
      }
    }

    function onKeyUp(e) {
      if (e.code === 'Space' && !isTypingTarget(e.target)) {
        voiceRef.current?.stopPushToTalk();
      }
    }

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [pttMode, micEnabled, stage]);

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
                if (s.workspaceOpened) {
                  setStage('workspace');
                } else if ((s.transcript?.length || 0) > 1) {
                  setStage('call');
                } else {
                  setStage('lobby');
                }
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
        setStage('lobby');
        setAiStatus('listening');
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

  // Connect Socket.IO + Web Audio voice player/controller once session credentials are ready
  useEffect(() => {
    if (!sessionCreds) return undefined;

    const player = createVoicePlayer({
      onPlaybackChange: (playing) => {
        if (!playing) {
          socketRef.current?.emit('playback:done');
        }
        setAiStatus((prev) => {
          if (playing) return 'speaking';
          return prev === 'speaking' ? 'listening' : prev;
        });
      },
      onAudioStart: (meta) => {
        if (!meta?.isAck) {
          socketRef.current?.emit('playback:started', {
            seq: meta?.seq ?? 0,
            playedAt: meta?.playedAt || Date.now(),
          });
        }
      },
      onCaptionFallback: (payload) => {
        setAiStatus((prev) => (prev === 'speaking' ? 'listening' : prev));
        setVoiceNotice('Voice unavailable — showing captions & retrying same voice');
        const key = `${payload.seq ?? 0}:${payload.text || ''}`;
        if (payload.retryable && !payload.retried && !retriedTtsRef.current.has(key)) {
          retriedTtsRef.current.add(key);
          setTimeout(() => {
            socketRef.current?.emit('tts:retry', {
              text: payload.text,
              seq: payload.seq ?? 0,
            });
          }, 650);
        }
      },
    });
    playerRef.current = player;

    const newSocket = io(API_BASE_URL, {
      withCredentials: true,
      auth: {
        sessionId: sessionCreds.sessionId,
        sessionToken: sessionCreds.sessionToken,
      },
    });
    socketRef.current = newSocket;

    const voice = createVoiceController({
      socket: newSocket,
      player,
      getClockNow: () => Math.round(performance.now() - clockOffsetRef.current),
      getLastDrawT: () => useCanvasStore.getState().lastDrawT,
      onBeforeSendAudio: () => {
        const flushFn = useCanvasStore.getState().flushCanvasFn;
        flushFn?.();
      },
      onMicLevel: (rms) => setMicLevel(rms),
      onUserSpeechStart: () => setUserSpeaking(true),
      onUserSpeechCancel: () => setUserSpeaking(false),
      onUserSpeechEnd: () => {
        setUserSpeaking(false);
        setAiStatus('thinking');
      },
      onBargeIn: () => {
        setStreamingText('');
        setAiStatus('listening');
      },
      onError: (msg) => setMicError(msg),
    });
    voice.setTransmitEnabled(false);
    voiceRef.current = voice;

    clockOffsetRef.current = performance.now() - Date.now();

    function syncClock() {
      const t0 = performance.now();
      newSocket.emit('ping:sync', (res) => {
        if (typeof res?.serverTime === 'number') {
          const t1 = performance.now();
          clockOffsetRef.current = (t0 + t1) / 2 - res.serverTime;
        }
      });
    }

    newSocket.on('connect', () => {
      setSocket(newSocket);
      useCanvasStore.getState().setSocketConnected(true);
      syncClock();
      newSocket.emit('session:join', {
        sessionId: sessionCreds.sessionId,
        sessionToken: sessionCreds.sessionToken,
      });
      if (wasDisconnectedRef.current) {
        wasDisconnectedRef.current = false;
        setReconnectBanner('Reconnected — interview session restored.');
        setTimeout(() => {
          setReconnectBanner((prev) =>
            prev.startsWith('Reconnected') ? '' : prev
          );
        }, 3500);
      }
    });

    newSocket.on('disconnect', () => {
      wasDisconnectedRef.current = true;
      useCanvasStore.getState().setSocketConnected(false);
      setReconnectBanner('Connection lost — reconnecting and restoring session...');
      setAiStatus((prev) => (prev === 'thinking' ? 'listening' : prev));
    });

    newSocket.on('session:state', (state) => {
      setSessionView(state);
      if (state.tokenUsage) {
        useCanvasStore.getState().setTokenUsage(state.tokenUsage);
      }
      if (state.sessionLog) {
        useCanvasStore.getState().setSessionLog(state.sessionLog);
        if (Array.isArray(state.sessionLog.turnLogs)) {
          useCanvasStore.getState().setTurnLogs(state.sessionLog.turnLogs);
        }
      }
      if (state.ended) {
        voice.setTransmitEnabled(false);
        setStage('summary');
      } else if (state.workspaceOpened) {
        voice.setTransmitEnabled(true);
        setStage('workspace');
      } else if (stageRef.current === 'lobby') {
        voice.setTransmitEnabled(false);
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
      }, 900);
    });

    newSocket.on('speech:empty', () => {
      setAiStatus((prev) => (prev === 'thinking' ? 'listening' : prev));
    });

    newSocket.on('speech:transcript', (payload) => {
      const text = payload?.alignedText || payload?.text;
      if (!text) return;
      setSessionView((prev) =>
        prev
          ? {
              ...prev,
              transcript: [
                ...prev.transcript,
                { role: 'candidate', text, t: payload.t || Date.now() },
              ],
            }
          : prev
      );
    });

    newSocket.on('interviewer:token', ({ token }) => {
      setAiStatus('speaking');
      setStreamingText((prev) => prev + token);
    });

    newSocket.on('interviewer:audio', (payload) => {
      if (payload?.audioBase64) {
        setVoiceNotice('');
      }
      player.enqueue(payload);
    });

    newSocket.on('interviewer:aborted', () => {
      player.stopImmediately();
      setStreamingText('');
      setAiStatus('listening');
    });

    newSocket.on('interviewer:floor', (payload) => {
      if (
        payload?.status === 'no_reply' ||
        payload?.status === 'waiting_floor' ||
        payload?.status === 'waiting_continuation' ||
        payload?.status === 'error'
      ) {
        setStreamingText('');
        setAiStatus('listening');
      }
      if (payload?.phase) {
        setSessionView((prev) => (prev ? { ...prev, phase: payload.phase } : prev));
      }
    });

    newSocket.on('turn:timings', (timings) => {
      if (timings) {
        useCanvasStore.getState().setLastTimings(timings);
      }
    });

    newSocket.on('turn:log', (log) => {
      if (log) {
        useCanvasStore.getState().appendTurnLog(log);
      }
    });

    newSocket.on('interviewer:done', (payload) => {
      setStreamingText('');
      if (!player.isPlaying()) {
        setAiStatus('listening');
      }
      if (payload.tokenUsage) {
        useCanvasStore.getState().setTokenUsage(payload.tokenUsage);
      }
      if (payload.timings) {
        useCanvasStore.getState().setLastTimings(payload.timings);
      }
      setSessionView((prev) =>
        prev
          ? {
              ...prev,
              phase: payload.phase,
              phaseStartedAt: payload.phaseStartedAt,
              phaseBudgetMs: payload.phaseBudgetMs,
              workspaceOpened: payload.workspaceOpened,
              tokenUsage: payload.tokenUsage,
              transcript: payload.text
                ? [
                    ...prev.transcript,
                    {
                      role: 'interviewer',
                      text: payload.text,
                      t: payload.t,
                      ...(payload.interrupted ? { interrupted: true } : {}),
                    },
                  ]
                : prev.transcript,
            }
          : prev
      );
    });

    newSocket.on('session:ended', (payload) => {
      player.stopImmediately();
      voice.stop();
      setMicEnabled(false);
      sessionStorage.removeItem(STORAGE_KEY);
      if (payload?.sessionLog) {
        useCanvasStore.getState().setSessionLog(payload.sessionLog);
      }
      setSessionView((prev) => ({
        ...(prev || {}),
        ...(payload.session || {}),
        ended: true,
        coverageSummary: payload.coverage,
        detailedFeedback: payload.detailedFeedback || payload.session?.detailedFeedback || null,
        sessionLog: payload.sessionLog || payload.session?.sessionLog || prev?.sessionLog || null,
      }));
      setStage('summary');
    });

    newSocket.on('error', (err) => {
      setAiStatus((prev) => (prev === 'thinking' ? 'listening' : prev));
      if (err?.message) {
        setErrorMsg(err.message);
        setVoiceNotice(err.message);
      }
    });

    return () => {
      voice.stop();
      player.destroy();
      newSocket.disconnect();
      socketRef.current = null;
      playerRef.current = null;
      voiceRef.current = null;
    };
  }, [sessionCreds]);

  async function handleRunMicCheck() {
    if (!voiceRef.current) return;
    setMicError('');
    setMicChecking(true);
    voiceRef.current.setTransmitEnabled(false);
    voiceRef.current.setHeadsetMode(headsetMode);
    const ok = await voiceRef.current.start();
    setMicChecking(false);
    if (ok) {
      setMicChecked(true);
      setMicEnabled(true);
    }
  }

  async function handleJoinCall(withVoice) {
    playerRef.current?.unlock?.();
    if (!withVoice) {
      voiceRef.current?.setTransmitEnabled(false);
      if (micEnabled) {
        await voiceRef.current?.stop();
        setMicEnabled(false);
      }
    } else {
      voiceRef.current?.setTransmitEnabled(true);
      voiceRef.current?.setHeadsetMode(headsetMode);
      const ok = await voiceRef.current?.start();
      setMicEnabled(Boolean(ok));
    }
    setStage('call');
    if (withVoice) {
      setAiStatus('speaking');
    }
    socketRef.current?.emit('call:join', { voiceEnabled: withVoice });
  }

  async function handleToggleMic() {
    if (!voiceRef.current) return;
    if (micEnabled) {
      voiceRef.current.setTransmitEnabled(false);
      await voiceRef.current.stop();
      setMicEnabled(false);
      setUserSpeaking(false);
    } else {
      voiceRef.current.setTransmitEnabled(stage !== 'lobby');
      voiceRef.current.setHeadsetMode(headsetMode);
      const ok = await voiceRef.current.start();
      setMicEnabled(ok);
      if (ok) setMicChecked(true);
    }
  }

  function handleToggleHeadset() {
    const next = !headsetMode;
    setHeadsetMode(next);
    voiceRef.current?.setHeadsetMode(next);
  }

  function handleTogglePttMode() {
    const next = !pttMode;
    setPttMode(next);
    voiceRef.current?.setPushToTalkMode(next);
  }

  function handleStopSpeaking() {
    playerRef.current?.stopImmediately();
    socketRef.current?.emit('barge_in', { t: Date.now() });
    setStreamingText('');
    setAiStatus('listening');
  }

  function handleSendMessage(text) {
    if (!socketRef.current || !sessionCreds) return;
    if (!socketRef.current.connected) {
      setVoiceNotice('Connection lost — reconnecting to DesignRound server...');
      return;
    }
    playerRef.current?.unlock?.();
    const now = Date.now();
    setVoiceNotice('');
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
    socketRef.current.emit('user:text', {
      type: 'user_text',
      text,
      t: now,
      voiceEnabled: micEnabled,
    });
  }

  function handleTogglePause() {
    if (!socketRef.current || !sessionCreds || !sessionView) return;
    const event = sessionView.paused ? 'session:resume' : 'session:pause';
    socketRef.current.emit(event, { sessionId: sessionCreds.sessionId });
  }

  async function handleEndInterview() {
    playerRef.current?.stopImmediately();
    await voiceRef.current?.stop();
    setMicEnabled(false);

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
      <div className="min-h-screen bg-[var(--dr-canvas)] text-[var(--dr-ink)] flex flex-col items-center justify-center p-6 text-center space-y-4">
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
      <div className="min-h-screen bg-[var(--dr-canvas)] text-[var(--dr-muted)] flex items-center justify-center font-mono text-xs">
        Preparing DesignRound room...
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

  if (stage === 'lobby') {
    return (
      <PreCallLobby
        problemTitle={sessionView.problem?.title}
        micChecked={micChecked}
        micChecking={micChecking}
        micLevel={micLevel}
        micError={micError}
        headsetMode={headsetMode}
        preflight={preflight}
        preflightLoading={preflightLoading}
        onRefreshPreflight={refreshPreflight}
        onRunMicCheck={handleRunMicCheck}
        onToggleHeadset={handleToggleHeadset}
        onJoinWithVoice={() => handleJoinCall(true)}
        onJoinTextOnly={() => handleJoinCall(false)}
        onLeave={() => {
          voiceRef.current?.stop();
          sessionStorage.removeItem(STORAGE_KEY);
          navigate('/');
        }}
      />
    );
  }

  if (stage === 'summary') {
    const cov = sessionView.coverageSummary;
    const fb = sessionView.detailedFeedback;
    return (
      <div className="min-h-screen bg-drafting-grid text-[var(--dr-ink)] p-6 flex flex-col items-center">
        <div className="w-full max-w-4xl rounded-2xl bg-[var(--dr-surface)] border border-[var(--dr-border)] p-8 shadow-xl space-y-7 my-8">
          <div className="flex items-center justify-between gap-4">
            <BrandLogo size="sm" />
            <div className="flex items-center gap-2.5">
              <ThemeToggle />
              {(sessionView.sessionLog || sessionView.transcript) && (
                <button
                  type="button"
                  onClick={() => {
                    const data = sessionView.sessionLog || {
                      sessionId: sessionView.sessionId,
                      problemId: sessionView.problem?.id,
                      transcript: sessionView.transcript,
                      tokenUsage: sessionView.tokenUsage,
                      turnLogs: useCanvasStore.getState().turnLogs,
                    };
                    const blob = new Blob([JSON.stringify(data, null, 2)], {
                      type: 'application/json',
                    });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `designround-session-${sessionView.sessionId || 'log'}.json`;
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                  className="px-3.5 py-2 rounded-xl border border-[var(--dr-border)] text-xs font-mono hover:border-[#FF5A1F] transition cursor-pointer"
                >
                  Export Session JSON
                </button>
              )}
              <button
                type="button"
                onClick={() => navigate('/')}
                className="px-4 py-2 rounded-xl bg-[#FF5A1F] text-white text-xs font-medium hover:bg-[#e84b12] transition cursor-pointer"
              >
                Start Another Round
              </button>
            </div>
          </div>

          <div className="space-y-2">
            <div className="font-mono text-xs uppercase tracking-wider text-[#FF5A1F]">
              Interview Feedback Report
            </div>
            <h1 className="font-display text-2xl font-bold">{sessionView.problem?.title}</h1>
            {fb?.overallSummary && (
              <p className="text-sm text-[var(--dr-muted)] leading-relaxed">{fb.overallSummary}</p>
            )}
          </div>

          {fb && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 p-4 space-y-2">
                <div className="font-mono text-[11px] uppercase font-bold text-emerald-500">
                  Strengths
                </div>
                <ul className="space-y-1.5 text-xs text-[var(--dr-ink)] list-disc pl-4">
                  {(fb.strengths || []).map((s, i) => (
                    <li key={i}>{s}</li>
                  ))}
                </ul>
              </div>

              <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-4 space-y-2">
                <div className="font-mono text-[11px] uppercase font-bold text-amber-500">
                  Areas to Improve
                </div>
                <ul className="space-y-1.5 text-xs text-[var(--dr-ink)] list-disc pl-4">
                  {(fb.areasToImprove || []).map((s, i) => (
                    <li key={i}>{s}</li>
                  ))}
                </ul>
              </div>

              <div className="rounded-xl bg-[#FF5A1F]/10 border border-[#FF5A1F]/30 p-4 space-y-2">
                <div className="font-mono text-[11px] uppercase font-bold text-[#FF5A1F]">
                  Recommendations
                </div>
                <ul className="space-y-1.5 text-xs text-[var(--dr-ink)] list-disc pl-4">
                  {(fb.recommendations || []).map((s, i) => (
                    <li key={i}>{s}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {cov?.phaseScores && (
            <div className="space-y-2">
              <div className="font-mono text-xs uppercase text-[var(--dr-muted)]">
                Coverage Breakdown ({cov.totalCovered} / {cov.totalItems} signals observed)
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                {Object.entries(cov.phaseScores).map(([phaseName, data]) => (
                  <div
                    key={phaseName}
                    className="rounded-xl bg-[var(--dr-canvas)] border border-[var(--dr-border)] p-3 space-y-1"
                  >
                    <div className="font-mono text-[10px] uppercase text-[var(--dr-muted)]">
                      {phaseName}
                    </div>
                    <div className="font-display text-lg font-bold">{data.score} / 4</div>
                    <div className="font-mono text-[11px] text-[var(--dr-muted)]">
                      {data.covered}/{data.total} covered
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {fb?.evidenceQuotes?.length > 0 && (
            <div className="space-y-2 border-t border-[var(--dr-border)] pt-4">
              <div className="font-mono text-xs uppercase text-[var(--dr-muted)]">
                Evidence Quotes
              </div>
              <div className="space-y-2">
                {fb.evidenceQuotes.map((q, idx) => (
                  <div
                    key={idx}
                    className="rounded-lg bg-[var(--dr-canvas)] border border-[var(--dr-border)] px-3.5 py-2.5 text-xs"
                  >
                    <span className="font-medium text-[var(--dr-ink)]">
                      &ldquo;{q.quote}&rdquo;
                    </span>
                    <span className="ml-2 font-mono text-[10px] text-[var(--dr-muted)]">
                      — {q.context}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-2 max-h-64 overflow-y-auto border-t border-[var(--dr-border)] pt-4">
            <div className="font-mono text-xs uppercase text-[var(--dr-muted)]">
              Full Transcript
            </div>
            {(sessionView.transcript || []).map((m, idx) => (
              <div key={idx} className="text-xs leading-relaxed">
                <span className="font-mono font-bold mr-2 uppercase text-[#FF5A1F]">{m.role}:</span>
                <span>{m.text}</span>
                {m.interrupted && (
                  <span className="ml-1.5 font-mono text-[10px] text-[var(--dr-muted)]">
                    [interrupted]
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (stage === 'call') {
    return (
      <>
        {reconnectBanner && (
          <div className="fixed top-3 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full bg-[#FF5A1F] text-white font-mono text-xs shadow-lg">
            {reconnectBanner}
          </div>
        )}
        <MeetIntroView
          problemTitle={sessionView.problem?.title}
          flowStage={sessionView.flowStage || 'warmup_intro'}
          messages={sessionView.transcript}
          streamingText={streamingText}
          aiStatus={aiStatus}
          openingWorkspace={openingWorkspace}
          timerLabel={timerLabel}
          paused={sessionView.paused}
          micEnabled={micEnabled}
          userSpeaking={userSpeaking}
          micLevel={micLevel}
          headsetMode={headsetMode}
          pttMode={pttMode}
          voiceNotice={voiceNotice}
          onToggleMic={handleToggleMic}
          onToggleHeadset={handleToggleHeadset}
          onTogglePttMode={handleTogglePttMode}
          onStartPtt={() => voiceRef.current?.startPushToTalk()}
          onStopPtt={() => voiceRef.current?.stopPushToTalk()}
          onFlushSpeech={() => voiceRef.current?.flushTurn()}
          onStopSpeaking={handleStopSpeaking}
          onTogglePause={handleTogglePause}
          onSendIntroReply={handleSendMessage}
          onOpenBoardManually={() => setStage('workspace')}
          onEndInterview={handleEndInterview}
        />
      </>
    );
  }

  return (
    <>
      {reconnectBanner && (
        <div className="fixed top-3 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full bg-[#FF5A1F] text-white font-mono text-xs shadow-lg">
          {reconnectBanner}
        </div>
      )}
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
        micEnabled={micEnabled}
        userSpeaking={userSpeaking}
        headsetMode={headsetMode}
        pttMode={pttMode}
        voiceNotice={voiceNotice}
        onToggleMic={handleToggleMic}
        onToggleHeadset={handleToggleHeadset}
        onTogglePttMode={handleTogglePttMode}
        onStartPtt={() => voiceRef.current?.startPushToTalk()}
        onStopPtt={() => voiceRef.current?.stopPushToTalk()}
        onFlushSpeech={() => voiceRef.current?.flushTurn()}
        onStopSpeaking={handleStopSpeaking}
        onTogglePause={handleTogglePause}
        onSendMessage={handleSendMessage}
        onEndInterview={handleEndInterview}
      />
    </>
  );
}
