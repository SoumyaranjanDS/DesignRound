export const FLOOR_STATES = Object.freeze({
  CANDIDATE_SPEAKING: 'candidate_speaking',
  DRAWING: 'drawing',
  TYPING: 'typing',
  THINKING_PAUSE: 'thinking_pause',
  INTERVIEWER_SPEAKING: 'interviewer_speaking',
});

export const DEFAULT_DRAW_ACTIVE_MS = 2500;
export const DEFAULT_TYPE_ACTIVE_MS = 2500;

/**
 * Deterministically computes who currently holds the conversational floor.
 * The interviewer may ONLY initiate speech during `thinking_pause` when
 * the candidate is not flagged `midThought`.
 */
export function computeFloorState(
  sessionState,
  {
    nowMs = Date.now(),
    userSpeaking = false,
    isInterviewerSpeaking = false,
    signalMidThought = false,
    drawActiveMs = DEFAULT_DRAW_ACTIVE_MS,
    typeActiveMs = DEFAULT_TYPE_ACTIVE_MS,
  } = {}
) {
  if (isInterviewerSpeaking || sessionState.floorState === FLOOR_STATES.INTERVIEWER_SPEAKING) {
    return {
      floorState: FLOOR_STATES.INTERVIEWER_SPEAKING,
      canInterviewerSpeak: false,
      reason: 'interviewer_speaking',
    };
  }

  if (userSpeaking) {
    return {
      floorState: FLOOR_STATES.CANDIDATE_SPEAKING,
      canInterviewerSpeak: false,
      reason: 'candidate_speaking',
    };
  }

  const lastTypingT = sessionState.lastTypingT;
  if (
    typeof lastTypingT === 'number' &&
    nowMs - lastTypingT >= 0 &&
    nowMs - lastTypingT < typeActiveMs
  ) {
    return {
      floorState: FLOOR_STATES.TYPING,
      canInterviewerSpeak: false,
      reason: 'typing',
    };
  }

  const lastCanvasT = sessionState.lastCanvasActivityT;
  if (
    typeof lastCanvasT === 'number' &&
    nowMs - lastCanvasT >= 0 &&
    nowMs - lastCanvasT < drawActiveMs
  ) {
    return {
      floorState: FLOOR_STATES.DRAWING,
      canInterviewerSpeak: false,
      reason: 'drawing',
    };
  }

  if (signalMidThought) {
    return {
      floorState: FLOOR_STATES.THINKING_PAUSE,
      canInterviewerSpeak: false,
      reason: 'candidate_mid_thought',
    };
  }

  return {
    floorState: FLOOR_STATES.THINKING_PAUSE,
    canInterviewerSpeak: true,
    reason: 'thinking_pause',
  };
}
