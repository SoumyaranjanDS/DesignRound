import { buildSessionRubric } from './rubric.js';

/**
 * Creates a live SessionState matching Section 8.1 of req.txt,
 * extended with pause tracking, token cap accounting, and phase warning state.
 */
export function createSessionState({
  sessionId,
  problem,
  durationMin = 45,
  startedAt = Date.now(),
  tokenCap = 200_000,
}) {
  return {
    sessionId,
    problemId: problem.id,
    durationMin,
    startedAt,
    phase: 'intro',
    phaseStartedAt: startedAt,
    flowStage: 'warmup_intro',
    theoryTurns: 0,
    floorState: 'thinking_pause',
    openQuestion: null, // { text, thread, status: 'open' | 'answered' | 'deflected', askedAt }
    parkingLot: [], // Array<{ topic, question, reason, addedAt, resolved }>
    topicProbeCounts: {}, // { [thread]: count }
    speechStats: {
      interviewerMs: 0,
      candidateMs: 0,
      lastQuestionAt: null,
    },
    wrapUpCompleted: false,
    interviewerNotes: [],
    requirements: [],
    decisions: [],
    statedFacts: [],
    lastQuestions: [],
    graph: { nodes: [], edges: [], notes: [] },
    revisionHistory: [],
    rubric: buildSessionRubric(problem),
    clarifyingQuestionsCount: 0,
    hintsUsed: [],
    pendingProbes: [],
    transcript: [],
    lastCandidateActivityT: startedAt,
    lastCandidateSpeechT: null,
    lastCanvasActivityT: null,
    lastTypingT: null,
    paused: false,
    pausedAt: null,
    pausedTotalMs: 0,
    phaseWarned70: {},
    lastTargetItem: null,
    workspaceOpened: false,
    tokenUsage: {
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      cap: tokenCap,
    },
  };
}

export function pauseSession(sessionState, nowMs = Date.now()) {
  if (sessionState.paused) return sessionState;
  sessionState.paused = true;
  sessionState.pausedAt = nowMs;
  return sessionState;
}

export function resumeSession(sessionState, nowMs = Date.now()) {
  if (!sessionState.paused) return sessionState;
  const pausedDuration = sessionState.pausedAt ? Math.max(0, nowMs - sessionState.pausedAt) : 0;
  sessionState.pausedTotalMs += pausedDuration;
  sessionState.phaseStartedAt += pausedDuration;
  sessionState.lastCandidateActivityT += pausedDuration;
  sessionState.paused = false;
  sessionState.pausedAt = null;
  return sessionState;
}
