import {
  createClassifierState,
  getClassifierSnapshot,
  processChangeBatch,
  processCursorDwell,
  processDiagramCommit,
} from '../canvas/classifier.js';
import { decideNextAction } from './director.js';
import { decideNaturalAction } from './naturalFlow.js';
import { getPhaseRubricItems, markRubricItemState } from './rubric.js';
import { createSessionState } from './sessionState.js';
import { assembleCandidateTurn } from './turnAssembler.js';

/**
 * Replays a recorded session event log through the classifier, turn assembler,
 * mocked/injected evaluator, and deterministic Director.
 */
export async function replaySession({
  problem,
  durationMin = 45,
  startedAt = 0,
  events = [],
  mockEvaluator = async () => ({}),
}) {
  const sessionState = createSessionState({
    sessionId: `replay-${problem.id}`,
    problem,
    durationMin,
    startedAt,
  });

  const classifier = createClassifierState();
  const phaseItemsMap = getPhaseRubricItems(problem);

  let prevCommittedGraph = { nodes: [], edges: [], notes: [] };
  let turnDwells = [];
  let pendingCommit = null;
  let turnStartT = startedAt;

  const directives = [];
  const turnRecords = [];

  function syncClassifierToSession(nowT) {
    const snap = getClassifierSnapshot(classifier, nowT);
    sessionState.graph = snap.graph;
    sessionState.revisionHistory = snap.revisions.map((r) => ({
      replaced: r.replaced,
      with: r.with,
      t: r.t,
    }));

    for (const probe of snap.pendingProbes) {
      const exists = sessionState.pendingProbes.some(
        (p) => p.text === probe.text && p.source === probe.source
      );
      if (!exists) {
        sessionState.pendingProbes.push({ ...probe });
      }
    }
  }

  async function runDirectorAndRecord(turnData, nowT, candidatePaused = true) {
    const currentItems = phaseItemsMap[sessionState.phase] || [];
    const evalResult = await mockEvaluator({
      turn: turnData,
      sessionState,
      phaseItems: currentItems,
    });

    const newlyCoveredItems = [];
    for (const item of evalResult.covered || []) {
      if (sessionState.rubric[item.id] && !sessionState.rubric[item.id].covered) {
        sessionState.rubric[item.id] = {
          covered: true,
          t: nowT,
          quote: item.quote || '',
        };
        newlyCoveredItems.push(item.id);
      }
    }

    for (const dec of evalResult.decisions || []) {
      sessionState.decisions.push({ what: dec.what, reason: dec.reason, t: nowT });
    }

    const directive = decideNextAction(sessionState, {
      factualErrors: evalResult.factualErrors || [],
      askedQuestion: evalResult.askedQuestion || null,
      newlyCoveredItems,
      candidatePaused,
      nowMs: nowT,
      problem,
    });

    directives.push({ t: nowT, phase: sessionState.phase, directive });
    return directive;
  }

  for (const evt of events) {
    if (evt.type === 'change:batch') {
      processChangeBatch(classifier, evt.ops || []);
      const lastT = evt.ops?.[evt.ops.length - 1]?.t ?? turnStartT;
      sessionState.lastCandidateActivityT = lastT;
      syncClassifierToSession(lastT);
    } else if (evt.type === 'diagram:commit') {
      prevCommittedGraph = structuredClone(classifier.graph);
      processDiagramCommit(classifier, evt.commit);
      pendingCommit = evt.commit;
      sessionState.lastCandidateActivityT = evt.commit.t;
      syncClassifierToSession(evt.commit.t);
    } else if (evt.type === 'cursor:dwell') {
      processCursorDwell(classifier, evt.dwell, false);
      turnDwells.push(evt.dwell);
      sessionState.lastCandidateActivityT = evt.dwell.endT;
      syncClassifierToSession(evt.dwell.endT);
    } else if (evt.type === 'user:text') {
      const nowT = evt.t;
      const silenceBeforeSec = Math.max(0, (nowT - sessionState.lastCandidateActivityT) / 1000);
      const durationSec = Math.max(0, (nowT - turnStartT) / 1000);

      const turn = assembleCandidateTurn({
        text: evt.text,
        durationSec,
        silenceBeforeSec,
        dwells: turnDwells,
        commit: pendingCommit,
        prevGraph: prevCommittedGraph,
        graph: sessionState.graph,
      });

      turnRecords.push({ t: nowT, ...turn });
      sessionState.transcript.push({ role: 'candidate', text: evt.text, t: nowT });
      sessionState.lastCandidateActivityT = nowT;

      await runDirectorAndRecord(turn, nowT, evt.candidatePaused ?? true);

      turnDwells = [];
      pendingCommit = null;
      turnStartT = nowT;
    } else if (evt.type === 'tick') {
      const nowT = evt.t;
      syncClassifierToSession(nowT);

      const turn = assembleCandidateTurn({
        text: '',
        durationSec: Math.max(0, (nowT - turnStartT) / 1000),
        silenceBeforeSec: Math.max(0, (nowT - sessionState.lastCandidateActivityT) / 1000),
        dwells: turnDwells,
        commit: pendingCommit,
        prevGraph: prevCommittedGraph,
        graph: sessionState.graph,
      });

      turnRecords.push({ t: nowT, ...turn });
      await runDirectorAndRecord(turn, nowT, evt.candidatePaused ?? true);

      turnDwells = [];
      pendingCommit = null;
      turnStartT = nowT;
    }
  }

  return {
    sessionState,
    directives,
    turnRecords,
    classifierSnapshot: getClassifierSnapshot(classifier),
  };
}

