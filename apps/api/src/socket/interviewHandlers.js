import { SocketPayloads } from '@designround/shared';
import { logger } from '../../config/logger.js';
import {
  getClassifierSnapshot,
  processChangeBatch,
  processCursorDwell,
  processDiagramCommit,
} from '../canvas/classifier.js';
import { alignDeixis } from '../engine/deixis.js';
import { getPhaseBudgetMs, SILENCE_NUDGE_MS } from '../engine/director.js';
import { decideNaturalAction, maybeRecordIntervalNote } from '../engine/naturalFlow.js';
import { getPhaseRubricItems } from '../engine/rubric.js';
import { pauseSession, resumeSession } from '../engine/sessionState.js';
import { assembleCandidateTurn } from '../engine/turnAssembler.js';
import { evaluateCandidateTurn } from '../llm/evaluator.js';
import { generateInterviewerReply } from '../llm/interviewer.js';
import { toPublicSessionView } from '../sessions/sessionStore.js';
import { transcribeAudioTurn } from '../voice/stt.js';
import { createSentenceSplitter, synthesizeSentence } from '../voice/tts.js';

function syncClassifierToSession(record, nowT) {
  const snap = getClassifierSnapshot(record.classifier, nowT);
  record.sessionState.graph = snap.graph;
  record.sessionState.revisionHistory = snap.revisions.map((r) => ({
    replaced: r.replaced,
    with: r.with,
    t: r.t,
  }));

  for (const probe of snap.pendingProbes) {
    const exists = record.sessionState.pendingProbes.some(
      (p) => p.text === probe.text && p.source === probe.source
    );
    if (!exists) {
      record.sessionState.pendingProbes.push({ ...probe });
    }
  }
  return snap;
}

/**
 * Registers full M2+M4+M5 Socket.IO interview lifecycle, canvas pipeline,
 * audio STT/TTS, deixis alignment, and barge-in handlers.
 */
