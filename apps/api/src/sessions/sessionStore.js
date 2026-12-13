import crypto from 'node:crypto';
import { createClassifierState, getClassifierSnapshot } from '../canvas/classifier.js';
import { getPhaseBudgetMs } from '../engine/director.js';
import { generateDetailedFeedback } from '../llm/feedbackGenerator.js';
import { createSessionState } from '../engine/sessionState.js';
import { toPublicProblem } from '../problems/problemBank.js';
import { getEnv } from '../../config/env.js';
import { getRedisClient } from '../../config/redis.js';
import { logger } from '../../config/logger.js';

const SESSION_TTL_SEC = 60 * 60 * 4; // 4 hours

function safeTokenEqual(a = '', b = '') {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Strips server-only rubric descriptions, hiddenRequirements, and probes.
 */
export function toPublicSessionView(record, problem) {
  const { sessionState, ended, coverageSummary } = record;
  return {
    sessionId: sessionState.sessionId,
    problem: toPublicProblem(problem),
    durationMin: sessionState.durationMin,
    startedAt: sessionState.startedAt,
    phase: sessionState.phase,
    phaseStartedAt: sessionState.phaseStartedAt,
    phaseBudgetMs: getPhaseBudgetMs(sessionState.phase, sessionState.durationMin),
    paused: sessionState.paused,
    pausedAt: sessionState.pausedAt,
    pausedTotalMs: sessionState.pausedTotalMs,
    workspaceOpened: sessionState.workspaceOpened,
    flowStage: sessionState.flowStage || 'warmup_intro',
    floorState: sessionState.floorState || 'thinking_pause',
    openQuestion: sessionState.openQuestion || null,
    parkingLot: sessionState.parkingLot || [],
    transcript: sessionState.transcript,
    graph: sessionState.graph,
    tokenUsage: sessionState.tokenUsage,
    ended: Boolean(ended),
    coverageSummary: coverageSummary || null,
    detailedFeedback: record.detailedFeedback || null,
    sessionLog: record.sessionLog || null,
  };
}

export function buildSessionLog(record) {
  const s = record?.sessionState || {};
  return {
    sessionId: s.sessionId,
    problemId: s.problemId || record?.problemId,
    startedAt: s.startedAt,
    endedAt: record?.endedAt || Date.now(),
    durationMin: s.durationMin || 45,
    events: s.eventLog || [],
    transcript: s.transcript || [],
    timings: s.turnTimings || [],
    tokenUsage: s.tokenUsage || null,
    turnLogs: s.turnLogs || [],
  };
}

function hydrateClassifier(snapshot) {
  const classifier = createClassifierState();
  if (!snapshot) return classifier;
  classifier.graph = snapshot.graph || { nodes: [], edges: [], notes: [] };
  classifier.revisions = snapshot.revisions || [];
  classifier.pendingProbes = snapshot.pendingProbes || [];
  classifier.abandonedNotes = snapshot.abandonedNotes || [];
  classifier.archivedAttempts = snapshot.archivedAttempts || [];
  classifier.scratchDiscardedCount = snapshot.scratchDiscardedCount || 0;
  classifier.lastDiagramCommitT = snapshot.lastDiagramCommitT ?? null;
  classifier.lastHesitationProbeT = snapshot.lastHesitationProbeT ?? null;
  return classifier;
}

/**
 * Manages active sessions with unguessable IDs + tokens, Redis persistence with 4h TTL,
 * and a development-only in-memory Map fallback when Redis is disconnected.
 */
export function createSessionStore({ problemBank, feedbackLlmClient = null } = {}) {
  const memory = new Map();
  let warnedDevFallback = false;

  async function persist(sessionId) {
    const record = memory.get(sessionId);
    if (!record) return;

    const redis = getRedisClient();
    if (!redis || redis.status !== 'ready') {
      if (!warnedDevFallback && process.env.NODE_ENV === 'production') {
        warnedDevFallback = true;
        logger.warn(
          'Redis is not ready; in-memory session store fallback is for development only'
        );
      }
      return;
    }

    try {
      const payload = JSON.stringify({
        sessionToken: record.sessionToken,
        problemId: record.problemId,
        sessionState: record.sessionState,
        classifierSnapshot: getClassifierSnapshot(record.classifier),
        ended: record.ended,
        coverageSummary: record.coverageSummary || null,
        detailedFeedback: record.detailedFeedback || null,
        sessionLog: record.sessionLog || null,
      });
      await redis.set(`designround:session:${sessionId}`, payload, 'EX', SESSION_TTL_SEC);
    } catch (err) {
      logger.warn({ err: err.message, sessionId }, 'Failed to persist session to Redis');
    }
  }

  async function load(sessionId) {
    if (memory.has(sessionId)) {
      return memory.get(sessionId);
    }

    const redis = getRedisClient();
    if (!redis || redis.status !== 'ready') return null;

    try {
      const raw = await redis.get(`designround:session:${sessionId}`);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const record = {
        sessionToken: parsed.sessionToken,
        problemId: parsed.problemId,
        sessionState: parsed.sessionState,
        classifier: hydrateClassifier(parsed.classifierSnapshot),
        turnDwells: [],
        turnOps: [],
        pendingCommit: null,
        prevCommittedGraph: parsed.sessionState.graph || { nodes: [], edges: [], notes: [] },
        turnStartT: parsed.sessionState.lastCandidateActivityT || Date.now(),
        ended: Boolean(parsed.ended),
        coverageSummary: parsed.coverageSummary || null,
        detailedFeedback: parsed.detailedFeedback || null,
        sessionLog: parsed.sessionLog || null,
        lastSilenceNudgeAt: 0,
        nudgedForCurrentSilence: false,
      };
      memory.set(sessionId, record);
      return record;
    } catch (err) {
      logger.warn({ err: err.message, sessionId }, 'Failed to load session from Redis');
      return null;
    }
  }

  async function createSession({ problemId = 'url-shortener', durationMin = 45 } = {}) {
    const problem = problemBank.getById(problemId) || problemBank.listAll()[0];
    if (!problem) {
      throw new Error('No problems available in problem bank');
    }

    const sessionId = crypto.randomUUID();
    const sessionToken = crypto.randomBytes(24).toString('hex');
    const startedAt = Date.now();

    const { sessionTokenCap } = getEnv();
    const sessionState = createSessionState({
      sessionId,
      problem,
      durationMin,
      startedAt,
      tokenCap: sessionTokenCap,
    });

    const openingGreeting =
      "Hey, good to meet you! I'm your DesignRound interviewer. Today we'll start with a quick chat and a couple of engineering questions, then jump into a system design whiteboard together. To kick us off, tell me a bit about yourself and what you've been building lately.";
    sessionState.transcript.push({
      role: 'interviewer',
      text: openingGreeting,
      t: startedAt,
    });

    const record = {
      sessionToken,
      problemId: problem.id,
      sessionState,
      classifier: createClassifierState(),
      turnDwells: [],
      turnOps: [],
      pendingCommit: null,
      prevCommittedGraph: { nodes: [], edges: [], notes: [] },
      turnStartT: startedAt,
      ended: false,
      coverageSummary: null,
      detailedFeedback: null,
      callGreetedVoice: false,
      lastSilenceNudgeAt: 0,
      nudgedForCurrentSilence: false,
    };

    memory.set(sessionId, record);
    await persist(sessionId);

    return { record, problem };
  }

  async function verifySession(sessionId, sessionToken) {
    if (!sessionId || !sessionToken) return { ok: false, reason: 'missing_credentials' };
    const record = await load(sessionId);
    if (!record) return { ok: false, reason: 'not_found' };
    if (!safeTokenEqual(record.sessionToken, sessionToken)) {
      return { ok: false, reason: 'unauthorized' };
    }
    const problem = problemBank.getById(record.problemId);
    return { ok: true, record, problem };
  }

  async function endSession(sessionId, sessionToken, { llmClient = null } = {}) {
    const check = await verifySession(sessionId, sessionToken);
    if (!check.ok) return check;
    const { record, problem } = check;
    record.ended = true;
    record.endedAt = Date.now();
    const feedback = await generateDetailedFeedback({
      sessionState: record.sessionState,
      problem,
      llmClient: llmClient || feedbackLlmClient,
    });
    record.coverageSummary = feedback.coverage;
    record.detailedFeedback = feedback;
    record.sessionLog = buildSessionLog(record);
    await persist(sessionId);
    return {
      ok: true,
      record,
      problem,
      coverageSummary: record.coverageSummary,
      detailedFeedback: feedback,
      sessionLog: record.sessionLog,
    };
  }

  return {
    createSession,
    verifySession,
    persist,
    load,
    endSession,
  };
}
