import { SocketPayloads } from '@designround/shared';
import { getModel } from '../../config/llm.js';
import { logger } from '../../config/logger.js';
import {
  getClassifierSnapshot,
  processChangeBatch,
  processCursorDwell,
  processDiagramCommit,
} from '../canvas/classifier.js';
import { alignDeixis } from '../engine/deixis.js';
import { getPhaseBudgetMs, SILENCE_NUDGE_MS } from '../engine/director.js';
import { computeFloorState, FLOOR_STATES } from '../engine/floorControl.js';
import {
  decideNaturalAction,
  maybeRecordIntervalNote,
  WRAP_UP_TIME_FRACTION,
} from '../engine/naturalFlow.js';
import { getMissingItemsForPhase, markRubricItemState } from '../engine/rubric.js';
import { pauseSession, resumeSession } from '../engine/sessionState.js';
import { assembleCandidateTurn } from '../engine/turnAssembler.js';
import { evaluateCandidateTurn, extractTurnSignals } from '../llm/evaluator.js';
import { generateInterviewerReply } from '../llm/interviewer.js';
import { canRunLowPriorityWork } from '../llm/tokenBudgeter.js';
import { toPublicSessionView } from '../sessions/sessionStore.js';
import { transcribeAudioTurn } from '../voice/stt.js';
import {
  createSentenceSplitter,
  getAckClip,
  prewarmAckClips,
  synthesizeSentence,
} from '../voice/tts.js';

function appendEventLog(sessionState, event) {
  if (!Array.isArray(sessionState.eventLog)) sessionState.eventLog = [];
  sessionState.eventLog.push(event);
  if (sessionState.eventLog.length > 300) {
    sessionState.eventLog.shift();
  }
}

function appendTurnLog(sessionState, entry) {
  if (!Array.isArray(sessionState.turnLogs)) sessionState.turnLogs = [];
  sessionState.turnLogs.push(entry);
  if (sessionState.turnLogs.length > 120) {
    sessionState.turnLogs.shift();
  }
}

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

const TRAILING_CONTINUATION_RE = /\b(and|so|because|but|or|then|while|um|uh)\s*[,….-]*$/i;

function estimateSpeechMs(text = '', speechSegment = null) {
  if (
    speechSegment &&
    typeof speechSegment.startT === 'number' &&
    typeof speechSegment.endT === 'number'
  ) {
    return Math.max(500, speechSegment.endT - speechSegment.startT);
  }
  const words = String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  return Math.max(800, words * 380);
}

/**
 * Registers full M2+M4+M5 Socket.IO interview lifecycle, canvas pipeline,
 * turn merging, floor control, audio STT/TTS, deixis alignment, and auto-end.
 */
