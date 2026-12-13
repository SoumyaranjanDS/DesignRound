import { SocketPayloads } from '@designround/shared';
import { logger } from '../../config/logger.js';
import {
  getClassifierSnapshot,
  processChangeBatch,
  processCursorDwell,
  processDiagramCommit,
} from '../canvas/classifier.js';
import { decideNextAction, getPhaseBudgetMs, SILENCE_NUDGE_MS } from '../engine/director.js';
import { getPhaseRubricItems } from '../engine/rubric.js';
import { pauseSession, resumeSession } from '../engine/sessionState.js';
import { assembleCandidateTurn } from '../engine/turnAssembler.js';
import { evaluateCandidateTurn } from '../llm/evaluator.js';
import { generateInterviewerReply } from '../llm/interviewer.js';
import { toPublicSessionView } from '../sessions/sessionStore.js';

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
 * Registers full M2 Socket.IO interview lifecycle + M1 canvas pipeline handlers.
 */
export function registerInterviewHandlers(
  io,
  {
    problemBank,
    sessionStore,
    evaluator = evaluateCandidateTurn,
    interviewer = generateInterviewerReply,
    silenceCheckIntervalMs = 5000,
  }
) {
  const sessionLocks = new Map();
  const activeSilenceWatchers = new Map();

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
  }) {
    const { sessionState } = record;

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
        reason: directive.meta?.reason || 'intro_complete',
      });
    }

    const replyText = await interviewer({
      directive,
      sessionState,
      problem,
      turnRecordText,
      onToken: (token) => {
        io.to(roomId).emit('interviewer:token', { token });
      },
      onFallback: (fallbackText) => {
        io.to(roomId).emit('interviewer:token', { token: `${fallbackText} ` });
      },
    });

    const doneT = Date.now();
    sessionState.transcript.push({
      role: 'interviewer',
      text: replyText,
      t: doneT,
    });

    await sessionStore.persist(sessionState.sessionId);

    io.to(roomId).emit('interviewer:done', {
      text: replyText,
      t: doneT,
      phase: sessionState.phase,
      phaseStartedAt: sessionState.phaseStartedAt,
      phaseBudgetMs: getPhaseBudgetMs(sessionState.phase, sessionState.durationMin),
      directiveIntent: directive.intent,
      workspaceOpened: sessionState.workspaceOpened,
      tokenUsage: sessionState.tokenUsage,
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
      if (!record || record.ended || record.sessionState.paused) return;

      const nowMs = Date.now();
      const silentMs = nowMs - record.sessionState.lastCandidateActivityT;
      if (
        !record.nudgedForCurrentSilence &&
        silentMs > SILENCE_NUDGE_MS &&
        nowMs - record.lastSilenceNudgeAt > SILENCE_NUDGE_MS
      ) {
        record.lastSilenceNudgeAt = nowMs;
        record.nudgedForCurrentSilence = true;
        await withSessionLock(sessionId, async () => {
          const problem = problemBank.getById(record.problemId);
          if (!problem || record.ended || record.sessionState.paused) return;
          const prevPhase = record.sessionState.phase;
          const prevWorkspace = record.sessionState.workspaceOpened;
          const directive = decideNextAction(record.sessionState, { nowMs, problem });
          await emitInterviewerResponse({
            roomId: sessionId,
            record,
            problem,
            directive,
            turnRecordText: `Silence duration: ${Math.round(silentMs / 1000)} s`,
            prevPhase,
            prevWorkspaceOpened: prevWorkspace,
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
      await withSessionLock(sessionId, async () => {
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

        const lastInterviewerLine =
          [...sessionState.transcript].reverse().find((m) => m.role === 'interviewer')?.text || '';

        sessionState.lastCandidateActivityT = nowMs;
        record.nudgedForCurrentSilence = false;
        sessionState.transcript.push({
          role: 'candidate',
          text: parsed.data.text,
          t: nowMs,
        });

        const turn = assembleCandidateTurn({
          text: parsed.data.text,
          durationSec,
          silenceBeforeSec,
          dwells: record.turnDwells,
          commit: record.pendingCommit,
          prevGraph: record.prevCommittedGraph,
          graph: sessionState.graph,
        });

        const allPhaseItems = getPhaseRubricItems(problem)[sessionState.phase] || [];
        const uncoveredItems = allPhaseItems.filter((it) => !sessionState.rubric[it.id]?.covered);
        const evalContext = lastInterviewerLine
          ? `Interviewer just asked: ${lastInterviewerLine}\n${turn.recordText}`
          : turn.recordText;

        const evalResult = await evaluator({
          turnRecordText: evalContext,
          phaseItems: uncoveredItems,
          expectedComponents: problem.expectedComponents,
          sessionState,
        });

        const newlyCoveredItems = [];
        for (const item of evalResult.covered || []) {
          if (sessionState.rubric[item.id] && !sessionState.rubric[item.id].covered) {
            sessionState.rubric[item.id] = {
              covered: true,
              t: nowMs,
              quote: item.quote || '',
            };
            newlyCoveredItems.push(item.id);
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
            newlyCoveredItems.push('clarifying_questions');
          }
        }

        for (const dec of evalResult.decisions || []) {
          sessionState.decisions.push({ what: dec.what, reason: dec.reason, t: nowMs });
        }

        const prevPhase = sessionState.phase;
        const prevWorkspaceOpened = sessionState.workspaceOpened;

        const directive = decideNextAction(sessionState, {
          factualErrors: evalResult.factualErrors || [],
          askedQuestion: evalResult.askedQuestion || null,
          newlyCoveredItems,
          candidatePaused: true,
          nowMs,
          problem,
        });

        record.turnDwells = [];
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
        });
      });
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

      const record = await sessionStore.load(authedSessionId);
      if (!record) return;
      const ended = await sessionStore.endSession(authedSessionId, record.sessionToken);
      if (!ended.ok) return;

      io.to(authedSessionId).emit('session:ended', {
        session: toPublicSessionView(ended.record, ended.problem),
        coverage: ended.coverageSummary,
      });
    });

    socket.on('disconnect', () => {
      logger.debug({ socketId: socket.id, sessionId: authedSessionId }, 'Socket disconnected');
    });
  });
}
