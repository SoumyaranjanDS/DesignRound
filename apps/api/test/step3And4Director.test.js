import { describe, expect, it } from 'vitest';
import { createServer } from 'http';
import { Server } from 'socket.io';
import { io as createClient } from 'socket.io-client';
import { loadProblemBank } from '../src/problems/problemBank.js';
import { createSessionState } from '../src/engine/sessionState.js';
import {
  DEFAULT_PHASE_RUBRIC,
  getMissingItemsForPhase,
  isPhaseComplete,
  markRubricItemState,
} from '../src/engine/rubric.js';
import { verifyQuoteEvidence } from '../src/llm/evaluator.js';
import {
  computeFloorState,
  FLOOR_STATES,
  MAX_MID_THOUGHT_HOLD_MS,
} from '../src/engine/floorControl.js';
import { decideNaturalAction, hasHighQuestionOverlap } from '../src/engine/naturalFlow.js';
import { replayNaturalDirector } from '../src/engine/replayHarness.js';
import { createSessionStore } from '../src/sessions/sessionStore.js';
import { registerInterviewHandlers } from '../src/socket/interviewHandlers.js';

const problemBank = loadProblemBank();
const problem = problemBank.getById('url-shortener');

describe('Step 3: Stop repeating the same question', () => {
  it('supports covered / partial / missing states and fuzzy 70% quote verification', () => {
    const state = createSessionState({
      sessionId: 's-step3-1',
      problem,
    });
    state.flowStage = 'design';
    state.phase = 'requirements';

    // Mark a partial item and verify fuzzy quote verification with fillers ignored
    markRubricItemState(state, 'clarifying_questions', {
      status: 'partial',
      gap: 'Clarify whether custom short aliases are supported',
    });
    expect(state.rubric.clarifying_questions.status).toBe('partial');
    expect(state.rubric.clarifying_questions.covered).toBe(false);

    const exactish = verifyQuoteEvidence('shorten a URL and redirect', {
      candidateText: 'Um, users can basically shorten a URL and actually redirect cleanly.',
    });
    expect(exactish).toBe(true);

    // Fails when < 70% content words match
    const fabricated = verifyQuoteEvidence('distributed Paxos consensus ring', {
      candidateText: 'We need a web server and Redis cache for reads.',
    });
    expect(fabricated).toBe(false);

    // Partial item is prioritized over missing items and targets its specific gap
    const d1 = decideNaturalAction(state, {
      candidateText: 'Users submit long URLs.',
      nowMs: state.startedAt + 20_000,
      problem,
    });
    expect(d1.intent).toBe('ask_missing_rubric');
    expect(d1.targetItem).toBe('clarifying_questions');
    expect(d1.meta.partialGap).toBe('Clarify whether custom short aliases are supported');
    expect(d1.constraints.join(' ')).toContain('Clarify whether custom short aliases are supported');
  });

  it('enforces max 2 asks per rubric item -> marks needsWork -> advances phase (9-turn trace regression)', async () => {
    const { sessionState, directives } = await replayNaturalDirector({
      problem,
      startedAt: 0,
      events: [
        // Warmup -> design/requirements
        { type: 'user:text', t: 2_000, text: 'Hi, I am a backend engineer with 5 years experience.', signals: { answeredLastQuestion: true } },
        { type: 'user:text', t: 10_000, text: 'I index columns with high query selectivity first.', signals: { answeredLastQuestion: true } },
        { type: 'user:text', t: 25_000, text: 'Read-through caches work well for hot keys.', signals: { answeredLastQuestion: true } },
        // 9 design turns where candidate gives non-rubric answers so every required item hits askCount <= 2 -> needsWork -> estimation
        { type: 'user:text', t: 45_000, text: 'I am thinking about overall traffic patterns first.', signals: { answeredLastQuestion: true } },
        { type: 'user:text', t: 65_000, text: 'Let me think more about general client mobile apps.', signals: { answeredLastQuestion: true } },
        { type: 'user:text', t: 85_000, text: 'Probably HTTP GET and JSON responses overall.', signals: { answeredLastQuestion: true } },
        { type: 'user:text', t: 105_000, text: 'Maybe mostly web browsers hitting a gateway.', signals: { answeredLastQuestion: true } },
        { type: 'user:text', t: 125_000, text: 'Right, standard TLS termination at the edge.', signals: { answeredLastQuestion: true } },
        { type: 'user:text', t: 145_000, text: 'And logs going to object storage later.', signals: { answeredLastQuestion: true } },
        { type: 'user:text', t: 165_000, text: 'Standard DNS routing sits in front too.', signals: { answeredLastQuestion: true } },
        { type: 'user:text', t: 185_000, text: 'Maybe mobile SDKs send JSON payloads.', signals: { answeredLastQuestion: true } },
        { type: 'user:text', t: 205_000, text: 'Let us think through the core numbers next.', signals: { answeredLastQuestion: true } },
      ],
    });

    // No rubric item is ever asked more than twice
    for (const entry of Object.values(sessionState.rubric)) {
      expect(entry.askCount).toBeLessThanOrEqual(2);
    }

    // Second ask escalates to different angle + hintLevel 4
    const rubricAsks = directives
      .map((entry) => entry.directive)
      .filter((d) => d?.intent === 'ask_missing_rubric' && d.meta?.askCount);
    const secondAsk = rubricAsks.find((d) => d.meta.askCount === 2);
    expect(secondAsk).toBeDefined();
    expect(secondAsk.meta.hintLevel).toBe(4);
    expect(secondAsk.meta.angle).toBe('different_angle');

    // Phase advances out of requirements once required items reach askCount 2 / needsWork
    expect(sessionState.phase).not.toBe('requirements');
    const transitionToEstimation = directives
      .map((entry) => entry.directive)
      .find((d) => d?.intent === 'transition_phase' && d.targetItem === 'estimation');
    expect(transitionToEstimation).toBeDefined();
  });

  it('distinguishes required vs optional rubric items and blocks exact question repeats', () => {
    const reqItems = DEFAULT_PHASE_RUBRIC.requirements;
    expect(reqItems.some((i) => i.required === false)).toBe(true);

    const state = createSessionState({
      sessionId: 's-step3-opt',
      problem,
    });
    state.flowStage = 'design';
    state.phase = 'requirements';

    // Cover ONLY required items -> phase is complete without covering optional items
    for (const item of reqItems) {
      if (item.required !== false) {
        markRubricItemState(state, item.id, { status: 'covered', evidence: 'ok' });
      }
    }
    expect(isPhaseComplete(state, 'requirements', problem)).toBe(true);
    expect(
      getMissingItemsForPhase(state, 'requirements', problem, { includeOptional: false })
    ).toEqual([]);

    // Anti-repeat guard detects word overlap across recent 3 questions
    expect(
      hasHighQuestionOverlap('Target scale users traffic and latency goals', [
        'Stated target scale (users, traffic, or latency)',
      ])
    ).toBe(true);
  });
});