export function registerInterviewHandlers(
  io,
  {
    problemBank,
    sessionStore,
    evaluator = evaluateCandidateTurn,
    interviewer = generateInterviewerReply,
    transcriber = transcribeAudioTurn,
    synthesizer = synthesizeSentence,
    silenceCheckIntervalMs = 5000,
  }
) {
  const sessionLocks = new Map();
  const activeSilenceWatchers = new Map();
  const activeAbortControllers = new Map();

  function withSessionLock(sessionId, fn) {
    const prev = sessionLocks.get(sessionId) || Promise.resolve();
    const next = prev.then(fn, fn);
    sessionLocks.set(sessionId, next);
    return next;
  }

  async function emitInterviewerResponse({
    roomId,
    record,
    problem,
    directive,
    turnRecordText,
    prevPhase,
    prevWorkspaceOpened,
    voiceEnabled = false,
  }) {
    const { sessionState } = record;
    const sessionId = sessionState.sessionId;
    record.lastVoiceEnabled = voiceEnabled;
    if (voiceEnabled) {
      record.isPlayingAudio = true;
    }

    // Abort any leftover active stream for this session
    activeAbortControllers.get(sessionId)?.abort();
    const abortController = new AbortController();
    activeAbortControllers.set(sessionId, abortController);

    let openedDuringReply = !prevWorkspaceOpened && sessionState.workspaceOpened;
    if (sessionState.phase !== prevPhase) {
      io.to(roomId).emit('phase:changed', {
        phase: sessionState.phase,
        phaseStartedAt: sessionState.phaseStartedAt,
        budgetMs: getPhaseBudgetMs(sessionState.phase, sessionState.durationMin),
      });
    }

    if (openedDuringReply) {
      io.to(roomId).emit('workspace:open', {
        phase: sessionState.phase,
        reason: directive.meta?.reason || 'intro_complete',
      });
    }

    const sentenceSplitter = createSentenceSplitter();
    let ttsQueue = Promise.resolve();
    let audioSeq = 0;

    function queueTtsSentence(sentence) {
      if (!voiceEnabled || abortController.signal.aborted) return;
      const seq = audioSeq;
      audioSeq += 1;
      ttsQueue = ttsQueue.then(async () => {
        if (abortController.signal.aborted) return;
        const audio = await synthesizer({
          text: sentence,
          signal: abortController.signal,
        });
        if (!audio || abortController.signal.aborted) return;
        io.to(roomId).emit('interviewer:audio', {
          ...audio,
          seq,
        });
      });
    }

    const replyText = await interviewer({
      directive,
      sessionState,
      problem,
      turnRecordText,
      abortSignal: abortController.signal,
      onOpenWorkspace: () => {
        if (sessionState.workspaceOpened) return;
        sessionState.flowStage = 'design';
        sessionState.phase = 'high_level';
        sessionState.phaseStartedAt = Date.now();
        sessionState.workspaceOpened = true;
        openedDuringReply = true;
      },
      onToken: (token) => {
        if (abortController.signal.aborted) return;
        io.to(roomId).emit('interviewer:token', { token });
        if (voiceEnabled) {
          for (const sentence of sentenceSplitter.push(token)) {
            queueTtsSentence(sentence);
          }
        }
      },
      onFallback: (fallbackText) => {
        if (abortController.signal.aborted) return;
        io.to(roomId).emit('interviewer:token', { token: `${fallbackText} ` });
        if (voiceEnabled) {
          queueTtsSentence(fallbackText);
        }
      },
    });

    if (voiceEnabled && !abortController.signal.aborted) {
      for (const tailSentence of sentenceSplitter.flush()) {
        queueTtsSentence(tailSentence);
      }
    }

    await ttsQueue;
    if (activeAbortControllers.get(sessionId) === abortController) {
      activeAbortControllers.delete(sessionId);
    }

    const doneT = Date.now();
    const wasInterrupted = abortController.signal.aborted;

    // Reset silence timer after AI finishes responding so candidate gets full thinking time
    sessionState.lastCandidateActivityT = doneT;
    if (wasInterrupted || !voiceEnabled) {
      record.isPlayingAudio = false;
    }

    if (replyText) {
      sessionState.transcript.push({
        role: 'interviewer',
        text: replyText,
        t: doneT,
        ...(wasInterrupted ? { interrupted: true } : {}),
      });
    }

    await sessionStore.persist(sessionId);

    if (
      openedDuringReply &&
      prevWorkspaceOpened === false &&
      directive.meta?.openWorkspace !== true
    ) {
      if (sessionState.phase !== prevPhase) {
        io.to(roomId).emit('phase:changed', {
          phase: sessionState.phase,
          phaseStartedAt: sessionState.phaseStartedAt,
          budgetMs: getPhaseBudgetMs(sessionState.phase, sessionState.durationMin),
        });
      }
      io.to(roomId).emit('workspace:open', {
        phase: sessionState.phase,
        reason: 'ai_natural_transition',
      });
    }

    io.to(roomId).emit('interviewer:done', {
      text: replyText,
      t: doneT,
      interrupted: wasInterrupted,
      phase: sessionState.phase,
      phaseStartedAt: sessionState.phaseStartedAt,
      phaseBudgetMs: getPhaseBudgetMs(sessionState.phase, sessionState.durationMin),
      directiveIntent: directive.intent,
      workspaceOpened: sessionState.workspaceOpened,
      tokenUsage: sessionState.tokenUsage,
    });
  }

  async function processCandidateTurn({
    sessionId,
    rawText,
    speechSegment = null,
    voiceEnabled = false,
  }) {
    const record = await sessionStore.load(sessionId);
    if (!record || record.ended) return;

    const problem = problemBank.getById(record.problemId);
    if (!problem) return;

    const nowMs = Date.now();
    const { sessionState } = record;
    if (sessionState.paused) {
      resumeSession(sessionState, nowMs);
    }

    const silenceBeforeSec = Math.max(0, (nowMs - sessionState.lastCandidateActivityT) / 1000);
    const durationSec = Math.max(0, (nowMs - record.turnStartT) / 1000);

    const turnDwells = record.turnDwells || [];
    const turnOps = record.turnOps || [];

    // M5: Align deictic words with cursor dwells / draw events when word timestamps exist
    const alignedText = speechSegment
      ? alignDeixis({
          speechSegment,
          dwells: turnDwells,
          changeOps: turnOps,
          graph: sessionState.graph,
        })
      : rawText;

    const lastInterviewerLine =
      [...sessionState.transcript].reverse().find((m) => m.role === 'interviewer')?.text || '';

    sessionState.lastCandidateActivityT = nowMs;
    record.nudgedForCurrentSilence = false;
    sessionState.transcript.push({
      role: 'candidate',
      text: alignedText,
      t: nowMs,
    });

    const turn = assembleCandidateTurn({
      text: alignedText,
      durationSec,
      silenceBeforeSec,
      dwells: turnDwells,
      commit: record.pendingCommit,
      prevGraph: record.prevCommittedGraph,
      graph: sessionState.graph,
    });

    const allPhaseItemsMap = getPhaseRubricItems(problem);
    const uncoveredItems =
      sessionState.flowStage === 'design'
        ? Object.values(allPhaseItemsMap)
            .flat()
            .filter((it) => !sessionState.rubric[it.id]?.covered)
        : [];

    const evalContext = lastInterviewerLine
      ? `Interviewer just asked: ${lastInterviewerLine}\n${turn.recordText}`
      : turn.recordText;

    const evalResult =
      sessionState.flowStage === 'design'
        ? await evaluator({
            turnRecordText: evalContext,
            phaseItems: uncoveredItems,
            expectedComponents: problem.expectedComponents,
            sessionState,
          })
        : { covered: [], decisions: [], factualErrors: [], askedQuestion: null };

    for (const item of evalResult.covered || []) {
      if (sessionState.rubric[item.id] && !sessionState.rubric[item.id].covered) {
        sessionState.rubric[item.id] = {
          covered: true,
          t: nowMs,
          quote: item.quote || '',
        };
      }
    }

    if (evalResult.askedQuestion && String(evalResult.askedQuestion).trim().length > 0) {
      sessionState.clarifyingQuestionsCount = (sessionState.clarifyingQuestionsCount || 0) + 1;
      if (
        sessionState.clarifyingQuestionsCount >= 3 &&
        sessionState.rubric.clarifying_questions &&
        !sessionState.rubric.clarifying_questions.covered
      ) {
        sessionState.rubric.clarifying_questions = {
          covered: true,
          t: nowMs,
          quote: evalResult.askedQuestion,
        };
      }
    }

    for (const dec of evalResult.decisions || []) {
      sessionState.decisions.push({ what: dec.what, reason: dec.reason, t: nowMs });
    }

    maybeRecordIntervalNote(sessionState, {
      evalResult,
      turnSummary: alignedText.slice(0, 140),
      nowMs,
    });

    const prevPhase = sessionState.phase;
    const prevWorkspaceOpened = sessionState.workspaceOpened;

    const directive = decideNaturalAction(sessionState, {
      factualErrors: evalResult.factualErrors || [],
      askedQuestion: evalResult.askedQuestion || null,
      candidateText: alignedText,
      candidatePaused: true,
      nowMs,
      problem,
      voiceEnabled,
    });

    record.turnDwells = [];
    record.turnOps = [];
    record.pendingCommit = null;
    record.turnStartT = nowMs;

    await emitInterviewerResponse({
      roomId: sessionId,
      record,
      problem,
      directive,
      turnRecordText: turn.recordText,
      prevPhase,
      prevWorkspaceOpened,
      voiceEnabled,
    });
  }

  function ensureSilenceWatcher(sessionId) {
    if (activeSilenceWatchers.has(sessionId) || silenceCheckIntervalMs <= 0) return;

    const timer = setInterval(async () => {
      const roomSockets = io.sockets.adapter.rooms.get(sessionId);
      if (!roomSockets || roomSockets.size === 0) {
        clearInterval(timer);
        activeSilenceWatchers.delete(sessionId);
        return;
      }

      const record = await sessionStore.load(sessionId);
      if (
        !record ||
        record.ended ||
        record.sessionState.paused ||
        record.isPlayingAudio ||
        record.userSpeaking ||
        activeAbortControllers.has(sessionId)
      ) {
        return;
      }

      const nowMs = Date.now();
      const silentMs = nowMs - record.sessionState.lastCandidateActivityT;
      const thresholdMs = record.lastVoiceEnabled ? 35_000 : SILENCE_NUDGE_MS;
      if (
        !record.nudgedForCurrentSilence &&
        silentMs > thresholdMs &&
        nowMs - record.lastSilenceNudgeAt > thresholdMs
      ) {
        record.lastSilenceNudgeAt = nowMs;
        record.nudgedForCurrentSilence = true;
        await withSessionLock(sessionId, async () => {
          const problem = problemBank.getById(record.problemId);
          if (!problem || record.ended || record.sessionState.paused) return;
          const prevPhase = record.sessionState.phase;
          const prevWorkspace = record.sessionState.workspaceOpened;
          const directive = decideNaturalAction(record.sessionState, {
            isSilenceNudge: true,
            nowMs,
            problem,
            voiceEnabled: Boolean(record.lastVoiceEnabled),
          });
          await emitInterviewerResponse({
            roomId: sessionId,
            record,
            problem,
            directive,
            turnRecordText: `Silence duration: ${Math.round(silentMs / 1000)} s`,
            prevPhase,
            prevWorkspaceOpened: prevWorkspace,
            voiceEnabled: Boolean(record.lastVoiceEnabled),
          });
        });
      }
    }, silenceCheckIntervalMs);

    activeSilenceWatchers.set(sessionId, timer);
  }

  io.on('connection', (socket) => {
    let authedSessionId = null;
    let eventWindowStart = Date.now();
    let eventCount = 0;

    function allowRate() {
      const now = Date.now();
      if (now - eventWindowStart > 10_000) {
        eventWindowStart = now;
        eventCount = 0;
      }
      eventCount += 1;
      if (eventCount > 120) {
        socket.emit('error', { message: 'Rate limit exceeded' });
        return false;
      }
      return true;
    }

    socket.on('ping:sync', (cb) => {
      if (typeof cb === 'function') {
        cb({ serverTime: Date.now() });
      }
    });

    socket.on('session:join', async (payload) => {
      if (!allowRate()) return;
      const parsed = SocketPayloads.sessionJoin.safeParse(payload);
      if (!parsed.success) {
        socket.emit('error', { message: 'Invalid session:join payload' });
        return;
      }

      const check = await sessionStore.verifySession(
        parsed.data.sessionId,
        parsed.data.sessionToken
      );
      if (!check.ok) {
        socket.emit('error', { message: 'Unauthorized session join' });
        return;
      }

      authedSessionId = parsed.data.sessionId;
      socket.join(authedSessionId);
      ensureSilenceWatcher(authedSessionId);

      socket.emit('session:state', toPublicSessionView(check.record, check.problem));
      socket.emit('canvas:state', getClassifierSnapshot(check.record.classifier));
    });

    socket.on('call:join', async (payload) => {
      if (!allowRate() || !authedSessionId) return;
      const record = await sessionStore.load(authedSessionId);
      if (!record || record.ended) return;

      const voiceEnabled = Boolean(payload?.voiceEnabled);
      record.lastVoiceEnabled = voiceEnabled;
      record.sessionState.lastCandidateActivityT = Date.now();
      record.nudgedForCurrentSilence = false;

      if (!record.callGreetedVoice && voiceEnabled) {
        record.callGreetedVoice = true;
        record.isPlayingAudio = true;
        const greeting = record.sessionState.transcript[0]?.text;
        if (greeting) {
          const splitter = createSentenceSplitter();
          const sentences = [...splitter.push(greeting), ...splitter.flush()];
          let seq = 0;
          for (const sentence of sentences) {
            const audio = await synthesizer({ text: sentence });
            if (audio) {
              io.to(authedSessionId).emit('interviewer:audio', {
                ...audio,
                seq,
                turnId: 'greeting',
              });
              seq += 1;
            }
          }
        }
        await sessionStore.persist(authedSessionId);
      }
    });

    socket.on('change:batch', async (payload) => {
      if (!allowRate() || !authedSessionId) return;
      const parsed = SocketPayloads.changeBatch.safeParse(payload);
      if (!parsed.success) {
        socket.emit('error', { message: 'Invalid change:batch payload' });
        return;
      }

      const record = await sessionStore.load(authedSessionId);
      if (!record || record.ended) return;

      processChangeBatch(record.classifier, parsed.data.ops);
      record.turnOps = [...(record.turnOps || []), ...parsed.data.ops];
      const latestT = parsed.data.ops[parsed.data.ops.length - 1]?.t;
      record.sessionState.lastCandidateActivityT = Date.now();
      record.nudgedForCurrentSilence = false;
      const snap = syncClassifierToSession(record, latestT);
      await sessionStore.persist(authedSessionId);
      io.to(authedSessionId).emit('canvas:state', snap);
    });

    socket.on('diagram:commit', async (payload) => {
      if (!allowRate() || !authedSessionId) return;
      const parsed = SocketPayloads.diagramCommit.safeParse(payload);
      if (!parsed.success) {
        socket.emit('error', { message: 'Invalid diagram:commit payload' });
        return;
      }

      const record = await sessionStore.load(authedSessionId);
      if (!record || record.ended) return;

      record.prevCommittedGraph = structuredClone(record.classifier.graph);
      processDiagramCommit(record.classifier, parsed.data);
      record.pendingCommit = parsed.data;
      record.sessionState.lastCandidateActivityT = Date.now();
      record.nudgedForCurrentSilence = false;
      const snap = syncClassifierToSession(record, parsed.data.t);
      await sessionStore.persist(authedSessionId);
      io.to(authedSessionId).emit('canvas:state', snap);
    });

    socket.on('cursor:dwell', async (payload) => {
      if (!allowRate() || !authedSessionId) return;
      const parsed = SocketPayloads.cursorDwell.safeParse(payload);
      if (!parsed.success) {
        socket.emit('error', { message: 'Invalid cursor:dwell payload' });
        return;
      }

      const record = await sessionStore.load(authedSessionId);
      if (!record || record.ended) return;

      processCursorDwell(record.classifier, parsed.data, false);
      record.turnDwells.push(parsed.data);
      record.sessionState.lastCandidateActivityT = Date.now();
      record.nudgedForCurrentSilence = false;
      const snap = syncClassifierToSession(record, parsed.data.endT);
      io.to(authedSessionId).emit('canvas:state', snap);
    });

    socket.on('user:text', async (payload) => {
      if (!allowRate() || !authedSessionId) return;
      const parsed = SocketPayloads.userText.safeParse(payload);
      if (!parsed.success) {
        socket.emit('error', { message: 'Invalid user:text payload' });
        return;
      }

      const sessionId = authedSessionId;
      await withSessionLock(sessionId, () =>
        processCandidateTurn({
          sessionId,
          rawText: parsed.data.text,
          voiceEnabled: Boolean(payload?.voiceEnabled),
        })
      );
    });

    socket.on('speech:status', async (payload) => {
      if (!authedSessionId) return;
      const record = await sessionStore.load(authedSessionId);
      if (!record) return;
      record.userSpeaking = Boolean(payload?.speaking);
      if (record.userSpeaking) {
        record.sessionState.lastCandidateActivityT = Date.now();
        record.nudgedForCurrentSilence = false;
      }
    });

    socket.on('playback:done', async () => {
      if (!authedSessionId) return;
      const record = await sessionStore.load(authedSessionId);
      if (!record) return;
      record.isPlayingAudio = false;
      record.sessionState.lastCandidateActivityT = Date.now();
    });

    socket.on('audio:turn', async (payload) => {
      if (!allowRate() || !authedSessionId) return;
      const parsed = SocketPayloads.audioTurn.safeParse(payload);
      if (!parsed.success) {
        socket.emit('error', { message: 'Invalid audio:turn payload' });
        return;
      }

      const sessionId = authedSessionId;
      const audioBuffer = Buffer.from(parsed.data.audioBase64, 'base64');

      try {
        const speechSegment = await transcriber({
          audioBuffer,
          mimeType: parsed.data.mimeType,
          startT: parsed.data.startT,
          endT: parsed.data.endT,
        });

        if (!speechSegment?.text) {
          socket.emit('speech:empty', { startT: parsed.data.startT, endT: parsed.data.endT });
          return;
        }

        const record = await sessionStore.load(sessionId);
        const displayText = record
          ? alignDeixis({
              speechSegment,
              dwells: record.turnDwells || [],
              changeOps: record.turnOps || [],
              graph: record.sessionState.graph,
            })
          : speechSegment.text;

        io.to(sessionId).emit('speech:transcript', {
          ...speechSegment,
          alignedText: displayText,
          t: Date.now(),
        });

        await withSessionLock(sessionId, () =>
          processCandidateTurn({
            sessionId,
            rawText: speechSegment.text,
            speechSegment,
            voiceEnabled: true,
          })
        );
      } catch (err) {
        logger.error({ err: err.message, sessionId }, 'Voice audio:turn processing failed');
        socket.emit('error', { message: 'Voice transcription failed. Try speaking again.' });
      }
    });

    socket.on('barge_in', async (payload) => {
      if (!authedSessionId) return;
      const parsed = SocketPayloads.bargeIn.safeParse(payload || { t: Date.now() });
      if (!parsed.success) return;

      const sessionId = authedSessionId;
      const activeController = activeAbortControllers.get(sessionId);
      if (activeController && !activeController.signal.aborted) {
        activeController.abort();
      } else {
        // Playback was interrupted on client after stream finished -> mark latest interviewer turn interrupted
        const record = await sessionStore.load(sessionId);
        if (record) {
          record.isPlayingAudio = false;
          const last = record.sessionState.transcript[record.sessionState.transcript.length - 1];
          if (last && last.role === 'interviewer' && !last.interrupted) {
            last.interrupted = true;
            await sessionStore.persist(sessionId);
          }
        }
      }

      io.to(sessionId).emit('interviewer:aborted', { t: parsed.data.t });
    });

    socket.on('session:pause', async (payload) => {
      if (!authedSessionId) return;
      const parsed = SocketPayloads.sessionPause.safeParse(payload);
      if (!parsed.success || parsed.data.sessionId !== authedSessionId) return;
      const record = await sessionStore.load(authedSessionId);
      if (!record || record.ended) return;

      pauseSession(record.sessionState, Date.now());
      await sessionStore.persist(authedSessionId);
      const problem = problemBank.getById(record.problemId);
      io.to(authedSessionId).emit('session:state', toPublicSessionView(record, problem));
    });

    socket.on('session:resume', async (payload) => {
      if (!authedSessionId) return;
      const parsed = SocketPayloads.sessionResume.safeParse(payload);
      if (!parsed.success || parsed.data.sessionId !== authedSessionId) return;
      const record = await sessionStore.load(authedSessionId);
      if (!record || record.ended) return;

      resumeSession(record.sessionState, Date.now());
      await sessionStore.persist(authedSessionId);
      const problem = problemBank.getById(record.problemId);
      io.to(authedSessionId).emit('session:state', toPublicSessionView(record, problem));
    });

    socket.on('session:end', async (payload) => {
      if (!authedSessionId) return;
      const parsed = SocketPayloads.sessionEnd.safeParse(payload);
      if (!parsed.success || parsed.data.sessionId !== authedSessionId) return;

      activeAbortControllers.get(authedSessionId)?.abort();
      const record = await sessionStore.load(authedSessionId);
      if (!record) return;
      const ended = await sessionStore.endSession(authedSessionId, record.sessionToken);
      if (!ended.ok) return;

      io.to(authedSessionId).emit('session:ended', {
        session: toPublicSessionView(ended.record, ended.problem),
        coverage: ended.coverageSummary,
        detailedFeedback: ended.detailedFeedback,
      });
    });

    socket.on('disconnect', () => {
      logger.debug({ socketId: socket.id, sessionId: authedSessionId }, 'Socket disconnected');
    });
  });
}