/**
 * Replays recorded multimodal events through Floor Control, structured signals,
 * deterministic natural Director, openQuestion tracker, and parkingLot.
 */
export async function replayNaturalDirector({
  problem,
  durationMin = 45,
  startedAt = 0,
  events = [],
  mockSignalExtractor = async () => ({}),
  mockEvaluator = async () => ({}),
}) {
  const sessionState = createSessionState({
    sessionId: `natural-replay-${problem.id}`,
    problem,
    durationMin,
    startedAt,
  });

  const classifier = createClassifierState();
  const directives = [];
  let userSpeaking = false;
  let isInterviewerSpeaking = false;

  for (const evt of events) {
    if (evt.type === 'speech:status') {
      userSpeaking = Boolean(evt.speaking);
      if (userSpeaking) sessionState.lastCandidateActivityT = evt.t;
      continue;
    }

    if (evt.type === 'typing:status') {
      sessionState.lastTypingT = evt.t;
      sessionState.lastCandidateActivityT = evt.t;
      continue;
    }

    if (evt.type === 'change:batch') {
      processChangeBatch(classifier, evt.ops || []);
      const lastT = evt.ops?.[evt.ops.length - 1]?.t ?? startedAt;
      sessionState.lastCanvasActivityT = lastT;
      sessionState.lastCandidateActivityT = lastT;
      sessionState.graph = getClassifierSnapshot(classifier, lastT).graph;
      continue;
    }

    if (evt.type === 'playback:done') {
      isInterviewerSpeaking = false;
      sessionState.floorState = 'thinking_pause';
      continue;
    }

    if (evt.type === 'user:text' || evt.type === 'tick') {
      const nowT = evt.t;
      const isSilenceNudge = evt.type === 'tick' && Boolean(evt.isSilenceNudge);
      const signals =
        evt.signals ||
        (evt.type === 'user:text'
          ? await mockSignalExtractor({ text: evt.text, sessionState, t: nowT })
          : {
              answeredLastQuestion: true,
              midThought: false,
              askedQuestion: null,
              activeThread: null,
            });

      const evalResult = evt.evalResult || (await mockEvaluator({ evt, sessionState }));
      const newlyCoveredItems = [];
      for (const item of evalResult.covered || []) {
        if (sessionState.rubric[item.id] && !sessionState.rubric[item.id].covered) {
          markRubricItemState(sessionState, item.id, {
            status: 'covered',
            quote: item.quote || '',
            t: nowT,
          });
          newlyCoveredItems.push(item.id);
        }
      }
      for (const item of evalResult.partial || []) {
        if (sessionState.rubric[item.id] && !sessionState.rubric[item.id].covered) {
          markRubricItemState(sessionState, item.id, {
            status: 'partial',
            quote: item.quote || '',
            gap: item.gap || '',
            t: nowT,
          });
        }
      }

      if (evt.type === 'user:text') {
        userSpeaking = false;
        sessionState.lastCandidateActivityT = nowT;
        sessionState.lastCandidateSpeechT = nowT;
        sessionState.transcript.push({ role: 'candidate', text: evt.text, t: nowT });
      }

      const directive = decideNaturalAction(sessionState, {
        signals,
        factualErrors: evalResult.factualErrors || [],
        askedQuestion: signals.askedQuestion || evalResult.askedQuestion || null,
        newlyCoveredItems,
        candidateText: evt.text || '',
        userSpeaking,
        isInterviewerSpeaking,
        isSilenceNudge,
        nowMs: nowT,
        problem,
        warmupMaxMs: evt.warmupMaxMs,
      });

      directives.push({
        t: nowT,
        flowStage: sessionState.flowStage,
        floorState: directive.floorState,
        openQuestion: sessionState.openQuestion ? { ...sessionState.openQuestion } : null,
        parkingLot: sessionState.parkingLot.map((p) => ({ ...p })),
        directive,
      });
    }
  }

  return { sessionState, directives };
}
