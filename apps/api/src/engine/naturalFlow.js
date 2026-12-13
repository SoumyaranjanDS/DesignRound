import { pruneAndResolvePendingProbes } from '../canvas/classifier.js';
import {
  BUDGET_OVERTIME_FACTOR,
  BUDGET_WARNING_FACTOR,
  getNextPhase,
  getPhaseBudgetMs,
  SILENCE_NUDGE_MS,
} from './director.js';
import { computeFloorState } from './floorControl.js';
import { getMissingItemsForPhase, isPhaseComplete } from './rubric.js';

export const WARMUP_MAX_DURATION_MS = 180_000;
export const MAX_INTERVIEWER_TALK_SHARE = 0.3;
export const MIN_QUESTION_GAP_MS = 12_000;
export const MAX_PROBES_PER_TOPIC = 2;
export const WRAP_UP_TIME_FRACTION = 0.9;
export const AUTO_END_TIME_FRACTION = 0.98;

function ensureTrackingFields(sessionState) {
  if (!Array.isArray(sessionState.parkingLot)) {
    sessionState.parkingLot = [];
  }
  if (!sessionState.floorState) {
    sessionState.floorState = 'thinking_pause';
  }
  if (!sessionState.topicProbeCounts || typeof sessionState.topicProbeCounts !== 'object') {
    sessionState.topicProbeCounts = {};
  }
  if (!sessionState.speechStats || typeof sessionState.speechStats !== 'object') {
    sessionState.speechStats = { interviewerMs: 0, candidateMs: 0, lastQuestionAt: null };
  }
  if (typeof sessionState.consecutiveNoReplies !== 'number') {
    sessionState.consecutiveNoReplies = 0;
  }
  if (!Array.isArray(sessionState.lastQuestions)) {
    sessionState.lastQuestions = [];
  }
}

const QUESTION_STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'to', 'of', 'in', 'on', 'for', 'with', 'how', 'what', 'why',
  'would', 'could', 'you', 'your', 'this', 'that', 'about', 'can', 'we', 'are', 'is', 'do',
]);

export function hasHighQuestionOverlap(candidateText = '', recentQuestions = []) {
  const toWords = (str) =>
    String(str || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !QUESTION_STOP_WORDS.has(w));

  const candWords = [...new Set(toWords(candidateText))];
  if (candWords.length === 0) return false;

  for (const prev of (recentQuestions || []).slice(-3)) {
    const prevSet = new Set(toWords(prev));
    if (prevSet.size === 0) continue;
    let overlap = 0;
    for (const w of candWords) {
      if (prevSet.has(w)) overlap += 1;
    }
    const ratio = overlap / Math.min(candWords.length, prevSet.size);
    if (ratio >= 0.65) return true;
  }
  return false;
}

function recordPlannedQuestion(sessionState, text) {
  if (!text) return;
  if (!Array.isArray(sessionState.lastQuestions)) sessionState.lastQuestions = [];
  sessionState.lastQuestions.push(String(text));
  if (sessionState.lastQuestions.length > 3) {
    sessionState.lastQuestions = sessionState.lastQuestions.slice(-3);
  }
}

function addToParkingLot(sessionState, entry) {
  const exists = sessionState.parkingLot.some(
    (p) => !p.resolved && p.topic === entry.topic && p.question === entry.question
  );
  if (!exists) {
    sessionState.parkingLot.push({
      topic: entry.topic,
      question: entry.question || entry.topic,
      reason: entry.reason || 'deflected',
      addedAt: entry.addedAt,
      resolved: false,
    });
  }
}

function setOpenQuestion(sessionState, { text, thread, nowMs, recordQuestionTime = true }) {
  sessionState.openQuestion = {
    text,
    thread: thread || 'general',
    status: 'open',
    askedAt: nowMs,
  };
  if (recordQuestionTime) {
    sessionState.speechStats.lastQuestionAt = nowMs;
  }
}

function getEffectiveElapsedMs(sessionState, nowMs) {
  const effectiveNow = sessionState.paused && sessionState.pausedAt ? sessionState.pausedAt : nowMs;
  return Math.max(0, effectiveNow - sessionState.startedAt - (sessionState.pausedTotalMs || 0));
}

function getInterviewerShare(sessionState) {
  const iMs = sessionState.speechStats?.interviewerMs || 0;
  const cMs = sessionState.speechStats?.candidateMs || 0;
  const total = iMs + cMs;
  return total > 0 ? iMs / total : 0;
}

