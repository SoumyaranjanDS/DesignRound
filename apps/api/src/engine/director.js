import { PHASES, PHASE_BUDGET_PCT } from '@designround/shared';
import { getMissingItemsForPhase, isPhaseComplete } from './rubric.js';

export const SILENCE_NUDGE_MS = 25_000;
export const BUDGET_OVERTIME_FACTOR = 1.2;
export const BUDGET_WARNING_FACTOR = 0.7;

export function getPhaseBudgetMs(phase, durationMin = 45) {
  const pct = PHASE_BUDGET_PCT[phase] ?? 0.1;
  return durationMin * 60_000 * pct;
}

export function getNextPhase(currentPhase) {
  const idx = PHASES.indexOf(currentPhase);
  if (idx === -1 || idx >= PHASES.length - 1) return null;
  return PHASES[idx + 1];
}

function getCurrentHintLevel(sessionState, targetItem) {
  const prevHints = sessionState.hintsUsed.filter((h) => h.rubricItem === targetItem);
  if (prevHints.length === 0) return 2; // level 1 is silence/backchannel; 2 is open nudge
  const lastLevel = prevHints[prevHints.length - 1].level;
  return Math.min(5, lastLevel + 1);
}

/**
 * Deterministic Director (Section 8.5):
 * 1. Candidate silent > 25s -> nudge_silence
 * 2. Factual error in last turn -> probe_error
 * 3. Candidate asked a question -> answer_question
 * 4. Phase complete OR budget exceeded by 20% -> transition_phase
 * 5. Unseen pendingProbe when candidate paused -> ask_pending_probe
 * 6. Required rubric item missing (when candidate did not just cover new items) -> ask_missing_rubric
 * 7. Otherwise -> backchannel
 *
 * Never delegates phase transitions to the LLM.
 */
export function decideNextAction(
  sessionState,
  {
    factualErrors = [],
    askedQuestion = null,
    newlyCoveredItems = [],
    candidatePaused = true,
    nowMs = Date.now(),
    problem = null,
  } = {}
) {
  const effectiveSilenceMs = sessionState.paused
    ? 0
    : Math.max(0, nowMs - sessionState.lastCandidateActivityT);

  const phaseBudgetMs = getPhaseBudgetMs(sessionState.phase, sessionState.durationMin);
  const phaseElapsedMs = Math.max(0, nowMs - sessionState.phaseStartedAt);

  const constraints = [];
  if (
    !sessionState.phaseWarned70[sessionState.phase] &&
    phaseElapsedMs >= phaseBudgetMs * BUDGET_WARNING_FACTOR &&
    phaseElapsedMs < phaseBudgetMs * BUDGET_OVERTIME_FACTOR
  ) {
    sessionState.phaseWarned70[sessionState.phase] = true;
    constraints.push('Mention briefly that time in this phase is running short.');
  }

  // Rule 1: Silence > 25 s
  if (effectiveSilenceMs > SILENCE_NUDGE_MS) {
    return {
      intent: 'nudge_silence',
      targetItem: sessionState.phase,
      constraints: [
        ...constraints,
        'Candidate has been silent; nudge gently with one open question about their thinking.',
      ],
    };
  }

  // Rule 2: Factual error in last turn
  if (Array.isArray(factualErrors) && factualErrors.length > 0) {
    const firstError = factualErrors[0];
    return {
      intent: 'probe_error',
      targetItem: firstError,
      constraints: [
        ...constraints,
        'Probe this technical misconception with a question; do NOT correct it directly the first time.',
      ],
    };
  }

  // Rule 3: Candidate asked the interviewer a question
  if (askedQuestion && String(askedQuestion).trim().length > 0) {
    return {
      intent: 'answer_question',
      targetItem: String(askedQuestion).trim(),
      constraints: [
        ...constraints,
        'Answer briefly from hiddenRequirements, revealing ONLY the specific part asked.',
      ],
    };
  }

  // Rule 4: Phase complete OR over budget by 20%
  const phaseComplete = isPhaseComplete(sessionState, sessionState.phase, problem);
  const overBudget = phaseElapsedMs >= phaseBudgetMs * BUDGET_OVERTIME_FACTOR;

  if (phaseComplete || overBudget) {
    const nextPhase = getNextPhase(sessionState.phase);
    const reason = overBudget && !phaseComplete ? 'time_short' : 'phase_complete';

    if (nextPhase) {
      sessionState.phase = nextPhase;
      sessionState.phaseStartedAt = nowMs;
      if (nextPhase !== 'intro') {
        sessionState.workspaceOpened = true;
      }
      return {
        intent: 'transition_phase',
        targetItem: nextPhase,
        meta: { reason, openWorkspace: sessionState.workspaceOpened },
        constraints: [
          ...constraints,
          reason === 'time_short'
            ? `Say time is short and smoothly transition to the ${nextPhase} phase.`
            : `Smoothly transition to the ${nextPhase} phase with one opening question.`,
        ],
      };
    }

    return {
      intent: 'transition_phase',
      targetItem: 'completed',
      meta: { reason, completed: true },
      constraints: ['Thank the candidate and conclude the interview cleanly.'],
    };
  }

  // Rule 5 (from revisions / hesitation / bulk clear): Unseen pendingProbe when candidate paused
  if (candidatePaused) {
    const unseenProbe = sessionState.pendingProbes.find((p) => !p.seenByInterviewer);
    if (unseenProbe) {
      unseenProbe.seenByInterviewer = true;
      return {
        intent: 'ask_pending_probe',
        targetItem: unseenProbe.text,
        meta: { source: unseenProbe.source },
        constraints: [
          ...constraints,
          `Ask this probe concisely in your own words: ${unseenProbe.text}`,
        ],
      };
    }
  }

  // Rule 6: Required rubric item missing
  // In text mode (candidatePaused = true), always guide toward the next missing item instead of dead-ending on backchannel.
  const missingItems = getMissingItemsForPhase(sessionState, sessionState.phase, problem);
  const turnMadeProgress = Array.isArray(newlyCoveredItems) && newlyCoveredItems.length > 0;

  if (missingItems.length > 0 && (candidatePaused || !turnMadeProgress)) {
    const target = missingItems[0];
    const level =
      sessionState.lastTargetItem === target.id ? getCurrentHintLevel(sessionState, target.id) : 2;

    sessionState.lastTargetItem = target.id;
    sessionState.hintsUsed.push({
      level,
      rubricItem: target.id,
      t: nowMs,
    });

    return {
      intent: 'ask_missing_rubric',
      targetItem: target.id,
      meta: { hintLevel: level, itemDescription: target.description },
      constraints: [
        ...constraints,
        `Ask a leading question covering "${target.description}" at hint level ${level} without naming rubric terms.`,
      ],
    };
  }

  // Rule 7: Backchannel only (candidate is actively making progress)
  return {
    intent: 'backchannel',
    constraints: ['Acknowledge briefly (e.g. okay, right, go on) and let the candidate continue.'],
  };
}