describe('Step 4: Director behavior, pause-merge, floor release timers, and stated facts', () => {
  it('supports no_reply silence, expired/resolved probes, depth cap, and time-based ending', async () => {
    const state = createSessionState({
      sessionId: 's-step4-1',
      problem,
      durationMin: 10,
      startedAt: 0,
    });
    state.flowStage = 'design';
    state.phase = 'high_level';
    state.phaseStartedAt = 0;
    state.speechStats.interviewerMs = 60_000;
    state.speechStats.candidateMs = 40_000; // 60% interviewer talk share > 30%
    state.lastCandidateActivityT = 100_000;

    // 1. Over-talking interviewer -> no_reply
    const silenceReply = decideNaturalAction(state, {
      candidateText: 'I am adding a load balancer here.',
      signals: { answeredLastQuestion: true },
      nowMs: 101_000,
      problem,
    });
    expect(silenceReply.intent).toBe('no_reply');
    expect(silenceReply.shouldSpeak).toBe(false);

    // 2. Time-based ending at 92% of 10-min budget (552_000 ms) -> wrap_up -> auto-end
    const wrapDir = decideNaturalAction(state, {
      candidateText: 'Now adding multi-region replication.',
      signals: { answeredLastQuestion: true },
      nowMs: 555_000,
      problem,
    });
    expect(wrapDir.intent).toBe('transition_phase');
    expect(wrapDir.targetItem).toBe('wrap_up');
    expect(state.phase).toBe('wrap_up');

    const endDir = decideNaturalAction(state, {
      candidateText: 'In summary, edge caching with hashed short codes and async analytics.',
      signals: { answeredLastQuestion: true },
      nowMs: 575_000,
      problem,
    });
    expect(endDir.meta?.completed).toBe(true);
    expect(endDir.meta?.autoEnd).toBe(true);
  });

  it('expires >3m probes, resolves explained probes, and warns once at 70% phase budget', () => {
    const state = createSessionState({
      sessionId: 's-step4-probes',
      problem,
      durationMin: 40,
      startedAt: 0,
    });
    state.flowStage = 'design';
    state.phase = 'estimation';
    state.phaseStartedAt = 0;
    state.lastCandidateActivityT = 219_000;
    state.pendingProbes = [
      { id: 'old', text: 'Why did you remove SQS?', t: 10_000, source: 'revision', seenByInterviewer: false },
      { id: 'explained', text: 'Why replace MySQL with Cassandra?', t: 200_000, elements: ['MySQL', 'Cassandra'], source: 'revision', seenByInterviewer: false },
    ];

    // At t = 220_000: old probe expired (>3m); candidate explains MySQL -> Cassandra out loud
    const d1 = decideNaturalAction(state, {
      candidateText: 'I switched from MySQL to Cassandra for write throughput.',
      signals: { answeredLastQuestion: true },
      nowMs: 220_000,
      problem,
    });
    expect(state.pendingProbes.every((p) => p.seenByInterviewer)).toBe(true);
    expect(state.pendingProbes.find((p) => p.id === 'old')?.resolvedReason).toBe('expired');
    expect(state.pendingProbes.find((p) => p.id === 'explained')?.resolvedReason).toBe('explained_aloud');
    expect(d1.intent).not.toBe('ask_pending_probe');
    // 70% of estimation phase budget warning fired once
    expect(state.phaseWarned70.estimation).toBe(true);
  });

  it('releases midThought floor hold after 8.5s', () => {
    const state = createSessionState({
      sessionId: 's-step4-floor',
      problem,
      startedAt: 0,
    });
    state.flowStage = 'design';
    state.phase = 'requirements';
    state.lastCandidateActivityT = 10_000;

    // Held right after speech because midThought=true
    const held = computeFloorState(state, {
      nowMs: 13_000,
      signalMidThought: true,
    });
    expect(held.canInterviewerSpeak).toBe(false);
    expect(held.reason).toBe('candidate_mid_thought');

    // Released after MAX_MID_THOUGHT_HOLD_MS (8.5s) from when midThought hold began (13_000)
    const released = computeFloorState(state, {
      nowMs: 13_000 + MAX_MID_THOUGHT_HOLD_MS + 100,
      signalMidThought: true,
    });
    expect(released.canInterviewerSpeak).toBe(true);
    expect(released.floorState).toBe(FLOOR_STATES.THINKING_PAUSE);
  });

  it('merges paused-then-continued turns within 1.5s and tracks spoken lastQuestions', async () => {
    const httpServer = createServer();
    const io = new Server(httpServer);
    const sessionStore = createSessionStore({ problemBank });
    const replyPrompts = [];

    registerInterviewHandlers(io, {
      problemBank,
      sessionStore,
      silenceCheckIntervalMs: 0,
      turnMergeWindowMs: 1500,
      conjunctionHoldMs: 50,
      signalExtractor: async () => ({
        answeredLastQuestion: true,
        midThought: false,
        askedQuestion: null,
        activeThread: 'requirements',
      }),
      evaluator: async () => ({
        covered: [],
        partial: [],
        decisions: [],
        factualErrors: [],
        askedQuestion: null,
        answeredLastQuestion: true,
        midThought: false,
        activeThread: 'requirements',
      }),
      interviewer: async ({ turnRecordText, onToken }) => {
        replyPrompts.push(turnRecordText);
        const line = 'Sounds good, what scale are we targeting?';
        onToken?.(line);
        return line;
      },
    });

    await new Promise((resolve) => httpServer.listen(0, resolve));
    const port = httpServer.address().port;
    const { record } = await sessionStore.createSession({
      problemId: 'url-shortener',
      durationMin: 45,
    });
    const sessionId = record.sessionState.sessionId;
    const sessionToken = record.sessionToken;
    record.sessionState.flowStage = 'design';
    record.sessionState.phase = 'requirements';
    record.sessionState.workspaceOpened = true;

    const client = createClient(`http://127.0.0.1:${port}`);
    client.on('error', (err) => {
      throw new Error(`Socket error event: ${JSON.stringify(err)}`);
    });
    try {
      await new Promise((resolve) => client.on('connect', resolve));
      const joined = new Promise((resolve) => client.once('session:state', resolve));
      client.emit('session:join', {
        sessionId,
        sessionToken,
      });
      await joined;

      const firstDone = new Promise((resolve) => client.once('interviewer:done', resolve));
      client.emit('user:text', {
        type: 'user_text',
        text: 'We want short URLs',
        t: Date.now(),
        voiceEnabled: false,
      });
      await firstDone;

      // Candidate speaks again within merge window (<1.5s) -> merges with previous turn
      const donePromise = new Promise((resolve) => client.once('interviewer:done', resolve));
      client.emit('speech:status', { speaking: true });
      await new Promise((r) => setTimeout(r, 30));
      client.emit('speech:status', { speaking: false });
      client.emit('user:text', {
        type: 'user_text',
        text: 'and it is very read heavy.',
        t: Date.now(),
        voiceEnabled: false,
      });

      const done = await donePromise;
      expect(done.text).toContain('Sounds good');
      const candidateTurns = record.sessionState.transcript.filter((t) => t.role === 'candidate');
      expect(candidateTurns[candidateTurns.length - 1].text).toContain('We want short URLs');
      expect(candidateTurns[candidateTurns.length - 1].text).toContain('read heavy');
      expect(replyPrompts.some((p) => p.includes('read heavy'))).toBe(true);
      expect(record.sessionState.lastQuestions.some((q) => q.includes('scale'))).toBe(true);
    } finally {
      client.close();
      httpServer.close();
    }
  });
});
