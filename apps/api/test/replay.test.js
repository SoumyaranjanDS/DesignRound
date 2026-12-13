import { describe, expect, it } from 'vitest';
import { loadProblemBank } from '../src/problems/problemBank.js';
import { getPhaseBudgetMs } from '../src/engine/director.js';
import { replaySession } from '../src/engine/replayHarness.js';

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