export function registerInterviewHandlers(
  io,
  {
    problemBank,
    sessionStore,
    evaluator = evaluateCandidateTurn,
    signalExtractor = null,
    interviewer = generateInterviewerReply,
    transcriber = transcribeAudioTurn,
    synthesizer = synthesizeSentence,
    silenceCheckIntervalMs = 2000,
    turnMergeWindowMs = 1500,
    conjunctionHoldMs = 600,
    maxEventsPerIp10s = 200,
    maxEventsPerSession10s = 140,
  }
) {
  const isDefaultEvalWiring =
    evaluator === evaluateCandidateTurn && signalExtractor === null;
  const sessionLocks = new Map();
  const activeSilenceWatchers = new Map();
  const activeAbortControllers = new Map();
  const pendingContinuationTimers = new Map();
  const floorReleaseTimers = new Map();
  const ipRateBuckets = new Map();
  const sessionRateBuckets = new Map();

  function consumeBucket(map, key, limit, windowMs = 10_000) {
    const now = Date.now();
    let bucket = map.get(key);
    if (!bucket || now - bucket.start > windowMs) {
      bucket = { start: now, count: 0 };
      map.set(key, bucket);
    }
    bucket.count += 1;
    return bucket.count <= limit;
  }

  function clearFloorReleaseTimer(sessionId) {
    const existing = floorReleaseTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      floorReleaseTimers.delete(sessionId);
    }
  }

  async function flushDeferredTurnIfReady(sessionId) {
    const record = await sessionStore.load(sessionId);
    if (
      !record ||
      record.ended ||
      record.sessionState.paused ||
      record.isPlayingAudio ||
      record.userSpeaking ||
      activeAbortControllers.has(sessionId) ||
      !record.deferredTurn
    ) {
      return false;
    }

    const nowMs = Date.now();
    const isMidThoughtHold = record.deferredTurn.reason === 'candidate_mid_thought';
    const floorCheck = computeFloorState(record.sessionState, {
      nowMs,
      userSpeaking: Boolean(record.userSpeaking),
      isInterviewerSpeaking: Boolean(record.isPlayingAudio),
      signalMidThought: isMidThoughtHold,
    });
    record.sessionState.floorState = floorCheck.floorState;

    if (!floorCheck.canInterviewerSpeak) {
      scheduleFloorReleaseTimer(sessionId, isMidThoughtHold ? 8500 : 2500);
      return false;
    }

    const deferred = record.deferredTurn;
    record.deferredTurn = null;
    await withSessionLock(sessionId, async () => {
      const problem = problemBank.getById(record.problemId);
      if (!problem || record.ended || record.sessionState.paused) return;
      const prevPhase = record.sessionState.phase;
      const prevWorkspace = record.sessionState.workspaceOpened;
      const directive = decideNaturalAction(record.sessionState, {
        signals: { ...deferred.signals, midThought: false },
        factualErrors: deferred.evalResult?.factualErrors || [],
        askedQuestion:
          deferred.signals?.askedQuestion || deferred.evalResult?.askedQuestion || null,
        candidateText: deferred.alignedText,
        nowMs: Date.now(),
        problem,
        voiceEnabled: deferred.voiceEnabled,
      });
      if (directive.shouldSpeak !== false && directive.intent !== 'wait_floor') {
        await emitInterviewerResponse({
          roomId: sessionId,
          record,
          problem,
          directive,
          turnRecordText: deferred.turnRecordText,
          prevPhase,
          prevWorkspaceOpened: prevWorkspace,
          voiceEnabled: deferred.voiceEnabled,
        });
      } else {
        await sessionStore.persist(sessionId);
        io.to(sessionId).emit('interviewer:floor', {
          status: directive.intent === 'no_reply' ? 'no_reply' : 'waiting_floor',
          floorState: directive.floorState,
          openQuestion: record.sessionState.openQuestion,
          parkingLot: record.sessionState.parkingLot,
          phase: record.sessionState.phase,
        });
      }
    });
    return true;
  }

  function scheduleFloorReleaseTimer(sessionId, delayMs = 2500) {
    clearFloorReleaseTimer(sessionId);
    if (silenceCheckIntervalMs <= 0) return;
    const t = setTimeout(() => {
      floorReleaseTimers.delete(sessionId);
      flushDeferredTurnIfReady(sessionId).catch((err) =>
        logger.warn({ err: err.message, sessionId }, 'Event-driven floor release failed')
      );
    }, Math.max(100, delayMs));
    floorReleaseTimers.set(sessionId, t);
  }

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
    timings = null,
    isVoiceTurn = false,
    backgroundRubricPromise = null,
    turnLogContext = null,
  }) {
    const { sessionState } = record;
    const sessionId = sessionState.sessionId;
    record.lastVoiceEnabled = voiceEnabled;
    sessionState.floorState = FLOOR_STATES.INTERVIEWER_SPEAKING;
    if (voiceEnabled) {
      record.isPlayingAudio = true;
    }

    // Abort any leftover active stream for this session
    activeAbortControllers.get(sessionId)?.abort();
    const abortController = new AbortController();
    activeAbortControllers.set(sessionId, abortController);

    if (sessionState.phase !== prevPhase) {
      io.to(roomId).emit('phase:changed', {
        phase: sessionState.phase,
        phaseStartedAt: sessionState.phaseStartedAt,
        budgetMs: getPhaseBudgetMs(sessionState.phase, sessionState.durationMin),
      });
    }

    if (!prevWorkspaceOpened && sessionState.workspaceOpened) {
      io.to(roomId).emit('workspace:open', {
        phase: sessionState.phase,
        reason: directive.meta?.reason || 'warmup_complete',
      });
    }

    const sentenceSplitter = createSentenceSplitter();
    let ttsQueue = Promise.resolve();
    let audioSeq = 0;
    let firstTokenRecorded = false;
    let firstTtsReadyRecorded = false;
    let ackTimer = null;

    if (typeof record.turnsSinceAck !== 'number') {
      record.turnsSinceAck = 3;
    }
    record.turnsSinceAck += 1;

    if (
      voiceEnabled &&
      isVoiceTurn &&
      directive.intent !== 'backchannel' &&
      record.turnsSinceAck >= 3
    ) {
      const ackIdx = sessionState.transcript.length;
      ackTimer = setTimeout(async () => {
        if (firstTtsReadyRecorded || abortController.signal.aborted) return;
        const ackClip = await getAckClip({
          index: ackIdx,
          synthesizeFn: (txt) => synthesizer({ text: txt, signal: abortController.signal }),
        });
        if (!ackClip || firstTtsReadyRecorded || abortController.signal.aborted) return;
        record.turnsSinceAck = 0;
        io.to(roomId).emit('interviewer:audio', {
          ...ackClip,
          seq: -1,
          isAck: true,
        });
      }, 500);
    }

    function queueTtsSentence(sentence) {
      if (!voiceEnabled || abortController.signal.aborted) return;
      const seq = audioSeq;
      audioSeq += 1;
      ttsQueue = ttsQueue
        .then(async () => {
          if (abortController.signal.aborted) return;
          const audio = await synthesizer({
            text: sentence,
            signal: abortController.signal,
          });
          if (!audio || abortController.signal.aborted) return;
          if (!firstTtsReadyRecorded) {
            firstTtsReadyRecorded = true;
            if (ackTimer) {
              clearTimeout(ackTimer);
              ackTimer = null;
            }
            if (timings) timings.firstTtsReadyT = Date.now();
          }
          io.to(roomId).emit('interviewer:audio', {
            ...audio,
            seq,
          });
        })
        .catch((err) => {
          logger.warn({ err: err.message, sessionId }, 'Queued TTS sentence synthesis failed');
        });
    }

    const replyText = await interviewer({
      directive,
      sessionState,
      problem,
      turnRecordText,
      abortSignal: abortController.signal,
      onToken: (token) => {
        if (abortController.signal.aborted) return;
        if (!firstTokenRecorded) {
          firstTokenRecorded = true;
          if (timings) timings.firstReplyTokenT = Date.now();
        }
        io.to(roomId).emit('interviewer:token', { token });
        if (voiceEnabled) {
          for (const sentence of sentenceSplitter.push(token)) {
            queueTtsSentence(sentence);
          }
        }
      },
      onFallback: (fallbackText) => {
        if (abortController.signal.aborted) return;
        if (!firstTokenRecorded) {
          firstTokenRecorded = true;
          if (timings) timings.firstReplyTokenT = Date.now();
        }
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
    if (ackTimer) {
      clearTimeout(ackTimer);
      ackTimer = null;
    }
    if (backgroundRubricPromise) {
      await backgroundRubricPromise.catch(() => {});
    }
    if (activeAbortControllers.get(sessionId) === abortController) {
      activeAbortControllers.delete(sessionId);
    }

    const doneT = Date.now();
    const wasInterrupted = abortController.signal.aborted;

    // Reset silence timer after AI finishes responding so candidate gets full thinking time
    sessionState.lastCandidateActivityT = doneT;
    if (wasInterrupted || !voiceEnabled) {
      record.isPlayingAudio = false;
      sessionState.floorState = FLOOR_STATES.THINKING_PAUSE;
    }

    if (replyText) {
      if (!sessionState.speechStats) {
        sessionState.speechStats = { interviewerMs: 0, candidateMs: 0, lastQuestionAt: null };
      }
      sessionState.speechStats.interviewerMs += Math.max(800, replyText.length * 60);
      sessionState.transcript.push({
        role: 'interviewer',
        text: replyText,
        t: doneT,
        ...(wasInterrupted ? { interrupted: true } : {}),
      });
      if (directive.intent === 'answer_question' && !wasInterrupted) {
        if (!Array.isArray(sessionState.statedFacts)) sessionState.statedFacts = [];
        sessionState.statedFacts.push(replyText.slice(0, 140));
        if (sessionState.statedFacts.length > 8) {
          sessionState.statedFacts.shift();
        }
      }
      if (!wasInterrupted && replyText.includes('?')) {
        if (!Array.isArray(sessionState.lastQuestions)) sessionState.lastQuestions = [];
        sessionState.lastQuestions.push(replyText.slice(0, 220));
        if (sessionState.lastQuestions.length > 3) {
          sessionState.lastQuestions = sessionState.lastQuestions.slice(-3);
        }
      }
    }

    if (timings) {
      if (!Array.isArray(sessionState.turnTimings)) sessionState.turnTimings = [];
      sessionState.turnTimings.push(timings);
      if (sessionState.turnTimings.length > 50) {
        sessionState.turnTimings.shift();
      }
    }

    if (turnLogContext) {
      const turnLog = {
        ...turnLogContext,
        t: doneT,
        interviewerReply: replyText,
        interrupted: wasInterrupted,
        phase: sessionState.phase,
        tokenUsage: { ...sessionState.tokenUsage },
        timings,
      };
      appendTurnLog(sessionState, turnLog);
      io.to(roomId).emit('turn:log', turnLog);
    }

    await sessionStore.persist(sessionId);

    io.to(roomId).emit('interviewer:done', {
      text: replyText,
      t: doneT,
      interrupted: wasInterrupted,
      phase: sessionState.phase,
      phaseStartedAt: sessionState.phaseStartedAt,
      phaseBudgetMs: getPhaseBudgetMs(sessionState.phase, sessionState.durationMin),
      directiveIntent: directive.intent,
      workspaceOpened: sessionState.workspaceOpened,
      floorState: sessionState.floorState,
      openQuestion: sessionState.openQuestion,
      parkingLot: sessionState.parkingLot,
      tokenUsage: sessionState.tokenUsage,
      ...(timings ? { timings } : {}),
    });

    if (directive.meta?.completed && directive.meta?.autoEnd && !wasInterrupted) {
      const ended = await sessionStore.endSession(sessionId, record.sessionToken);
      if (ended.ok) {
        io.to(roomId).emit('session:ended', {
          session: toPublicSessionView(ended.record, ended.problem),
          coverage: ended.coverageSummary,
          detailedFeedback: ended.detailedFeedback,
          sessionLog: ended.sessionLog,
        });
      }
    }
  }

  function clearPendingContinuation(sessionId) {
    const t = pendingContinuationTimers.get(sessionId);
    if (t) {
      clearTimeout(t);
      pendingContinuationTimers.delete(sessionId);
    }
  }

  async function processCandidateTurn({
    sessionId,
    rawText,
    speechSegment = null,
    voiceEnabled = false,
    fromContinuationTimer = false,
    timings = null,
  }) {
    clearPendingContinuation(sessionId);

    const record = await sessionStore.load(sessionId);
    if (!record || record.ended) return;

    if (record.pendingRubricPromise) {
      await record.pendingRubricPromise.catch(() => {});
      record.pendingRubricPromise = null;
    }

    const turnTimings = timings || {
      turnIdx: (record.sessionState.turnTimings?.length || 0) + 1,
      endOfSpeechT: speechSegment?.endT || Date.now(),
      sttDoneT: speechSegment ? Date.now() : null,
      signalsDoneT: null,
      firstReplyTokenT: null,
      firstTtsReadyT: null,
      firstAudioPlayedT: null,
    };

    const problem = problemBank.getById(record.problemId);
    if (!problem) return;

    const nowMs = Date.now();
    const { sessionState } = record;
    if (sessionState.paused) {
      resumeSession(sessionState, nowMs);
    }
    if (!sessionState.speechStats) {
      sessionState.speechStats = { interviewerMs: 0, candidateMs: 0, lastQuestionAt: null };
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

    // 1.5s pause-merge or trailing-conjunction continuation merge
    let effectiveRawText = rawText;
    let effectiveAlignedText = alignedText;
    let mergedIntoTranscriptIdx = null;

    if (fromContinuationTimer && record.pendingContinuation) {
      effectiveRawText = record.pendingContinuation.rawText;
      effectiveAlignedText = record.pendingContinuation.alignedText;
      mergedIntoTranscriptIdx = record.pendingContinuation.transcriptIdx;
      record.pendingContinuation = null;
    } else {
      const canMergePause =
        Boolean(record.pendingContinuation) ||
        Boolean(record.mergeOnNextTurn) ||
        (speechSegment !== null &&
          record.lastCompletedTurn &&
          nowMs - record.lastCompletedTurn.endedAt <= turnMergeWindowMs);

      if (canMergePause) {
        const base = record.pendingContinuation || record.lastCompletedTurn;
        if (base) {
          // Cancel any reply already in progress before re-running on merged turn
          const inFlight = activeAbortControllers.get(sessionId);
          if (inFlight && !inFlight.signal.aborted) {
            inFlight.abort();
            io.to(sessionId).emit('interviewer:aborted', { t: nowMs });
          } else if (record.isPlayingAudio) {
            record.isPlayingAudio = false;
            io.to(sessionId).emit('interviewer:aborted', { t: nowMs });
          }

          effectiveRawText = `${base.rawText} ${rawText}`.replace(/\s+/g, ' ').trim();
          effectiveAlignedText = `${base.alignedText} ${alignedText}`.replace(/\s+/g, ' ').trim();
          mergedIntoTranscriptIdx = base.transcriptIdx;

          // If an interviewer line was just appended after that split chunk, drop it before re-running
          if (
            typeof base.transcriptIdx === 'number' &&
            sessionState.transcript.length - 1 > base.transcriptIdx &&
            sessionState.transcript[sessionState.transcript.length - 1]?.role === 'interviewer'
          ) {
            sessionState.transcript.pop();
          }
        }
        record.pendingContinuation = null;
        record.mergeOnNextTurn = false;
      }
    }

    sessionState.lastCandidateActivityT = nowMs;
    sessionState.lastCandidateSpeechT = nowMs;
    record.nudgedForCurrentSilence = false;

    if (!fromContinuationTimer) {
      sessionState.speechStats.candidateMs += estimateSpeechMs(rawText, speechSegment);
    }

    let candidateTranscriptIdx = mergedIntoTranscriptIdx;
    if (
      typeof candidateTranscriptIdx === 'number' &&
      sessionState.transcript[candidateTranscriptIdx]?.role === 'candidate'
    ) {
      sessionState.transcript[candidateTranscriptIdx].text = effectiveAlignedText;
      sessionState.transcript[candidateTranscriptIdx].t = nowMs;
    } else {
      sessionState.transcript.push({
        role: 'candidate',
        text: effectiveAlignedText,
        t: nowMs,
      });
      candidateTranscriptIdx = sessionState.transcript.length - 1;
    }

    // Extend end-of-speech wait ONLY for voice segments ending on a trailing conjunction
    if (
      !fromContinuationTimer &&
      speechSegment !== null &&
      TRAILING_CONTINUATION_RE.test(effectiveRawText)
    ) {
      record.pendingContinuation = {
        rawText: effectiveRawText,
        alignedText: effectiveAlignedText,
        transcriptIdx: candidateTranscriptIdx,
        voiceEnabled,
        startedAt: nowMs,
      };
      record.lastCompletedTurn = {
        endedAt: nowMs,
        rawText: effectiveRawText,
        alignedText: effectiveAlignedText,
        transcriptIdx: candidateTranscriptIdx,
      };
      await sessionStore.persist(sessionId);
      io.to(sessionId).emit('interviewer:floor', {
        status: 'waiting_continuation',
        floorState: FLOOR_STATES.THINKING_PAUSE,
      });

      const timer = setTimeout(() => {
        pendingContinuationTimers.delete(sessionId);
        withSessionLock(sessionId, () =>
          processCandidateTurn({
            sessionId,
            rawText: effectiveRawText,
            voiceEnabled,
            fromContinuationTimer: true,
          })
        ).catch((err) => logger.warn({ err: err.message }, 'Continuation timer turn failed'));
      }, conjunctionHoldMs);
      pendingContinuationTimers.set(sessionId, timer);
      return;
    }

    const lastInterviewerLine =
      [...sessionState.transcript].reverse().find((m) => m.role === 'interviewer')?.text || '';

    const turn = assembleCandidateTurn({
      text: effectiveAlignedText,
      durationSec,
      silenceBeforeSec,
      dwells: turnDwells,
      commit: record.pendingCommit,
      prevGraph: record.prevCommittedGraph,
      graph: sessionState.graph,
    });

    // Scope strictly to uncovered rubric items of the CURRENT phase (not all phases)
    const uncoveredCurrentPhaseItems =
      sessionState.flowStage === 'design'
        ? getMissingItemsForPhase(sessionState, sessionState.phase, problem)
        : [];

    const evalContext = lastInterviewerLine
      ? `Interviewer just asked: ${lastInterviewerLine}\n${turn.recordText}`
      : turn.recordText;

    record.userSpeaking = false;
    record.isPlayingAudio = false;
    sessionState.floorState = FLOOR_STATES.THINKING_PAUSE;
    const explicitChatTurn = speechSegment === null;
    if (explicitChatTurn) {
      sessionState.lastTypingT = null;
    }

    const useSplitOffPath =
      isDefaultEvalWiring &&
      sessionState.flowStage === 'design' &&
      uncoveredCurrentPhaseItems.length > 0;

    let evalResult;
    if (useSplitOffPath) {
      const fastSignals = await extractTurnSignals({
        turnRecordText: evalContext,
        openQuestion: sessionState.openQuestion,
        flowStage: sessionState.flowStage || 'design',
        activeThread: sessionState.activeThread || null,
        sessionState,
      });
      evalResult = {
        covered: [],
        decisions: [],
        factualErrors: [],
        ...fastSignals,
      };
    } else {
      evalResult = await evaluator({
        turnRecordText: evalContext,
        phaseItems: uncoveredCurrentPhaseItems,
        expectedComponents: problem.expectedComponents,
        openQuestion: sessionState.openQuestion,
        flowStage: sessionState.flowStage || 'warmup_intro',
        activeThread: sessionState.activeThread || null,
        sessionState,
      });
    }

    turnTimings.signalsDoneT = Date.now();

    const injectedSignals = signalExtractor
      ? await signalExtractor({
          turnRecordText: evalContext,
          openQuestion: sessionState.openQuestion,
          flowStage: sessionState.flowStage || 'warmup_intro',
          activeThread: sessionState.activeThread || null,
          sessionState,
        })
      : null;

    const signals = {
      answeredLastQuestion:
        injectedSignals?.answeredLastQuestion ?? evalResult.answeredLastQuestion ?? true,
      midThought: injectedSignals?.midThought ?? evalResult.midThought ?? false,
      askedQuestion: injectedSignals?.askedQuestion ?? evalResult.askedQuestion ?? null,
      activeThread: injectedSignals?.activeThread ?? evalResult.activeThread ?? null,
    };

    function applyRubricAndDecisions(result) {
      const coveredList = [];
      const rubricChanges = [];
      for (const item of result?.covered || []) {
        if (sessionState.rubric[item.id] && !sessionState.rubric[item.id].covered) {
          markRubricItemState(sessionState, item.id, {
            status: 'covered',
            quote: item.quote || '',
            t: nowMs,
          });
          coveredList.push(item.id);
          rubricChanges.push({ id: item.id, status: 'covered' });
        }
      }
      for (const item of result?.partial || []) {
        if (sessionState.rubric[item.id] && !sessionState.rubric[item.id].covered) {
          markRubricItemState(sessionState, item.id, {
            status: 'partial',
            quote: item.quote || '',
            gap: item.gap || '',
            t: nowMs,
          });
          rubricChanges.push({ id: item.id, status: 'partial', gap: item.gap || '' });
        }
      }
      for (const dec of result?.decisions || []) {
        sessionState.decisions.push({ what: dec.what, reason: dec.reason, t: nowMs });
      }
      if (canRunLowPriorityWork(getModel('fast'))) {
        maybeRecordIntervalNote(sessionState, {
          evalResult: result,
          turnSummary: effectiveAlignedText.slice(0, 140),
          nowMs,
        });
      }
      return { coveredList, rubricChanges };
    }

    const appliedRubric = useSplitOffPath
      ? { coveredList: [], rubricChanges: [] }
      : applyRubricAndDecisions(evalResult);
    const newlyCoveredItems = appliedRubric.coveredList;

    appendEventLog(sessionState, {
      type: 'user:text',
      t: nowMs,
      text: effectiveAlignedText,
      signals,
      evalResult: useSplitOffPath ? null : evalResult,
    });

    // Offload rubric evaluation off the critical path after signals complete so reply streams fast
    const backgroundRubricPromise = useSplitOffPath
      ? evaluator({
          turnRecordText: evalContext,
          phaseItems: uncoveredCurrentPhaseItems,
          expectedComponents: problem.expectedComponents,
          openQuestion: sessionState.openQuestion,
          flowStage: sessionState.flowStage || 'design',
          activeThread: sessionState.activeThread || null,
          sessionState,
        })
          .then((asyncRes) => {
            const asyncApplied = applyRubricAndDecisions(asyncRes);
            appliedRubric.rubricChanges.push(...asyncApplied.rubricChanges);
            return asyncRes;
          })
          .catch((err) => {
            logger.warn({ err: err.message, sessionId }, 'Background rubric evaluation failed');
            return null;
          })
      : null;

    if (backgroundRubricPromise) {
      record.pendingRubricPromise = backgroundRubricPromise;
    }

    const resolvedAsked = signals.askedQuestion || evalResult.askedQuestion || null;
    if (resolvedAsked && String(resolvedAsked).trim().length > 0) {
      sessionState.clarifyingQuestionsCount = (sessionState.clarifyingQuestionsCount || 0) + 1;
      if (!Array.isArray(sessionState.requirements)) sessionState.requirements = [];
      sessionState.requirements.push(String(resolvedAsked).trim().slice(0, 120));
      if (sessionState.requirements.length > 8) sessionState.requirements.shift();
      if (
        sessionState.clarifyingQuestionsCount >= 3 &&
        sessionState.rubric.clarifying_questions &&
        !sessionState.rubric.clarifying_questions.covered
      ) {
        sessionState.rubric.clarifying_questions = {
          covered: true,
          t: nowMs,
          quote: resolvedAsked,
        };
      }
    }

    const prevPhase = sessionState.phase;
    const prevWorkspaceOpened = sessionState.workspaceOpened;

    const directive = decideNaturalAction(sessionState, {
      signals,
      factualErrors: evalResult.factualErrors || [],
      askedQuestion: resolvedAsked,
      newlyCoveredItems,
      candidateText: effectiveAlignedText,
      userSpeaking: Boolean(record.userSpeaking),
      isInterviewerSpeaking: Boolean(record.isPlayingAudio),
      nowMs,
      problem,
      voiceEnabled,
      explicitChatTurn,
      allowNoReply: false,
    });

    const baseTurnLog = {
      turnIdx: turnTimings.turnIdx,
      t: nowMs,
      transcript: effectiveAlignedText,
      rawText: effectiveRawText,
      signals,
      floorState: directive.floorState,
      floorReason: directive.meta?.reason || directive.floorState,
      action: directive.intent,
      actionReason: directive.targetItem || directive.meta?.reason || directive.intent,
      directive: {
        intent: directive.intent,
        targetItem: directive.targetItem,
        constraints: directive.constraints || [],
      },
      rubricChanges: appliedRubric.rubricChanges,
    };

    record.turnDwells = [];
    record.turnOps = [];
    record.pendingCommit = null;
    record.turnStartT = nowMs;
    record.lastCompletedTurn = {
      endedAt: Date.now(),
      rawText: effectiveRawText,
      alignedText: effectiveAlignedText,
      transcriptIdx: candidateTranscriptIdx,
    };

    if (directive.intent === 'no_reply') {
      record.deferredTurn = null;
      const silentLog = { ...baseTurnLog, tokenUsage: { ...sessionState.tokenUsage }, timings: turnTimings };
      appendTurnLog(sessionState, silentLog);
      io.to(sessionId).emit('turn:log', silentLog);
      await sessionStore.persist(sessionId);
      io.to(sessionId).emit('interviewer:floor', {
        status: 'no_reply',
        floorState: directive.floorState,
        openQuestion: sessionState.openQuestion,
        parkingLot: sessionState.parkingLot,
        phase: sessionState.phase,
      });
      return;
    }

    if (directive.shouldSpeak === false || directive.intent === 'wait_floor') {
      record.deferredTurn = {
        turnRecordText: turn.recordText,
        alignedText: effectiveAlignedText,
        signals,
        evalResult,
        newlyCoveredItems,
        voiceEnabled,
        heldAt: nowMs,
        reason: directive.meta?.reason || directive.targetItem,
      };
      const holdLog = { ...baseTurnLog, tokenUsage: { ...sessionState.tokenUsage }, timings: turnTimings };
      appendTurnLog(sessionState, holdLog);
      io.to(sessionId).emit('turn:log', holdLog);
      await sessionStore.persist(sessionId);
      const releaseDelay = directive.meta?.reason === 'candidate_mid_thought' ? 8500 : 2500;
      scheduleFloorReleaseTimer(sessionId, releaseDelay);
      io.to(sessionId).emit('interviewer:floor', {
        status: 'waiting_floor',
        floorState: directive.floorState,
        openQuestion: sessionState.openQuestion,
        parkingLot: sessionState.parkingLot,
      });
      return;
    }

    clearFloorReleaseTimer(sessionId);
    record.deferredTurn = null;
    await emitInterviewerResponse({
      roomId: sessionId,
      record,
      problem,
      directive,
      turnRecordText: turn.recordText,
      prevPhase,
      prevWorkspaceOpened,
      voiceEnabled,
      timings: turnTimings,
      isVoiceTurn: speechSegment !== null,
      backgroundRubricPromise,
      turnLogContext: baseTurnLog,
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
      const floorCheck = computeFloorState(record.sessionState, {
        nowMs,
        userSpeaking: Boolean(record.userSpeaking),
        isInterviewerSpeaking: Boolean(record.isPlayingAudio),
      });
      record.sessionState.floorState = floorCheck.floorState;

      if (record.deferredTurn) {
        await flushDeferredTurnIfReady(sessionId);
        return;
      }

      const totalBudgetMs = (record.sessionState.durationMin || 45) * 60_000;
      const totalElapsedMs = Math.max(
        0,
        nowMs - record.sessionState.startedAt - (record.sessionState.pausedTotalMs || 0)
      );

      // Auto-transition to wrap_up at >= 90% of time budget even during quiet drawing/thinking pauses
      if (
        record.sessionState.flowStage === 'design' &&
        record.sessionState.phase !== 'wrap_up' &&
        totalElapsedMs >= totalBudgetMs * WRAP_UP_TIME_FRACTION &&
        floorCheck.canInterviewerSpeak
      ) {
        await withSessionLock(sessionId, async () => {
          const problem = problemBank.getById(record.problemId);
          if (!problem || record.ended || record.sessionState.paused) return;
          const prevPhase = record.sessionState.phase;
          const prevWorkspace = record.sessionState.workspaceOpened;
          const directive = decideNaturalAction(record.sessionState, {
            nowMs: Date.now(),
            problem,
            voiceEnabled: Boolean(record.lastVoiceEnabled),
          });
          if (directive.shouldSpeak !== false && directive.intent !== 'wait_floor') {
            await emitInterviewerResponse({
              roomId: sessionId,
              record,
              problem,
              directive,
              turnRecordText: 'Time remaining < 10%.',
              prevPhase,
              prevWorkspaceOpened: prevWorkspace,
              voiceEnabled: Boolean(record.lastVoiceEnabled),
            });
          }
        });
        return;
      }

      const silentMs = nowMs - record.sessionState.lastCandidateActivityT;
      const thresholdMs = record.lastVoiceEnabled ? 35_000 : SILENCE_NUDGE_MS;
      if (
        floorCheck.canInterviewerSpeak &&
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
          if (directive.shouldSpeak !== false && directive.intent !== 'wait_floor') {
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
          }
        });
      }
    }, silenceCheckIntervalMs);

    activeSilenceWatchers.set(sessionId, timer);
  }

  io.on('connection', (socket) => {
    let authedSessionId = null;
    let boundSessionToken = null;
    const clientIp = socket.handshake?.address || 'unknown';
    let eventWindowStart = Date.now();
    let eventCount = 0;

    function allowRate() {
      const now = Date.now();
      if (now - eventWindowStart > 10_000) {
        eventWindowStart = now;
        eventCount = 0;
      }
      eventCount += 1;
      const ipAllowed = consumeBucket(ipRateBuckets, clientIp, maxEventsPerIp10s);
      const sessionAllowed = authedSessionId
        ? consumeBucket(sessionRateBuckets, authedSessionId, maxEventsPerSession10s)
        : true;

      if (eventCount > 120 || !ipAllowed || !sessionAllowed) {
        socket.emit('error', { message: 'Rate limit exceeded' });
        return false;
      }
      return true;
    }

    async function requireAuthedEvent(payload = null, { checkRate = true } = {}) {
      if (checkRate && !allowRate()) return null;
      if (!authedSessionId) return null;
      const candidateToken =
        payload?.sessionToken || socket.handshake?.auth?.sessionToken || boundSessionToken;
      const check = await sessionStore.verifySession(authedSessionId, candidateToken);
      if (!check.ok) {
        socket.emit('error', { message: 'Unauthorized socket event' });
        return null;
      }
      return check;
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
      boundSessionToken = parsed.data.sessionToken;
      socket.join(authedSessionId);
      ensureSilenceWatcher(authedSessionId);

      socket.emit('session:state', toPublicSessionView(check.record, check.problem));
      socket.emit('canvas:state', getClassifierSnapshot(check.record.classifier));
    });

    socket.on('call:join', async (payload) => {
      const check = await requireAuthedEvent(payload);
      if (!check) return;
      try {
        const record = check.record;
        if (!record || record.ended) return;

        const voiceEnabled = Boolean(payload?.voiceEnabled);
        record.lastVoiceEnabled = voiceEnabled;
        record.sessionState.lastCandidateActivityT = Date.now();
        record.nudgedForCurrentSilence = false;

        if (!record.callGreetedVoice && voiceEnabled) {
          record.callGreetedVoice = true;
          prewarmAckClips({ synthesizeFn: (txt) => synthesizer({ text: txt }) }).catch(() => {});
          const greeting = record.sessionState.transcript[0]?.text;
          let emittedAudio = false;
          if (greeting) {
            record.isPlayingAudio = true;
            const splitter = createSentenceSplitter();
            const sentences = [...splitter.push(greeting), ...splitter.flush()];
            let seq = 0;
            for (const sentence of sentences) {
              const audio = await synthesizer({ text: sentence });
              if (audio) {
                if (audio.audioBase64) emittedAudio = true;
                io.to(authedSessionId).emit('interviewer:audio', {
                  ...audio,
                  seq,
                  turnId: 'greeting',
                });
                seq += 1;
              }
            }
          }
          if (!emittedAudio) {
            record.isPlayingAudio = false;
          }
          await sessionStore.persist(authedSessionId);
        }
      } catch (err) {
        logger.warn({ err: err.message, sessionId: authedSessionId }, 'call:join handling failed');
      }
    });

    socket.on('change:batch', async (payload) => {
      const check = await requireAuthedEvent(payload);
      if (!check) return;
      const parsed = SocketPayloads.changeBatch.safeParse(payload);
      if (!parsed.success) {
        socket.emit('error', { message: 'Invalid change:batch payload' });
        return;
      }

      const record = check.record;
      if (!record || record.ended) return;

      processChangeBatch(record.classifier, parsed.data.ops);
      appendEventLog(record.sessionState, { type: 'change:batch', ops: parsed.data.ops });
      record.turnOps = [...(record.turnOps || []), ...parsed.data.ops];
      const latestT = parsed.data.ops[parsed.data.ops.length - 1]?.t;
      const now = Date.now();
      record.sessionState.lastCandidateActivityT = now;
      record.sessionState.lastCanvasActivityT = Math.max(
        record.sessionState.lastCanvasActivityT || 0,
        latestT || now
      );
      record.sessionState.floorState = FLOOR_STATES.DRAWING;
      record.nudgedForCurrentSilence = false;
      const snap = syncClassifierToSession(record, latestT);
      if (record.deferredTurn) {
        scheduleFloorReleaseTimer(authedSessionId, 2500);
      }
      await sessionStore.persist(authedSessionId);
      io.to(authedSessionId).emit('canvas:state', snap);
    });

    socket.on('diagram:commit', async (payload) => {
      const check = await requireAuthedEvent(payload);
      if (!check) return;
      const parsed = SocketPayloads.diagramCommit.safeParse(payload);
      if (!parsed.success) {
        socket.emit('error', { message: 'Invalid diagram:commit payload' });
        return;
      }

      const record = check.record;
      if (!record || record.ended) return;

      record.prevCommittedGraph = structuredClone(record.classifier.graph);
      processDiagramCommit(record.classifier, parsed.data);
      appendEventLog(record.sessionState, { type: 'diagram:commit', commit: parsed.data });
      record.pendingCommit = parsed.data;
      const now = Date.now();
      record.sessionState.lastCandidateActivityT = now;
      record.sessionState.lastCanvasActivityT = Math.max(
        record.sessionState.lastCanvasActivityT || 0,
        parsed.data.t || now
      );
      record.sessionState.floorState = FLOOR_STATES.DRAWING;
      record.nudgedForCurrentSilence = false;
      const snap = syncClassifierToSession(record, parsed.data.t);
      if (record.deferredTurn) {
        scheduleFloorReleaseTimer(authedSessionId, 2500);
      }
      await sessionStore.persist(authedSessionId);
      io.to(authedSessionId).emit('canvas:state', snap);
    });

    socket.on('cursor:dwell', async (payload) => {
      const check = await requireAuthedEvent(payload);
      if (!check) return;
      const parsed = SocketPayloads.cursorDwell.safeParse(payload);
      if (!parsed.success) {
        socket.emit('error', { message: 'Invalid cursor:dwell payload' });
        return;
      }

      const record = check.record;
      if (!record || record.ended) return;

      const lastActivityT = Math.max(
        record.classifier.lastDiagramCommitT || 0,
        record.sessionState.lastCanvasActivityT || 0
      );
      processCursorDwell(record.classifier, parsed.data, record.sessionState.lastCandidateSpeechT, {
        lastActivityT: lastActivityT > 0 ? lastActivityT : null,
        userSpeaking: Boolean(record.userSpeaking),
      });
      record.turnDwells.push(parsed.data);
      const snap = syncClassifierToSession(record, parsed.data.endT);
      io.to(authedSessionId).emit('canvas:state', snap);
    });

    socket.on('user:text', async (payload) => {
      if (!allowRate()) return;
      if (!authedSessionId) {
        socket.emit('interviewer:floor', { status: 'error', floorState: FLOOR_STATES.THINKING_PAUSE });
        socket.emit('error', { message: 'Session is still connecting. Please try sending again.' });
        return;
      }
      const check = await requireAuthedEvent(payload, { checkRate: false });
      if (!check) return;
      const parsed = SocketPayloads.userText.safeParse(payload);
      if (!parsed.success) {
        socket.emit('interviewer:floor', { status: 'error', floorState: FLOOR_STATES.THINKING_PAUSE });
        socket.emit('error', { message: 'Invalid user:text payload' });
        return;
      }

      const sessionId = authedSessionId;
      try {
        await withSessionLock(sessionId, () =>
          processCandidateTurn({
            sessionId,
            rawText: parsed.data.text,
            voiceEnabled: Boolean(payload?.voiceEnabled),
          })
        );
      } catch (err) {
        logger.error({ err: err.message, sessionId }, 'user:text processing failed');
        const record = await sessionStore.load(sessionId).catch(() => null);
        if (record) {
          record.isPlayingAudio = false;
          record.sessionState.floorState = FLOOR_STATES.THINKING_PAUSE;
        }
        io.to(sessionId).emit('interviewer:floor', {
          status: 'error',
          floorState: FLOOR_STATES.THINKING_PAUSE,
        });
        socket.emit('error', { message: 'Failed to process message. Please try again.' });
      }
    });

    socket.on('typing:status', async (payload) => {
      const check = await requireAuthedEvent(payload);
      if (!check) return;
      const record = check.record;
      if (!record || record.ended) return;
      const now = Date.now();
      appendEventLog(record.sessionState, { type: 'typing:status', t: Number(payload?.t) || now });
      record.sessionState.lastTypingT = Math.max(
        record.sessionState.lastTypingT || 0,
        Number(payload?.t) || now
      );
      record.sessionState.lastCandidateActivityT = now;
      record.sessionState.floorState = FLOOR_STATES.TYPING;
      record.nudgedForCurrentSilence = false;
      if (record.deferredTurn) {
        scheduleFloorReleaseTimer(authedSessionId, 2500);
      }
    });

    socket.on('speech:status', async (payload) => {
      const check = await requireAuthedEvent(payload, { checkRate: false });
      if (!check) return;
      const record = check.record;
      if (!record) return;
      record.userSpeaking = Boolean(payload?.speaking);
      const now = Date.now();
      appendEventLog(record.sessionState, {
        type: 'speech:status',
        speaking: record.userSpeaking,
        t: now,
      });
      record.sessionState.lastCandidateSpeechT = now;
      record.sessionState.floorState = record.userSpeaking
        ? FLOOR_STATES.CANDIDATE_SPEAKING
        : FLOOR_STATES.THINKING_PAUSE;
      if (record.userSpeaking) {
        record.sessionState.lastCandidateActivityT = now;
        record.nudgedForCurrentSilence = false;

        // Abort any in-flight generation / playback immediately when candidate starts speaking
        const inFlight = activeAbortControllers.get(authedSessionId);
        if (inFlight && !inFlight.signal.aborted) {
          inFlight.abort();
          io.to(authedSessionId).emit('interviewer:aborted', { t: now });
        } else if (record.isPlayingAudio) {
          record.isPlayingAudio = false;
          const last = record.sessionState.transcript[record.sessionState.transcript.length - 1];
          if (last && last.role === 'interviewer' && !last.interrupted) {
            last.interrupted = true;
          }
          io.to(authedSessionId).emit('interviewer:aborted', { t: now });
        }

        // If candidate resumes speaking within 1.5s of previous turn end, cancel reply & mark for merge
        if (
          record.lastCompletedTurn &&
          now - record.lastCompletedTurn.endedAt <= turnMergeWindowMs
        ) {
          clearPendingContinuation(authedSessionId);
          record.mergeOnNextTurn = true;
        }
      } else if (record.deferredTurn) {
        scheduleFloorReleaseTimer(authedSessionId, 2500);
      }
    });

    socket.on('playback:started', async (payload) => {
      const check = await requireAuthedEvent(payload, { checkRate: false });
      if (!check) return;
      const record = check.record;
      const timingsList = record?.sessionState?.turnTimings;
      if (!Array.isArray(timingsList) || timingsList.length === 0) return;
      const latest = timingsList[timingsList.length - 1];
      if (!latest.firstAudioPlayedT) {
        latest.firstAudioPlayedT = Number(payload?.playedAt) || Date.now();
        io.to(authedSessionId).emit('turn:timings', latest);
      }
    });

    socket.on('playback:done', async (payload) => {
      const check = await requireAuthedEvent(payload, { checkRate: false });
      if (!check) return;
      const record = check.record;
      if (!record) return;
      record.isPlayingAudio = false;
      record.sessionState.floorState = FLOOR_STATES.THINKING_PAUSE;
      record.sessionState.lastCandidateActivityT = Date.now();
    });

    socket.on('tts:retry', async (payload) => {
      const check = await requireAuthedEvent(payload);
      if (!check) return;
      const text = typeof payload?.text === 'string' ? payload.text.trim() : '';
      if (!text) return;
      const seq = Number.isFinite(payload?.seq) ? payload.seq : 0;
      try {
        const audio = await synthesizer({ text: text.slice(0, 400) });
        if (audio) {
          io.to(authedSessionId).emit('interviewer:audio', {
            ...audio,
            seq,
            retried: true,
          });
        }
      } catch (err) {
        logger.warn({ err: err.message, sessionId: authedSessionId }, 'tts:retry failed');
      }
    });

    socket.on('audio:turn', async (payload) => {
      const check = await requireAuthedEvent(payload);
      if (!check) return;
      const parsed = SocketPayloads.audioTurn.safeParse(payload);
      if (!parsed.success) {
        socket.emit('error', { message: 'Invalid audio:turn payload' });
        return;
      }

      const sessionId = authedSessionId;
      const audioBuffer = Buffer.from(parsed.data.audioBase64, 'base64');

      try {
        const record = check.record;
        if (!record || record.ended) return;

        // Ignore duplicate audio:turn submissions with the same turnId
        const turnKey =
          parsed.data.turnId || `${parsed.data.startT}:${parsed.data.endT}:${audioBuffer.length}`;
        if (!Array.isArray(record.seenTurnIds)) record.seenTurnIds = [];
        if (record.seenTurnIds.includes(turnKey)) {
          logger.debug({ sessionId, turnKey }, 'Duplicate audio:turn ignored');
          return;
        }
        record.seenTurnIds.push(turnKey);
        if (record.seenTurnIds.length > 40) {
          record.seenTurnIds.shift();
        }

        const lastInterviewerLine =
          [...record.sessionState.transcript].reverse().find((m) => m.role === 'interviewer')
            ?.text || '';

        const endOfSpeechT = parsed.data.endT || Date.now();
        const speechSegment = await transcriber({
          audioBuffer,
          mimeType: parsed.data.mimeType,
          startT: parsed.data.startT,
          endT: parsed.data.endT,
          lastInterviewerLine,
        });
        const sttDoneT = Date.now();

        if (!speechSegment?.text) {
          socket.emit('speech:empty', {
            startT: parsed.data.startT,
            endT: parsed.data.endT,
            reason: speechSegment?.droppedReason || 'empty',
          });
          // Never leave the candidate in a silent dead end on empty real speech attempts (skip echo/short noise)
          if (
            speechSegment?.droppedReason !== 'echo' &&
            parsed.data.endT - parsed.data.startT >= 550
          ) {
            const recoveryLine = "Sorry, I didn't catch that.";
            const audio = await synthesizer({ text: recoveryLine }).catch(() => null);
            io.to(sessionId).emit('interviewer:token', { token: recoveryLine });
            if (audio) {
              io.to(sessionId).emit('interviewer:audio', { ...audio, seq: 0 });
            }
            record.sessionState.transcript.push({
              role: 'interviewer',
              text: recoveryLine,
              t: Date.now(),
            });
            await sessionStore.persist(sessionId);
            io.to(sessionId).emit('interviewer:done', {
              text: recoveryLine,
              t: Date.now(),
              interrupted: false,
              phase: record.sessionState.phase,
              phaseStartedAt: record.sessionState.phaseStartedAt,
              phaseBudgetMs: getPhaseBudgetMs(
                record.sessionState.phase,
                record.sessionState.durationMin
              ),
              directiveIntent: 'recovery_empty_stt',
              workspaceOpened: record.sessionState.workspaceOpened,
              floorState: FLOOR_STATES.THINKING_PAUSE,
              tokenUsage: record.sessionState.tokenUsage,
            });
          }
          return;
        }

        const displayText = alignDeixis({
          speechSegment,
          dwells: record.turnDwells || [],
          changeOps: record.turnOps || [],
          graph: record.sessionState.graph,
        });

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
            timings: {
              turnIdx: (record?.sessionState?.turnTimings?.length || 0) + 1,
              endOfSpeechT,
              sttDoneT,
              signalsDoneT: null,
              firstReplyTokenT: null,
              firstTtsReadyT: null,
              firstAudioPlayedT: null,
            },
          })
        );
      } catch (err) {
        logger.error({ err: err.message, sessionId }, 'Voice audio:turn processing failed');
        const recoveryLine = "Sorry, I missed that — could you repeat what you just said?";
        io.to(sessionId).emit('interviewer:token', { token: recoveryLine });
        const audio = await synthesizer({ text: recoveryLine }).catch(() => null);
        if (audio) {
          io.to(sessionId).emit('interviewer:audio', { ...audio, seq: 0 });
        }
        const rec = await sessionStore.load(sessionId).catch(() => null);
        io.to(sessionId).emit('interviewer:done', {
          text: recoveryLine,
          t: Date.now(),
          interrupted: false,
          phase: rec?.sessionState?.phase || 'intro',
          workspaceOpened: Boolean(rec?.sessionState?.workspaceOpened),
          floorState: FLOOR_STATES.THINKING_PAUSE,
          tokenUsage: rec?.sessionState?.tokenUsage,
        });
        io.to(sessionId).emit('interviewer:floor', {
          status: 'error',
          floorState: FLOOR_STATES.THINKING_PAUSE,
        });
        socket.emit('error', { message: 'Voice transcription failed. Try speaking again.' });
      }
    });

    socket.on('barge_in', async (payload) => {
      const check = await requireAuthedEvent(payload, { checkRate: false });
      if (!check) return;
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
      const check = await requireAuthedEvent(payload, { checkRate: false });
      if (!check) return;
      const parsed = SocketPayloads.sessionPause.safeParse(payload);
      if (!parsed.success || parsed.data.sessionId !== authedSessionId) return;
      const record = check.record;
      if (!record || record.ended) return;

      pauseSession(record.sessionState, Date.now());
      await sessionStore.persist(authedSessionId);
      const problem = problemBank.getById(record.problemId);
      io.to(authedSessionId).emit('session:state', toPublicSessionView(record, problem));
    });

    socket.on('session:resume', async (payload) => {
      const check = await requireAuthedEvent(payload, { checkRate: false });
      if (!check) return;
      const parsed = SocketPayloads.sessionResume.safeParse(payload);
      if (!parsed.success || parsed.data.sessionId !== authedSessionId) return;
      const record = check.record;
      if (!record || record.ended) return;

      resumeSession(record.sessionState, Date.now());
      await sessionStore.persist(authedSessionId);
      const problem = problemBank.getById(record.problemId);
      io.to(authedSessionId).emit('session:state', toPublicSessionView(record, problem));
    });

    socket.on('session:end', async (payload) => {
      const check = await requireAuthedEvent(payload, { checkRate: false });
      if (!check) return;
      const parsed = SocketPayloads.sessionEnd.safeParse(payload);
      if (!parsed.success || parsed.data.sessionId !== authedSessionId) return;

      activeAbortControllers.get(authedSessionId)?.abort();
      clearFloorReleaseTimer(authedSessionId);
      clearPendingContinuation(authedSessionId);
      const record = check.record;
      if (!record) return;
      const ended = await sessionStore.endSession(authedSessionId, record.sessionToken);
      if (!ended.ok) return;

      io.to(authedSessionId).emit('session:ended', {
        session: toPublicSessionView(ended.record, ended.problem),
        coverage: ended.coverageSummary,
        detailedFeedback: ended.detailedFeedback,
        sessionLog: ended.sessionLog,
      });
    });

    socket.on('disconnect', () => {
      if (authedSessionId) {
        const roomSockets = io.sockets.adapter.rooms.get(authedSessionId);
        if (!roomSockets || roomSockets.size === 0) {
          clearFloorReleaseTimer(authedSessionId);
        }
      }
      logger.debug({ socketId: socket.id, sessionId: authedSessionId }, 'Socket disconnected');
    });
  });
}
