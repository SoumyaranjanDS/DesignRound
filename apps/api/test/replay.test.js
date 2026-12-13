import { describe, expect, it } from 'vitest';
import { loadProblemBank } from '../src/problems/problemBank.js';
import { getPhaseBudgetMs } from '../src/engine/director.js';
import { replayNaturalDirector, replaySession } from '../src/engine/replayHarness.js';

const problem = loadProblemBank().getById('url-shortener');

describe('M2-A replay harness (5 recorded scenarios)', () => {
  it('1. silent draw-erase-redraw raises a revision probe and asks it once', async () => {
    const { directives, sessionState } = await replaySession({
      problem,
      startedAt: 0,
      events: [
        {
          type: 'user:text',
          t: 5_000,
          text: 'We are designing a URL shortener like bit.ly.',
        },
        // Now in requirements; draw Postgres, erase after 10s, redraw DynamoDB silently
        {
          type: 'change:batch',
          ops: [{ op: 'add', elementId: 'db1', kind: 'rectangle', label: 'PostgreSQL', t: 10_000 }],
        },
        {
          type: 'change:batch',
          ops: [
            {
              op: 'remove',
              elementId: 'db1',
              kind: 'rectangle',
              label: 'PostgreSQL',
              t: 20_000,
              lifetimeMs: 10_000,
            },
            { op: 'add', elementId: 'db2', kind: 'rectangle', label: 'DynamoDB', t: 23_000 },
          ],
        },
        {
          type: 'diagram:commit',
          commit: {
            type: 'diagram_commit',
            t: 25_000,
            graph: {
              nodes: [{ id: 'db2', kind: 'rectangle', label: 'DynamoDB' }],
              edges: [],
              notes: [],
            },
            netDiff: { added: ['db2'], removed: [], updated: [] },
            revisions: [],
          },
        },
        // Candidate pauses after drawing -> Director asks revision probe
        { type: 'tick', t: 27_000, candidatePaused: true },
        // Candidate keeps going on next turn -> probe is NOT asked twice
        { type: 'tick', t: 29_000, candidatePaused: true },
      ],
      mockEvaluator: async ({ turn, sessionState: s }) => {
        if (s.phase === 'intro' && turn.speechText.includes('bit.ly')) {
          return { covered: [{ id: 'restated_problem', quote: turn.speechText }] };
        }
        return {};
      },
    });

    expect(directives[0].directive.intent).toBe('transition_phase');
    expect(directives[1].directive.intent).toBe('ask_pending_probe');
    expect(directives[1].directive.targetItem).toContain('PostgreSQL');
    expect(directives[1].directive.targetItem).toContain('DynamoDB');
    expect(directives[2].directive.intent).toBe('ask_missing_rubric');
    expect(sessionState.pendingProbes[0].seenByInterviewer).toBe(true);
  });

  it('2. long silence > 25s triggers nudge_silence', async () => {
    const { directives } = await replaySession({
      problem,
      startedAt: 0,
      events: [
        { type: 'user:text', t: 2_000, text: 'Let us design a bit.ly clone.' },
        { type: 'tick', t: 30_000, candidatePaused: true },
      ],
      mockEvaluator: async ({ sessionState: s }) =>
        s.phase === 'intro' ? { covered: [{ id: 'restated_problem', quote: 'bit.ly clone' }] } : {},
    });

    expect(directives[1].directive.intent).toBe('nudge_silence');
  });

  it('3. candidate who skips estimation is moved forward at 120% phase budget', async () => {
    const estBudget = getPhaseBudgetMs('estimation', 45);
    const { directives, sessionState } = await replaySession({
      problem,
      durationMin: 45,
      startedAt: 0,
      events: [
        { type: 'user:text', t: 2_000, text: 'Design bit.ly' },
        {
          type: 'user:text',
          t: 10_000,
          text: 'Custom aliases, functional vs non-functional, 100M DAU, mobile apps out of scope.',
        },
        // Now in estimation at t=10_000; candidate ignores estimation and keeps talking about boxes
        {
          type: 'user:text',
          t: 10_000 + Math.round(estBudget * 1.25),
          text: 'I will add a Load Balancer and API servers right away.',
        },
      ],
      mockEvaluator: async ({ sessionState: s }) => {
        if (s.phase === 'intro') {
          return { covered: [{ id: 'restated_problem', quote: 'Design bit.ly' }] };
        }
        if (s.phase === 'requirements') {
          return {
            covered: [
              { id: 'clarifying_questions', quote: 'Custom aliases' },
              { id: 'functional_vs_nonfunctional', quote: 'functional vs non-functional' },
              { id: 'scale_stated', quote: '100M DAU' },
              { id: 'out_of_scope_stated', quote: 'out of scope' },
            ],
          };
        }
        return {};
      },
    });

    const estTransition = directives[2].directive;
    expect(estTransition.intent).toBe('transition_phase');
    expect(estTransition.targetItem).toBe('api_data');
    expect(estTransition.meta.reason).toBe('time_short');
    expect(sessionState.phase).toBe('api_data');
  });

  it('4. back-and-forth between two databases triggers hesitation probe', async () => {
    const { directives, sessionState } = await replaySession({
      problem,
      startedAt: 0,
      events: [
        { type: 'user:text', t: 2_000, text: 'Designing bit.ly' },
        {
          type: 'change:batch',
          ops: [
            { op: 'add', elementId: 'db1', kind: 'rectangle', label: 'SQL', t: 5_000 },
            {
              op: 'remove',
              elementId: 'db1',
              kind: 'rectangle',
              label: 'SQL',
              t: 12_000,
              lifetimeMs: 7_000,
            },
            { op: 'add', elementId: 'db2', kind: 'rectangle', label: 'NoSQL', t: 14_000 },
            {
              op: 'remove',
              elementId: 'db2',
              kind: 'rectangle',
              label: 'NoSQL',
              t: 22_000,
              lifetimeMs: 8_000,
            },
            { op: 'add', elementId: 'db3', kind: 'rectangle', label: 'SQL', t: 24_000 },
          ],
        },
        { type: 'tick', t: 26_000, candidatePaused: true },
      ],
      mockEvaluator: async ({ sessionState: s }) =>
        s.phase === 'intro' ? { covered: [{ id: 'restated_problem', quote: 'bit.ly' }] } : {},
    });

    const hesitationProbe = sessionState.pendingProbes.find((p) => p.source === 'hesitation');
    expect(hesitationProbe).toBeDefined();
    expect(directives.some((d) => d.directive.intent === 'ask_pending_probe')).toBe(true);
  });

  it('5. bulk clear archives previous attempt and probes why candidate started fresh', async () => {
    const prevGraph = {
      nodes: [
        { id: 'n1', kind: 'rectangle', label: 'Client' },
        { id: 'n2', kind: 'rectangle', label: 'API' },
        { id: 'n3', kind: 'rectangle', label: 'DB' },
      ],
      edges: [],
      notes: [],
    };

    const { directives, classifierSnapshot } = await replaySession({
      problem,
      startedAt: 0,
      events: [
        { type: 'user:text', t: 2_000, text: 'Designing bit.ly' },
        {
          type: 'diagram:commit',
          commit: {
            type: 'diagram_commit',
            t: 12_000,
            graph: { nodes: [], edges: [], notes: [] },
            netDiff: { added: [], removed: ['n1', 'n2', 'n3'], updated: [] },
            revisions: [],
            archivedAttempt: prevGraph,
          },
        },
        { type: 'tick', t: 14_000, candidatePaused: true },
      ],
      mockEvaluator: async ({ sessionState: s }) =>
        s.phase === 'intro' ? { covered: [{ id: 'restated_problem', quote: 'bit.ly' }] } : {},
    });

    expect(classifierSnapshot.archivedAttempts).toHaveLength(1);
    expect(directives[1].directive.intent).toBe('ask_pending_probe');
    expect(directives[1].directive.meta.source).toBe('bulk_clear');
  });
});

