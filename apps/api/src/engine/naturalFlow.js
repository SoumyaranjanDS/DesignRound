import { SILENCE_NUDGE_MS } from './director.js';

/**
 * Decides the next natural conversational directive for a live interview:
 * - warmup_intro: interviewer introduced self & waits for candidate's real introduction
 * - theory_warmup: natural engineering conversation tailored to the candidate; the AI chooses
 *   when to open the whiteboard by ending its transition reply with [[OPEN_WHITEBOARD]]
 * - design: candidate drives architecture design while AI tracks rubric & probes naturally
 */
export function decideNaturalAction(
  sessionState,
  {
    factualErrors = [],
    askedQuestion = null,
    candidateText = '',
    candidatePaused = true,
    isSilenceNudge = false,
    nowMs = Date.now(),
    problem = null,
    voiceEnabled = false,
  } = {}
) {
  const stage = sessionState.flowStage || 'warmup_intro';
  const silenceThreshold = voiceEnabled ? 35_000 : SILENCE_NUDGE_MS;
  const effectiveSilenceMs = sessionState.paused
    ? 0
    : Math.max(0, nowMs - sessionState.lastCandidateActivityT);

  // Never advance warmup stages or pop open the whiteboard on silence!
  if (isSilenceNudge) {
    return {
      intent: 'nudge_silence',
      targetItem: stage === 'design' ? 'candidate_thinking' : 'warmup_checkin',
      constraints: [
        stage === 'design'
          ? 'Candidate has been quiet for a while. Invite them warmly to share what they are thinking next without forcing a phase.'
          : 'Candidate has paused quietly during warmup. Check in gently in one short sentence without opening the whiteboard or skipping ahead.',
      ],
    };
  }

  // Genuine prolonged silence during active design
  if (stage === 'design' && effectiveSilenceMs > silenceThreshold) {
    return {
      intent: 'nudge_silence',
      targetItem: 'candidate_thinking',
      constraints: [
        'Candidate has been quiet for a while. Invite them warmly to share what they are thinking or weighing next without forcing a specific phase.',
      ],
    };
  }

  const trimmedText = String(candidateText || '').trim();

  // Stage 1: Wait until candidate actually introduces themselves before moving to theory_warmup
  if (stage === 'warmup_intro') {
    if (!trimmedText) {
      return {
        intent: 'nudge_silence',
        targetItem: 'warmup_intro',
        constraints: ['Greet them warmly and invite them to briefly introduce themselves.'],
      };
    }

    sessionState.flowStage = 'theory_warmup';
    sessionState.theoryTurns = 0;
    return {
      intent: 'ask_missing_rubric',
      targetItem: 'theory_warmup_start',
      constraints: [
        'Warmly acknowledge the candidate introduction in one short sentence.',
        'Ask ONE natural, practical software engineering or backend fundamentals question chosen dynamically based on their background (do NOT use a fixed script and do NOT open the whiteboard yet).',
      ],
    };
  }

  // Stage 2: Natural conversational engineering warmup — AI decides when to move to design
  if (stage === 'theory_warmup') {
    const looksLikeClarification =
      Boolean(askedQuestion && String(askedQuestion).trim()) ||
      /\?\s*$/.test(trimmedText) ||
      /^(what|could you|can you|sorry|repeat|pardon)\b/i.test(trimmedText);

    if (trimmedText && !looksLikeClarification) {
      sessionState.theoryTurns = (sessionState.theoryTurns || 0) + 1;
    }

    const turns = sessionState.theoryTurns || 0;

    // Hard safety backstop only if conversation stayed in warmup for 5+ substantive turns
    if (turns >= 5 && !looksLikeClarification) {
      sessionState.flowStage = 'design';
      sessionState.phase = 'high_level';
      sessionState.phaseStartedAt = nowMs;
      sessionState.workspaceOpened = true;

      return {
        intent: 'transition_phase',
        targetItem: problem?.id || 'design',
        meta: { openWorkspace: true, reason: 'warmup_complete' },
        constraints: [
          'Acknowledge their answer briefly.',
          `Transition naturally into system design: ask them to ${problem?.prompt || 'design a URL shortener.'} and invite them onto the whiteboard.`,
        ],
      };
    }

    if (looksLikeClarification) {
      return {
        intent: 'answer_question',
        targetItem: 'warmup_clarification',
        constraints: [
          'Clarify or rephrase the current warmup question concisely without changing topics or opening the whiteboard.',
        ],
      };
    }

    return {
      intent: 'ask_missing_rubric',
      targetItem: 'theory_warmup_conversation',
      constraints: [
        'Respond naturally to what the candidate just said—do not lecture or give a robotic score.',
        turns < 2
          ? 'Ask ONE natural follow-up or a fresh software engineering question grounded in what they just shared. Do NOT open the whiteboard yet.'
          : `If the candidate has finished answering cleanly (never interrupt mid-question), you can now transition smoothly into system design: present the problem (${problem?.title || 'URL Shortener'}: ${problem?.prompt || 'Design a service like bit.ly.'}), tell them you are opening the whiteboard, and append [[OPEN_WHITEBOARD]] at the very end of your reply. Otherwise ask one more concise warmup question without the marker.`,
      ],
    };
  }

  // Stage 3: Natural candidate-driven system design
  // 3a. Candidate made a factual misconception -> probe gently
  if (Array.isArray(factualErrors) && factualErrors.length > 0) {
    return {
      intent: 'probe_error',
      targetItem: factualErrors[0],
      constraints: [
        'Probe this technical misconception with one natural question about consequences; do NOT lecture or correct directly.',
      ],
    };
  }

  // 3b. Candidate asked a clarifying question -> answer concisely from hiddenRequirements
  if (askedQuestion && String(askedQuestion).trim().length > 0) {
    return {
      intent: 'answer_question',
      targetItem: String(askedQuestion).trim(),
      constraints: [
        'Answer only what the candidate asked concretely using hiddenRequirements or reasonable scale, then hand the floor back to them.',
      ],
    };
  }

  // 3c. Unseen diagram revision / hesitation / bulk-clear probe
  if (candidatePaused) {
    const unseenProbe = sessionState.pendingProbes.find((p) => !p.seenByInterviewer);
    if (unseenProbe) {
      unseenProbe.seenByInterviewer = true;
      return {
        intent: 'ask_pending_probe',
        targetItem: unseenProbe.text,
        meta: { source: unseenProbe.source },
        constraints: [`Ask naturally in your own words: ${unseenProbe.text}`],
      };
    }
  }

  // 3d. Candidate is leading the design -> follow up naturally on what they just drew or explained
  if (!candidatePaused) {
    return {
      intent: 'backchannel',
      constraints: ['Give a 1-3 word acknowledgement only and let them continue.'],
    };
  }

  const hasDiagramNodes = (sessionState.graph?.nodes?.length || 0) > 0;
  return {
    intent: 'ask_missing_rubric',
    targetItem: 'natural_followup',
    constraints: [
      hasDiagramNodes
        ? 'Follow the candidate’s lead naturally: react briefly to the specific components or choices they just shared/drew and ask ONE relevant follow-up or trade-off question (no rigid checklist order).'
        : 'Acknowledge what the candidate shared and ask ONE natural follow-up question, letting them decide whether to clarify more or start drawing on the board.',
      trimmedText
        ? 'Keep it grounded in what they just said.'
        : 'Invite them to walk through the flow on their whiteboard.',
    ],
  };
}

/**
 * Stores periodic interviewer observation notes every 2 design turns or on key events
 * (revisions, decisions, errors) for the end-of-round detailed feedback report.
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