/**
 * Deterministic Director driven by structured signals, speaking-time balance, floor control,
 * probe expiry/resolution, per-topic depth caps, inner rubric phases, and time budgets:
 * - Returns `{ intent: 'no_reply', shouldSpeak: false }` when interviewer talks > 30% or within min question gap
 * - Caps topic probe depth (`MAX_PROBES_PER_TOPIC`), parking exhausted/deflected threads
 * - Advances inner phases (`requirements` -> `estimation` -> `api_data` -> `high_level` -> `deep_dive` -> `failure`)
 * - Moves cleanly to `wrap_up` at >= 90% of durationMin and triggers auto-end with feedback report
 */
export function decideNaturalAction(
  sessionState,
  {
    signals = {},
    factualErrors = [],
    askedQuestion = null,
    newlyCoveredItems = [],
    candidateText = '',
    userSpeaking = false,
    isInterviewerSpeaking = false,
    isSilenceNudge = false,
    nowMs = Date.now(),
    problem = null,
    voiceEnabled = false,
    explicitChatTurn = false,
    allowNoReply = true,
    warmupMaxMs = WARMUP_MAX_DURATION_MS,
    minQuestionGapMs = MIN_QUESTION_GAP_MS,
    maxInterviewerShare = MAX_INTERVIEWER_TALK_SHARE,
    maxTopicProbes = MAX_PROBES_PER_TOPIC,
  } = {}
) {
  ensureTrackingFields(sessionState);

  const normalizedSignals = {
    answeredLastQuestion:
      typeof signals?.answeredLastQuestion === 'boolean' ? signals.answeredLastQuestion : true,
    midThought: explicitChatTurn ? false : Boolean(signals?.midThought),
    askedQuestion: signals?.askedQuestion ?? askedQuestion ?? null,
    activeThread: signals?.activeThread ?? null,
  };

  if (normalizedSignals.activeThread) {
    sessionState.activeThread = normalizedSignals.activeThread;
  }

  // 1. Floor Control check: interviewer ONLY initiates speech during a clean `thinking_pause`
  const floorCheck = computeFloorState(sessionState, {
    nowMs,
    userSpeaking,
    isInterviewerSpeaking,
    signalMidThought: !isSilenceNudge && normalizedSignals.midThought,
  });
  sessionState.floorState = floorCheck.floorState;

  if (!floorCheck.canInterviewerSpeak && !explicitChatTurn) {
    return {
      intent: 'wait_floor',
      shouldSpeak: false,
      targetItem: floorCheck.reason,
      floorState: floorCheck.floorState,
      meta: { reason: floorCheck.reason },
      constraints: [],
    };
  }

  const trimmedText = String(candidateText || '').trim();
  const effectiveAsked = normalizedSignals.askedQuestion
    ? String(normalizedSignals.askedQuestion).trim()
    : null;

  // 2. Expire old probes (> 3m), drop probes for moved topics, or mark explained-aloud probes seen
  pruneAndResolvePendingProbes(sessionState, {
    candidateText: trimmedText,
    activeThread: normalizedSignals.activeThread,
    nowMs,
  });

  // 3. Track openQuestion ('open' | 'answered' | 'deflected') + parkingLot + topicProbeCounts
  let openQuestionTransition = null;
  let topicDepthExhausted = false;
  const stage = sessionState.flowStage || 'warmup_intro';

  if (!isSilenceNudge && trimmedText && sessionState.openQuestion?.status === 'open') {
    const prevThread = sessionState.openQuestion.thread;
    const threadShifted =
      Boolean(normalizedSignals.activeThread) && normalizedSignals.activeThread !== prevThread;

    if (normalizedSignals.answeredLastQuestion) {
      sessionState.openQuestion.status = 'answered';
      openQuestionTransition = 'answered';
      for (const item of sessionState.parkingLot) {
        if (!item.resolved && item.topic === prevThread) {
          item.resolved = true;
        }
      }
    } else if (threadShifted || (effectiveAsked && stage === 'design')) {
      sessionState.openQuestion.status = 'deflected';
      openQuestionTransition = 'deflected';
      addToParkingLot(sessionState, {
        topic: prevThread,
        question: sessionState.openQuestion.text,
        reason: effectiveAsked ? 'asked_clarification' : 'topic_shift',
        addedAt: nowMs,
      });
    } else {
      // Partial/weak answer on the same thread: check depth cap
      const depth = sessionState.topicProbeCounts[prevThread] || 0;
      if (depth >= maxTopicProbes) {
        sessionState.openQuestion.status = 'deflected';
        openQuestionTransition = 'depth_cap';
        topicDepthExhausted = true;
        addToParkingLot(sessionState, {
          topic: prevThread,
          question: sessionState.openQuestion.text,
          reason: 'depth_cap',
          addedAt: nowMs,
        });
      }
    }
  }

  const silenceThreshold = voiceEnabled ? 35_000 : SILENCE_NUDGE_MS;
  const effectiveSilenceMs = sessionState.paused
    ? 0
    : Math.max(0, nowMs - sessionState.lastCandidateActivityT);

  const totalBudgetMs = (sessionState.durationMin || 45) * 60_000;
  const totalElapsedMs = getEffectiveElapsedMs(sessionState, nowMs);

  // Silence nudges never advance warmup or open the board prematurely
  if (isSilenceNudge) {
    if (stage === 'design') {
      const parked = sessionState.parkingLot.find((p) => !p.resolved && p.reason !== 'depth_cap');
      if (parked) {
        parked.resolved = true;
        setOpenQuestion(sessionState, { text: parked.question, thread: parked.topic, nowMs });
        return {
          intent: 'revisit_parking_lot',
          shouldSpeak: true,
          targetItem: parked.topic,
          floorState: floorCheck.floorState,
          constraints: [
            `Candidate paused quietly. Gently return to "${parked.question}" on ${parked.topic}.`,
          ],
        };
      }
    }
    return {
      intent: 'nudge_silence',
      shouldSpeak: true,
      targetItem: stage === 'design' ? sessionState.phase : 'warmup_checkin',
      floorState: floorCheck.floorState,
      constraints: [
        stage === 'design'
          ? 'Candidate has been quiet for a while. Invite them warmly to share what they are thinking next.'
          : 'Candidate paused quietly during warmup. Check in gently in one short sentence without opening the whiteboard.',
      ],
    };
  }

  // Stage 1: Warmup Intro
  if (stage === 'warmup_intro') {
    if (!trimmedText || !normalizedSignals.answeredLastQuestion) {
      setOpenQuestion(sessionState, {
        text: 'Introduce yourself and your background',
        thread: 'warmup_intro',
        nowMs,
      });
      return {
        intent: 'follow_up_open_question',
        shouldSpeak: true,
        targetItem: 'warmup_intro',
        floorState: floorCheck.floorState,
        constraints: ['Greet them warmly and invite a brief introduction of their background.'],
      };
    }

    sessionState.flowStage = 'theory_warmup';
    sessionState.theoryTurns = 0;
    const targetThread = normalizedSignals.activeThread || 'theory_warmup';
    setOpenQuestion(sessionState, {
      text: 'Practical software engineering warmup question',
      thread: targetThread,
      nowMs,
    });
    return {
      intent: 'ask_missing_rubric',
      shouldSpeak: true,
      targetItem: 'theory_warmup_q1',
      floorState: floorCheck.floorState,
      constraints: [
        'Warmly acknowledge the candidate introduction in one short sentence.',
        'Ask ONE practical backend or software engineering warmup question tailored to their experience. Do NOT open the whiteboard yet.',
      ],
    };
  }

  // Stage 2: Theory Warmup — strictly requires openQuestion to be 'answered' before opening whiteboard
  if (stage === 'theory_warmup') {
    if (effectiveAsked) {
      return {
        intent: 'answer_question',
        shouldSpeak: true,
        targetItem: effectiveAsked,
        floorState: floorCheck.floorState,
        constraints: [
          'Answer or clarify their question concisely without switching topics or opening the whiteboard.',
        ],
      };
    }

    if (
      sessionState.openQuestion?.status === 'open' &&
      !normalizedSignals.answeredLastQuestion &&
      !topicDepthExhausted
    ) {
      const thread = sessionState.openQuestion.thread;
      sessionState.topicProbeCounts[thread] = (sessionState.topicProbeCounts[thread] || 0) + 1;
      return {
        intent: 'follow_up_open_question',
        shouldSpeak: true,
        targetItem: thread,
        floorState: floorCheck.floorState,
        constraints: [
          'The candidate has not finished answering your current warmup question cleanly. Ask ONE brief clarifying follow-up on the same topic.',
        ],
      };
    }

    const lastQuestionAnswered = sessionState.openQuestion?.status === 'answered';
    if (lastQuestionAnswered) {
      sessionState.theoryTurns = (sessionState.theoryTurns || 0) + 1;
    }

    const warmupElapsedMs = Math.max(0, nowMs - sessionState.startedAt);
    const readyForDesign =
      (lastQuestionAnswered || topicDepthExhausted) &&
      (sessionState.theoryTurns >= 2 || warmupElapsedMs >= warmupMaxMs);

    if (readyForDesign) {
      sessionState.flowStage = 'design';
      sessionState.phase = 'requirements';
      sessionState.phaseStartedAt = nowMs;
      sessionState.workspaceOpened = true;
      sessionState.speechStats.interviewerMs = 0;
      sessionState.speechStats.candidateMs = 0;
      setOpenQuestion(sessionState, {
        text: problem?.prompt || 'Requirements and scope clarification',
        thread: 'requirements',
        nowMs,
      });

      return {
        intent: 'transition_phase',
        shouldSpeak: true,
        targetItem: 'requirements',
        floorState: floorCheck.floorState,
        meta: { openWorkspace: true, reason: 'warmup_complete' },
        constraints: [
          'Acknowledge their warmup answer briefly.',
          `Transition into the design phase: share the prompt (${problem?.prompt || 'design a URL shortener.'}), tell them the whiteboard is open, and invite them to clarify scope and requirements.`,
        ],
      };
    }

    setOpenQuestion(sessionState, {
      text: 'Second engineering warmup question',
      thread: normalizedSignals.activeThread || 'theory_warmup',
      nowMs,
    });
    return {
      intent: 'ask_missing_rubric',
      shouldSpeak: true,
      targetItem: `theory_warmup_q${(sessionState.theoryTurns || 0) + 1}`,
      floorState: floorCheck.floorState,
      constraints: [
        'Acknowledge their answer briefly.',
        'Ask ONE short practical software engineering question from a fresh angle before starting system design.',
      ],
    };
  }

  // Stage 3: Design Stage — time-budget wrap-up, phase progression, speaking balance, & probes
  // 3a. Auto-complete when wrap_up answered or total budget reaches ~98%+
  if (
    sessionState.phase === 'wrap_up' &&
    ((trimmedText && normalizedSignals.answeredLastQuestion) ||
      totalElapsedMs >= totalBudgetMs * AUTO_END_TIME_FRACTION)
  ) {
    sessionState.wrapUpCompleted = true;
    return {
      intent: 'transition_phase',
      shouldSpeak: true,
      targetItem: 'completed',
      floorState: floorCheck.floorState,
      meta: { completed: true, autoEnd: true, reason: 'wrap_up_complete' },
      constraints: ['Thank the candidate warmly and conclude the interview cleanly.'],
    };
  }

  // 3b. Enter wrap_up at 90%–95% of total duration budget
  if (sessionState.phase !== 'wrap_up' && totalElapsedMs >= totalBudgetMs * WRAP_UP_TIME_FRACTION) {
    sessionState.phase = 'wrap_up';
    sessionState.phaseStartedAt = nowMs;
    pruneAndResolvePendingProbes(sessionState, { nowMs });
    setOpenQuestion(sessionState, {
      text: 'Summarize your design and key trade-offs',
      thread: 'wrap_up',
      nowMs,
    });
    return {
      intent: 'transition_phase',
      shouldSpeak: true,
      targetItem: 'wrap_up',
      floorState: floorCheck.floorState,
      meta: { reason: 'time_short' },
      constraints: [
        'Let them know time is nearly up and ask for a concise closing summary of their design and remaining trade-offs.',
      ],
    };
  }

  // 3c. Silence nudge inside design
  if (effectiveSilenceMs > silenceThreshold) {
    return {
      intent: 'nudge_silence',
      shouldSpeak: true,
      targetItem: sessionState.phase,
      floorState: floorCheck.floorState,
      constraints: [
        'Candidate has been quiet for a while. Invite them warmly to share what they are thinking next.',
      ],
    };
  }

  // 3d. Factual misconception -> always probe
  if (Array.isArray(factualErrors) && factualErrors.length > 0) {
    setOpenQuestion(sessionState, {
      text: factualErrors[0],
      thread: 'factual_error',
      nowMs,
    });
    return {
      intent: 'probe_error',
      shouldSpeak: true,
      targetItem: factualErrors[0],
      floorState: floorCheck.floorState,
      constraints: [
        'Probe this technical misconception with one natural question about consequences; do NOT lecture directly.',
      ],
    };
  }

  // 3e. Direct clarifying question from candidate -> always answer concisely
  if (effectiveAsked) {
    return {
      intent: 'answer_question',
      shouldSpeak: true,
      targetItem: effectiveAsked,
      floorState: floorCheck.floorState,
      meta: openQuestionTransition ? { openQuestionTransition } : undefined,
      constraints: [
        'Answer only what the candidate asked concretely using hiddenRequirements or reasonable scale, then hand the floor back to them.',
      ],
    };
  }

  // 3f. Advance inner design phases (`requirements -> estimation -> api_data -> high_level -> deep_dive -> failure -> wrap_up`)
  const phaseBudgetMs = getPhaseBudgetMs(sessionState.phase, sessionState.durationMin);
  const phaseElapsedMs = Math.max(0, nowMs - sessionState.phaseStartedAt);
  const phaseWarning = [];
  if (
    sessionState.phaseWarned70 &&
    !sessionState.phaseWarned70[sessionState.phase] &&
    phaseElapsedMs >= phaseBudgetMs * BUDGET_WARNING_FACTOR &&
    phaseElapsedMs < phaseBudgetMs * BUDGET_OVERTIME_FACTOR
  ) {
    sessionState.phaseWarned70[sessionState.phase] = true;
    phaseWarning.push('Mention briefly that time in this phase is running short.');
  }
  const phaseComplete = isPhaseComplete(sessionState, sessionState.phase, problem);
  const phaseOverBudget = phaseElapsedMs >= phaseBudgetMs * BUDGET_OVERTIME_FACTOR;

  if (phaseComplete || phaseOverBudget) {
    const nextPhase = getNextPhase(sessionState.phase);
    const reason = phaseOverBudget && !phaseComplete ? 'time_short' : 'phase_complete';

    if (nextPhase) {
      sessionState.phase = nextPhase;
      sessionState.phaseStartedAt = nowMs;
      pruneAndResolvePendingProbes(sessionState, { nowMs });
      setOpenQuestion(sessionState, {
        text: `Explore ${nextPhase} phase`,
        thread: nextPhase,
        nowMs,
      });
      recordPlannedQuestion(sessionState, `Explore ${nextPhase} phase`);

      return {
        intent: 'transition_phase',
        shouldSpeak: true,
        targetItem: nextPhase,
        floorState: floorCheck.floorState,
        meta: { reason, ...(openQuestionTransition ? { openQuestionTransition } : {}) },
        constraints: [
          ...phaseWarning,
          reason === 'time_short'
            ? `Say briefly that we should keep moving and transition into ${nextPhase.replace('_', ' ')} with one opening question.`
            : `Smoothly acknowledge progress and move to ${nextPhase.replace('_', ' ')} with one opening question.`,
        ],
      };
    }

    sessionState.wrapUpCompleted = true;
    return {
      intent: 'transition_phase',
      shouldSpeak: true,
      targetItem: 'completed',
      floorState: floorCheck.floorState,
      meta: { completed: true, autoEnd: true, reason: 'all_phases_complete' },
      constraints: ['Thank the candidate warmly and conclude the interview cleanly.'],
    };
  }

  // 3g. Speaking-share & minimum question gap guard -> normal `no_reply` when interviewer talks too much
  const interviewerShare = getInterviewerShare(sessionState);
  const sinceLastQuestionMs =
    typeof sessionState.speechStats.lastQuestionAt === 'number'
      ? Math.max(0, nowMs - sessionState.speechStats.lastQuestionAt)
      : Infinity;

  const hasOpenQuestionWaiting = sessionState.openQuestion?.status === 'open';
  const turnMadeProgress = Array.isArray(newlyCoveredItems) && newlyCoveredItems.length > 0;

  if (
    allowNoReply &&
    !explicitChatTurn &&
    !hasOpenQuestionWaiting &&
    (sessionState.consecutiveNoReplies || 0) === 0 &&
    (interviewerShare > maxInterviewerShare ||
      (turnMadeProgress && sinceLastQuestionMs < minQuestionGapMs))
  ) {
    sessionState.consecutiveNoReplies = (sessionState.consecutiveNoReplies || 0) + 1;
    return {
      intent: 'no_reply',
      shouldSpeak: false,
      targetItem: 'let_candidate_lead',
      floorState: floorCheck.floorState,
      meta: {
        interviewerShare: Number(interviewerShare.toFixed(2)),
        sinceLastQuestionMs,
        ...(openQuestionTransition ? { openQuestionTransition } : {}),
      },
      constraints: [],
    };
  }

  // Spoken/continuing past 3g resets consecutive silence counter so AI never locks out turns
  sessionState.consecutiveNoReplies = 0;

  // 3h. Follow up on incomplete open question (capped by MAX_PROBES_PER_TOPIC above)
  if (hasOpenQuestionWaiting && !normalizedSignals.answeredLastQuestion && !topicDepthExhausted) {
    const thread = sessionState.openQuestion.thread;
    sessionState.topicProbeCounts[thread] = (sessionState.topicProbeCounts[thread] || 0) + 1;
    return {
      intent: 'follow_up_open_question',
      shouldSpeak: true,
      targetItem: thread,
      floorState: floorCheck.floorState,
      constraints: [
        `Follow up concisely on the unresolved question (${sessionState.openQuestion.text}) without switching to another subject.`,
      ],
    };
  }

  // 3i. Unseen pending probe (survived 3-min expiry & out-loud explanation filters)
  if (sinceLastQuestionMs >= minQuestionGapMs) {
    const unseenProbe = sessionState.pendingProbes.find((p) => !p.seenByInterviewer);
    if (unseenProbe) {
      unseenProbe.seenByInterviewer = true;
      setOpenQuestion(sessionState, {
        text: unseenProbe.text,
        thread: unseenProbe.source || sessionState.phase,
        nowMs,
      });
      return {
        intent: 'ask_pending_probe',
        shouldSpeak: true,
        targetItem: unseenProbe.text,
        floorState: floorCheck.floorState,
        meta: {
          source: unseenProbe.source,
          ...(openQuestionTransition ? { openQuestionTransition } : {}),
        },
        constraints: [`Ask concisely in your own words: ${unseenProbe.text}`],
      };
    }
  }

  // 3j. Revisit parking-lot topic once current thread resolved (skip depth-capped unless time remains later)
  const parked = sessionState.parkingLot.find((p) => !p.resolved && p.reason !== 'depth_cap');
  if (parked && normalizedSignals.answeredLastQuestion) {
    parked.resolved = true;
    setOpenQuestion(sessionState, {
      text: parked.question,
      thread: parked.topic,
      nowMs,
    });
    return {
      intent: 'revisit_parking_lot',
      shouldSpeak: true,
      targetItem: parked.topic,
      floorState: floorCheck.floorState,
      meta: openQuestionTransition ? { openQuestionTransition } : undefined,
      constraints: [
        `Acknowledge what they just explained, then smoothly return to "${parked.question}" on ${parked.topic}.`,
      ],
    };
  }

  // 3k. Ask missing/partial rubric item (max 2 asks per item, partial gap probing, anti-repeat guard)
  const includeOptional = phaseElapsedMs < phaseBudgetMs * BUDGET_WARNING_FACTOR;
  const askableItems = getMissingItemsForPhase(sessionState, sessionState.phase, problem, {
    includeOptional,
  });

  if (askableItems.length > 0 && (sinceLastQuestionMs >= minQuestionGapMs || !turnMadeProgress)) {
    const target =
      askableItems.find((item) => {
        const entry = sessionState.rubric?.[item.id];
        const phrase = entry?.status === 'partial' && entry?.gap ? entry.gap : item.description;
        return !hasHighQuestionOverlap(phrase, sessionState.lastQuestions);
      }) || askableItems[0];

    const entry = sessionState.rubric?.[target.id];
    const prevAskCount = entry?.askCount || 0;
    const nextAskCount = prevAskCount + 1;
    const isPartial = entry?.status === 'partial' && Boolean(entry?.gap);
    const hintLevel = nextAskCount >= 2 ? 4 : 2;
    const useDifferentAngle =
      nextAskCount >= 2 || hasHighQuestionOverlap(target.description, sessionState.lastQuestions);

    if (entry) {
      entry.askCount = nextAskCount;
      if (nextAskCount >= 2) {
        entry.needsWork = true;
      }
    }

    const questionText = isPartial ? `Clarify gap: ${entry.gap}` : target.description;
    setOpenQuestion(sessionState, {
      text: questionText,
      thread: target.id,
      nowMs,
    });
    recordPlannedQuestion(sessionState, questionText);

    const constraints = [...phaseWarning];
    if (isPartial) {
      constraints.push(
        `The candidate partially covered "${target.description}". Probe ONLY the specific gap: "${entry.gap}".`
      );
    } else if (useDifferentAngle) {
      constraints.push(
        `Ask about "${target.description}" from a fresh concrete angle (hint level ${hintLevel}) without repeating prior phrasing.`
      );
    } else {
      constraints.push(
        `Ask ONE natural question targeting "${target.description}" without naming rubric terms.`
      );
    }

    return {
      intent: 'ask_missing_rubric',
      shouldSpeak: true,
      targetItem: target.id,
      floorState: floorCheck.floorState,
      meta: {
        itemDescription: questionText,
        askCount: nextAskCount,
        hintLevel,
        ...(isPartial ? { partialGap: entry.gap } : {}),
        ...(useDifferentAngle ? { angle: 'different_angle' } : {}),
        ...(openQuestionTransition ? { openQuestionTransition } : {}),
      },
      constraints,
    };
  }

  // If all required items are exhausted (`needsWork`) or covered, advance phase cleanly
  if (isPhaseComplete(sessionState, sessionState.phase, problem)) {
    const nextPhase = getNextPhase(sessionState.phase);
    if (nextPhase) {
      sessionState.phase = nextPhase;
      sessionState.phaseStartedAt = nowMs;
      pruneAndResolvePendingProbes(sessionState, { nowMs });
      setOpenQuestion(sessionState, {
        text: `Explore ${nextPhase} phase`,
        thread: nextPhase,
        nowMs,
      });
      return {
        intent: 'transition_phase',
        shouldSpeak: true,
        targetItem: nextPhase,
        floorState: floorCheck.floorState,
        meta: { reason: 'phase_complete' },
        constraints: [
          `Smoothly move into ${nextPhase.replace('_', ' ')} with one opening question.`,
        ],
      };
    }
  }

  if (!allowNoReply || explicitChatTurn || (sessionState.consecutiveNoReplies || 0) === 0) {
    sessionState.consecutiveNoReplies = 0;
    return {
      intent: 'backchannel',
      shouldSpeak: true,
      targetItem: sessionState.phase,
      floorState: floorCheck.floorState,
      meta: openQuestionTransition ? { openQuestionTransition } : undefined,
      constraints: ['Briefly acknowledge what the candidate said and invite them to keep going.'],
    };
  }

  return {
    intent: 'no_reply',
    shouldSpeak: false,
    targetItem: 'let_candidate_lead',
    floorState: floorCheck.floorState,
    meta: openQuestionTransition ? { openQuestionTransition } : undefined,
    constraints: [],
  };
}