describe('Natural Director + Floor Control + openQuestion + Parking Lot replay suite', () => {
  it('holds interviewer speech during drawing/typing/midThought and speaks only on thinking_pause', async () => {
    const { directives } = await replayNaturalDirector({
      problem,
      startedAt: 0,
      events: [
        // Intro
        {
          type: 'user:text',
          t: 2_000,
          text: 'Hi, I am Sam, a backend engineer.',
          signals: { answeredLastQuestion: true, midThought: false, activeThread: 'warmup_intro' },
        },
        // User types inside a box at t=5000 -> attempt to respond at t=6000 must wait_floor
        { type: 'typing:status', t: 5_000 },
        {
          type: 'tick',
          t: 6_000,
          signals: { answeredLastQuestion: false, midThought: false },
        },
        // User actively draws on canvas at t=9000 -> attempt at t=10000 must wait_floor
        {
          type: 'change:batch',
          ops: [{ op: 'add', elementId: 'g1', kind: 'rectangle', label: 'Gateway', t: 9_000 }],
        },
        {
          type: 'tick',
          t: 10_000,
        },
        // User emits partial mid-thought fragment at t=15000 -> wait_floor
        {
          type: 'user:text',
          t: 15_000,
          text: 'So the index helps reads because...',
          signals: { answeredLastQuestion: false, midThought: true, activeThread: 'indexes' },
        },
        // Clean thinking pause at t=18000 with finished answer -> interviewer speaks
        {
          type: 'user:text',
          t: 18_000,
          text: 'B-trees keep lookups logarithmic at the cost of write overhead.',
          signals: { answeredLastQuestion: true, midThought: false, activeThread: 'indexes' },
        },
      ],
    });

    expect(directives[0].directive.intent).toBe('ask_missing_rubric'); // after intro
    expect(directives[1].directive.intent).toBe('wait_floor');
    expect(directives[1].floorState).toBe('typing');
    expect(directives[2].directive.intent).toBe('wait_floor');
    expect(directives[2].floorState).toBe('drawing');
    expect(directives[3].directive.intent).toBe('wait_floor');
    expect(directives[4].directive.intent).toBe('ask_missing_rubric');
    expect(directives[4].floorState).toBe('thinking_pause');
  });

  it('tracks deflected openQuestion onto parkingLot and returns to it on clean pause', async () => {
    const { directives, sessionState } = await replayNaturalDirector({
      problem,
      startedAt: 0,
      events: [
        {
          type: 'user:text',
          t: 2_000,
          text: 'I work on distributed services.',
          signals: { answeredLastQuestion: true, midThought: false },
        },
        {
          type: 'user:text',
          t: 6_000,
          text: 'Caching stores hot items in RAM.',
          signals: { answeredLastQuestion: true, midThought: false },
        },
        {
          type: 'user:text',
          t: 10_000,
          text: 'Consistent hashing limits reshuffling.',
          signals: { answeredLastQuestion: true, midThought: false },
        },
        // Now in design stage with openQuestion on 'requirements'; candidate switches thread to 'caching' without answering
        {
          type: 'user:text',
          t: 16_000,
          text: 'Actually let us add a Redis layer first.',
          signals: { answeredLastQuestion: false, midThought: false, activeThread: 'caching' },
        },
        // Next turn candidate finishes explaining Redis -> Director brings back parked 'requirements' topic
        {
          type: 'user:text',
          t: 22_000,
          text: 'We can use LRU eviction in Redis.',
          signals: { answeredLastQuestion: true, midThought: false, activeThread: 'caching' },
        },
      ],
    });

    expect(directives[2].flowStage).toBe('design');
    expect(directives[2].directive.meta.openWorkspace).toBe(true);
    expect(directives[3].directive.meta?.openQuestionTransition).toBe('deflected');
    expect(directives[3].parkingLot).toHaveLength(1);
    expect(directives[3].parkingLot[0].topic).toBe('requirements');
    expect(directives[4].directive.intent).toBe('revisit_parking_lot');
    expect(directives[4].directive.targetItem).toBe('requirements');
    expect(sessionState.parkingLot[0].resolved).toBe(true);
  });

  it('stays on openQuestion instead of forcing board when warmup answer is incomplete', async () => {
    const { directives, sessionState } = await replayNaturalDirector({
      problem,
      startedAt: 0,
      events: [
        {
          type: 'user:text',
          t: 2_000,
          text: 'Backend engineer.',
          signals: { answeredLastQuestion: true, midThought: false },
        },
        {
          type: 'user:text',
          t: 7_000,
          text: 'Yes indexes help.',
          signals: {
            answeredLastQuestion: false,
            midThought: false,
            activeThread: 'theory_warmup',
          },
        },
        {
          type: 'user:text',
          t: 12_000,
          text: 'They keep keys sorted in a B-tree for fast range queries.',
          signals: { answeredLastQuestion: true, midThought: false, activeThread: 'theory_warmup' },
        },
      ],
    });

    expect(directives[1].directive.intent).toBe('follow_up_open_question');
    expect(sessionState.workspaceOpened).toBe(false);
    expect(sessionState.theoryTurns).toBe(1);
  });

  it('returns no_reply when interviewer talk share > 30% during design', async () => {
    const { directives } = await replayNaturalDirector({
      problem,
      startedAt: 0,
      events: [
        {
          type: 'user:text',
          t: 2_000,
          text: 'Backend engineer.',
          signals: { answeredLastQuestion: true, midThought: false },
        },
        {
          type: 'user:text',
          t: 5_000,
          text: 'Indexes trade write cost for read speed.',
          signals: { answeredLastQuestion: true, midThought: false },
        },
        {
          type: 'user:text',
          t: 9_000,
          text: 'Consistent hashing limits reshuffling.',
          signals: { answeredLastQuestion: true, midThought: false },
        },
        {
          type: 'user:text',
          t: 12_000,
          text: 'Custom aliases and analytics are needed, out of scope is mobile UI.',
          signals: { answeredLastQuestion: true, midThought: false, activeThread: 'requirements' },
        },
      ],
      mockEvaluator: async ({ sessionState: s }) => {
        if (s.flowStage === 'design') {
          s.speechStats.interviewerMs = 40_000;
          s.speechStats.candidateMs = 20_000;
        }
        return {};
      },
    });

    const designTurn = directives[3].directive;
    expect(designTurn.intent).toBe('no_reply');
    expect(designTurn.shouldSpeak).toBe(false);
  });

  it('caps follow-up depth per topic thread, advances inner phases, and triggers wrap_up at 90% budget', async () => {
    const totalMs = 30 * 60_000; // 30-min round
    const { directives, sessionState } = await replayNaturalDirector({
      problem,
      durationMin: 30,
      startedAt: 0,
      events: [
        {
          type: 'user:text',
          t: 2_000,
          text: 'I build Go microservices.',
          signals: { answeredLastQuestion: true, midThought: false },
        },
        {
          type: 'user:text',
          t: 5_000,
          text: 'Queues absorb write spikes.',
          signals: { answeredLastQuestion: true, midThought: false },
        },
        {
          type: 'user:text',
          t: 9_000,
          text: 'Sharding distributes load across keys.',
          signals: { answeredLastQuestion: true, midThought: false },
        },
        // 3 weak incomplete answers in requirements -> hits MAX_PROBES_PER_TOPIC (2) then moves on
        {
          type: 'user:text',
          t: 15_000,
          text: 'Just standard stuff.',
          signals: { answeredLastQuestion: false, midThought: false, activeThread: 'requirements' },
        },
        {
          type: 'user:text',
          t: 22_000,
          text: 'Still figuring it out.',
          signals: { answeredLastQuestion: false, midThought: false, activeThread: 'requirements' },
        },
        {
          type: 'user:text',
          t: 30_000,
          text: 'Not sure yet.',
          signals: { answeredLastQuestion: false, midThought: false, activeThread: 'requirements' },
        },
        // At 92% of 30m duration -> transitions to wrap_up
        {
          type: 'tick',
          t: Math.round(totalMs * 0.92),
        },
        // Candidate gives closing summary -> completes interview
        {
          type: 'user:text',
          t: Math.round(totalMs * 0.94),
          text: 'In summary, we partitioned storage by short-code hash and added Redis for viral reads.',
          signals: { answeredLastQuestion: true, midThought: false, activeThread: 'wrap_up' },
        },
      ],
    });

    expect(directives[3].directive.intent).toBe('follow_up_open_question');
    expect(directives[4].directive.intent).toBe('follow_up_open_question');
    // 3rd weak reply hits depth cap, parks requirements, and moves on cleanly
    expect(directives[5].directive.intent).not.toBe('follow_up_open_question');
    expect(sessionState.parkingLot.some((p) => p.reason === 'depth_cap')).toBe(true);

    // 92% triggers wrap_up phase; closing summary auto-ends
    expect(directives[6].directive.intent).toBe('transition_phase');
    expect(directives[6].directive.targetItem).toBe('wrap_up');
    expect(directives[7].directive.targetItem).toBe('completed');
    expect(directives[7].directive.meta.autoEnd).toBe(true);
    expect(sessionState.wrapUpCompleted).toBe(true);
  });
});