/**
 * Stores periodic interviewer observation notes every 2 design turns or on key events
 * (revisions, decisions, errors) for the end-of-round feedback report.
 */
export function maybeRecordIntervalNote(
  sessionState,
  { evalResult = {}, turnSummary = '', nowMs = Date.now(), force = false } = {}
) {
  if (!sessionState.interviewerNotes) {
    sessionState.interviewerNotes = [];
  }

  const candidateTurns = sessionState.transcript.filter((t) => t.role === 'candidate').length;
  const hasSignals =
    (evalResult.covered?.length || 0) > 0 ||
    (evalResult.decisions?.length || 0) > 0 ||
    (evalResult.factualErrors?.length || 0) > 0;

  if (!force && candidateTurns % 2 !== 0 && !hasSignals) {
    return null;
  }

  const note = {
    t: nowMs,
    stage: sessionState.flowStage || sessionState.phase,
    turnNumber: candidateTurns,
    covered: (evalResult.covered || []).map((c) => c.id),
    decisions: (evalResult.decisions || []).map((d) => d.what),
    concerns: evalResult.factualErrors || [],
    nodeCount: sessionState.graph?.nodes?.length || 0,
    edgeCount: sessionState.graph?.edges?.length || 0,
    summary:
      turnSummary ||
      `Turn ${candidateTurns}: ${sessionState.graph?.nodes?.length || 0} components on board`,
  };

  sessionState.interviewerNotes.push(note);
  return note;
}
